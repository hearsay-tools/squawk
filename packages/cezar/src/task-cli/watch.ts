import { ATTENTION_RANK } from '@open-mercato/cezar-contract/attention';
import {
  apiRunSchema,
  toRunSummary,
  runRecordSchema,
  runSummarySchema,
  type RunSummary,
  type RunStatus,
} from '@open-mercato/cezar-contract/runs';
import {
  TASK_WAIT_HTTP_DEFAULT_HOLD_SECONDS,
  TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS,
  TASK_WAIT_TASK_ACTOR_MAX_TIMEOUT_SECONDS,
  taskWaitHttpResponseSchema,
  type TaskWaitHttpEntry,
  type TaskWaitHttpFor,
  type TaskWaitHttpMode,
  type TaskWaitHttpResponse,
} from '@open-mercato/cezar-contract/task-wait';
import { runHistoryPageSchema, type RunHistoryEvent, type RunHistoryPage } from '@open-mercato/cezar-contract/events';
import { commandText } from '../home/command.ts';
import { invalidResponse, refuse, request, TaskCliError, type Cockpit, type HttpResult } from './http.ts';
import { attentionFields, TERMINAL_STATUSES } from './projections.ts';

/**
 * Watching a task from a terminal (spec 2026-09-24-cez-task-cli; E3 S4, spec
 * 2026-12-02-task-waits). Every loop here ends — on a terminal status, on the conditions `--for`
 * asks for, or at the caller's deadline — because a bot's tool call that never returns is the
 * failure this command family exists to prevent.
 */

const MAX_FIELD_CHARS = 2_000;
/** Per-request bounded long-poll hold window for CLI waits (25 s, Decision 3). */
export const CLI_WAIT_CHUNK_SECONDS = TASK_WAIT_HTTP_DEFAULT_HOLD_SECONDS;
/** Per-request bounded long-poll hold window when heartbeat progress is enabled (15 s, Decision 3). */
export const HEARTBEAT_WAIT_CHUNK_SECONDS = 15;
/** Headroom added to `holdSeconds * 1000` for the client HTTP request timeout (Decision 3). */
export const WAIT_REQUEST_TIMEOUT_BUFFER_MS = 10_000;
/**
 * Short grace past the overall deadline on the final chunk so a live server's `holdTimer` response
 * (`{ done: false, timedOut: true, runs }`) can land without letting a stalled server hold for the
 * full 10 s intermediate-chunk headroom.
 */
export const WAIT_DEADLINE_GRACE_MS = 1_000;
/** Bounded reconnect backoff on transient `503` / transport failures (max 3 consecutive failures). */
export const RECONNECT_BACKOFF_MS: readonly number[] = [500, 1_000, 2_000];

export type WaitMode = TaskWaitHttpMode;
export const DEFAULT_WAIT_MODE: WaitMode = 'any';

/**
 * What ends a wait (E3 Decision 3):
 *  - `attention` (the default): a terminal status with execution ended, a missing run, OR the
 *    cockpit's attention function putting the run in a bucket that wants a human — `waiting`
 *    ("needs you"/"needs review"), `error`, `permission`. A root parked on its own workers
 *    ("waiting on 2 workers") and a `running`/`monitoring` run are NOT attention.
 *  - `settled`: a terminal status with execution ended, or a missing run only.
 */
export type WaitFor = TaskWaitHttpFor;
export const DEFAULT_WAIT_FOR: readonly WaitFor[] = ['attention'];

export type WaitEntry = TaskWaitHttpEntry;

export interface WaitResult {
  exitCode: number;
  /** The `--for` conditions that were in force. */
  for: WaitFor[];
  runs: WaitEntry[];
  timedOut: boolean;
  /** True when the server registered a parked task wait for a task actor. */
  parked?: true | undefined;
  waitId?: string | undefined;
  deadline?: string | undefined;
  deduplicated?: true | undefined;
  message?: string | undefined;
}

export const TASK_WAIT_PARKED_MESSAGE = 'Wait registered and parked. End your turn now; Squawk will wake you when it resolves or its deadline passes.';

export function parkedWaitFields(waited: WaitResult, options: { includeMessage?: boolean } = {}) {
  if (!waited.parked) return {};
  return {
    parked: true as const,
    ...(waited.waitId !== undefined ? { waitId: waited.waitId } : {}),
    ...(waited.deadline !== undefined ? { deadline: waited.deadline } : {}),
    ...(waited.deduplicated ? { deduplicated: true as const } : {}),
    ...(options.includeMessage && waited.message !== undefined ? { message: waited.message } : {}),
  };
}

function entryFor(id: string, run: RunSummary | undefined): WaitEntry {
  if (!run) return { id, status: 'missing', matched: false };
  return {
    id,
    status: run.status,
    ...attentionFields(run),
    matched: false,
  };
}

/**
 * Whether this entry ends a `log --follow` wait. `settled` = terminal or missing; `attention` adds
 * the buckets the cockpit's Needs You derives from — the SAME function, so the CLI and the cockpit
 * cannot disagree about a run parked on its workers (bucket `none`, keeps waiting) or monitoring.
 */
export function endsWait(
  entry: Pick<WaitEntry, 'status' | 'attention' | 'attentionLabel'> & { id?: string | undefined },
  waitFor: readonly WaitFor[],
): boolean {
  if (entry.status === 'unknown' || entry.status === 'unreadable') return false;
  if (entry.status === 'missing' || TERMINAL_STATUSES.includes(entry.status)) return true;
  return waitFor.includes('attention') && entry.attention !== undefined && ATTENTION_RANK[entry.attention] <= ATTENTION_RANK.waiting;
}

/** What `deriveAttention` reads, as one comparable key: a change in any of it can move the run. */
function attentionKey(entry: WaitEntry): string {
  return JSON.stringify([entry.status, entry.attention, entry.attentionLabel]);
}

/** A failure is only a terminal non-success; stopping for attention is not one. */
function isFailure(entry: Pick<WaitEntry, 'status'>): boolean {
  return entry.status === 'missing' || entry.status === 'failed' || entry.status === 'cancelled';
}

/** Compute CLI exit code from matched entries only (Decision 3). */
function waitExitCode(entries: readonly WaitEntry[], mode: WaitMode): number {
  const matched = entries.filter((entry) => entry.matched);
  if (matched.length === 0) return 0;
  return mode === 'any'
    ? (matched.every(isFailure) ? 1 : 0)
    : (matched.some(isFailure) ? 1 : 0);
}

function unavailableFrom503(result: HttpResult): TaskCliError {
  const payload = result.data && typeof result.data === 'object' ? (result.data as { error?: unknown }) : undefined;
  const error = typeof payload?.error === 'string' ? payload.error : 'cockpit answered HTTP 503';
  return new TaskCliError(2, { code: 'unavailable', status: 503, error });
}

async function waitReconnectBackoff(
  error: unknown,
  deadline: number,
  consecutiveFailures: number,
  signal: AbortSignal | undefined,
): Promise<number | 'timed-out'> {
  const remaining = deadline - Date.now();
  if (remaining <= 0) return 'timed-out';
  const nextFailures = consecutiveFailures + 1;
  const delayMs = RECONNECT_BACKOFF_MS[nextFailures - 1];
  if (delayMs === undefined) throw error;
  await sleep(Math.min(delayMs, remaining), signal);
  throwIfAborted(signal, 'wait');
  if (Date.now() >= deadline) return 'timed-out';
  return nextFailures;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const DEFAULT_HEARTBEAT_MS = 15_000;

function throwIfAborted(signal: AbortSignal | undefined, what: string): void {
  if (signal?.aborted) throw new TaskCliError(2, { code: 'cancelled', error: `${what} cancelled` });
}

/**
 * Grace for the millisecond race between a budget-bounded poll's abort and the
 * deadline check (#538): `AbortSignal.timeout(budget)` can fire while
 * `Date.now()` still reads just under the deadline, turning a timeout into an
 * `unavailable` error (exit 2 instead of 3). A poll whose own abort consumed
 * (almost) all of its budget failed *at* the deadline, so it answers "timed
 * out". The grace never applies to other errors: a genuine failure stays
 * `unavailable` even when it lands inside the grace window.
 */
export const TIMEOUT_GRACE_MS = 250;

export function pollHitDeadline(startedAt: number, budgetMs: number, now: number = Date.now()): boolean {
  return now - startedAt >= budgetMs - TIMEOUT_GRACE_MS;
}

/**
 * True when the wrapped cockpit error came from the poll's own abort (its
 * budget running out) rather than a fast failure such as a refused
 * connection. `fetchJson` folds every fetch failure into `unavailable`, so the
 * abort surfaces only through the original message it preserves (`TimeoutError:
 * The operation was aborted due to timeout`).
 */
export function abortedPoll(error: unknown): boolean {
  if (!(error instanceof TaskCliError)) return false;
  const body = error.body as { error?: unknown };
  return /abort|timeout/i.test(String(body.error ?? ''));
}

/**
 * The project's run list as summaries (#817). A cockpit older than the summary route answers it
 * 404 (an `apply` waiting for its restart, or a remote cockpit on an older release), and the CLI
 * then reads the full `GET /runs` it always read and projects it the same way the server would,
 * inside what is left of the same deadline. Any other refusal passes through.
 *
 * `archived: 'recent'` asks for the window (#864): every unarchived run plus the newest archived
 * roots. A cockpit older than the window ignores the parameter and answers every run, which is
 * still correct for a caller that filters archived runs out.
 */
export async function requestRunSummaries(
  cockpit: Cockpit,
  timeoutMs?: number,
  options: { archived?: 'recent' | 'all'; signal?: AbortSignal | undefined } = {},
): Promise<RunSummary[]> {
  const start = Date.now();
  const path = options.archived === 'recent' ? '/run-summaries?archived=recent' : '/run-summaries';
  const result = await request(cockpit, path, {
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(options.signal ? { signal: options.signal } : {}),
  });
  if (result.status === 404) {
    const left = timeoutMs === undefined ? undefined : Math.max(1, timeoutMs - (Date.now() - start));
    const full = await request(cockpit, '/runs', {
      ...(left === undefined ? {} : { timeoutMs: left }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (full.status !== 200) refuse(full);
    const runs = apiRunSchema.array().safeParse(full.data);
    return runs.success ? runs.data.map((run) => toRunSummary(run)) : invalidResponse('run list');
  }
  if (result.status !== 200) refuse(result);
  const runs = runSummarySchema.array().safeParse(result.data);
  return runs.success ? runs.data : invalidResponse('run list');
}

export interface WaitForRunsOptions {
  mode: WaitMode;
  /** Conditions to wait for; omit for a task actor to let the server pick relation defaults. */
  for?: readonly WaitFor[] | undefined;
  timeoutMs: number;
  /** Optional per-request hold window override (capped at `CLI_WAIT_CHUNK_SECONDS`). */
  holdSeconds?: number | undefined;
  /** Return `{ timedOut: true }` after the first unmatched hold instead of re-holding (MCP `task_wait`, Decision 3.2). */
  singleHold?: boolean | undefined;
  signal?: AbortSignal | undefined;
  onHeartbeat?: ((elapsedMs: number, entries: readonly WaitEntry[]) => void | Promise<void>) | undefined;
  heartbeatMs?: number | undefined;
}

function computeWaitChunk(remainingMs: number, chunkSeconds: number, maxTimeoutSeconds: number) {
  const remainingSeconds = Math.min(maxTimeoutSeconds, Math.max(1, Math.ceil(remainingMs / 1_000)));
  const holdSeconds = Math.min(chunkSeconds, remainingSeconds);
  // Never cut off a request before the server's hold plus grace (whole-second ceiling must not
  // eat WAIT_DEADLINE_GRACE_MS), while keeping intermediate-chunk headroom bounded by deadline.
  const requestTimeoutMs = Math.max(
    holdSeconds * 1_000 + WAIT_DEADLINE_GRACE_MS,
    Math.min(holdSeconds * 1_000 + WAIT_REQUEST_TIMEOUT_BUFFER_MS, remainingMs + WAIT_DEADLINE_GRACE_MS),
  );
  return { remainingSeconds, holdSeconds, requestTimeoutMs };
}

function parkedWaitResult(chunk: TaskWaitHttpResponse): WaitResult {
  return {
    exitCode: 0,
    for: [...chunk.for],
    runs: chunk.runs,
    timedOut: false,
    parked: true,
    ...(chunk.waitId !== undefined ? { waitId: chunk.waitId } : {}),
    ...(chunk.deadline !== undefined ? { deadline: chunk.deadline } : {}),
    ...(chunk.deduplicated ? { deduplicated: true } : {}),
    message: TASK_WAIT_PARKED_MESSAGE,
  };
}

function parseWaitChunk(result: HttpResult) {
  if (result.status !== 200) refuse(result);
  const parsed = taskWaitHttpResponseSchema.safeParse(result.data);
  if (!parsed.success) invalidResponse('wait');
  return parsed.data;
}

function buildWaitRequestBody(
  ids: string[],
  mode: WaitMode,
  explicitFor: readonly WaitFor[] | undefined,
  isTask: boolean,
  remainingSeconds: number,
  holdSeconds: number,
): Record<string, unknown> {
  return {
    ids,
    mode,
    ...(explicitFor !== undefined ? { for: [...explicitFor] } : isTask ? {} : { for: [...DEFAULT_WAIT_FOR] }),
    timeoutSeconds: remainingSeconds,
    holdSeconds,
  };
}

function startWaitHeartbeat(
  options: WaitForRunsOptions,
  waitStartedAt: number,
  getEntries: () => readonly WaitEntry[],
): ReturnType<typeof setInterval> | undefined {
  if (!options.onHeartbeat) return undefined;
  return setInterval(() => {
    if (options.signal?.aborted) return;
    void Promise.resolve(options.onHeartbeat!(Date.now() - waitStartedAt, getEntries())).catch(() => { /* best effort */ });
  }, options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS);
}

type ChunkAttempt =
  | { kind: 'ok'; chunk: TaskWaitHttpResponse }
  | { kind: 'retry'; consecutiveFailures: number }
  | { kind: 'timed-out' };

/**
 * Execute one bounded `POST /runs/wait` chunk. Reconnect backoff on transient `503` / network
 * errors applies only to multi-hold CLI callers; `singleHold` callers (MCP `task_wait` and task
 * actors) fail at once on a network error or `503`.
 */
async function attemptWaitChunk(args: {
  cockpit: Cockpit;
  body: Record<string, unknown>;
  requestTimeoutMs: number;
  remainingMs: number;
  deadline: number;
  consecutiveFailures: number;
  singleHold: boolean;
  signal: AbortSignal | undefined;
}): Promise<ChunkAttempt> {
  const { cockpit, body, requestTimeoutMs, remainingMs, deadline, consecutiveFailures, singleHold, signal } = args;
  const chunkStart = Date.now();
  let result: HttpResult;
  try {
    result = await request(cockpit, '/runs/wait', {
      method: 'POST',
      body,
      timeoutMs: requestTimeoutMs,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    throwIfAborted(signal, 'wait');
    if (error instanceof TaskCliError && !error.retryable) throw error;
    if (Date.now() >= deadline || (abortedPoll(error) && pollHitDeadline(chunkStart, remainingMs))) return { kind: 'timed-out' };
    if (singleHold) throw error;
    const next = await waitReconnectBackoff(error, deadline, consecutiveFailures, signal);
    return next === 'timed-out' ? { kind: 'timed-out' } : { kind: 'retry', consecutiveFailures: next };
  }
  if (result.status === 503) {
    const unavailable = unavailableFrom503(result);
    if (singleHold) throw unavailable;
    const next = await waitReconnectBackoff(unavailable, deadline, consecutiveFailures, signal);
    return next === 'timed-out' ? { kind: 'timed-out' } : { kind: 'retry', consecutiveFailures: next };
  }
  return { kind: 'ok', chunk: parseWaitChunk(result) };
}

/**
 * Holds a client wait on the server via `POST /runs/wait` in proxy-safe bounded long-poll chunks
 * (E3 S4, spec `.ai/specs/2026-12-02-task-waits.md` Decision 3; E6 Decision 3.2): 25 s chunks for
 * CLI and `singleHold` callers (MCP `task_wait`, which returns `{ timedOut: true }` after the first
 * unmatched hold while still emitting `heartbeatMs` progress notifications), or 15 s chunks for
 * multi-chunk callers with `onHeartbeat`, with `holdSeconds * 1000 + 10_000` per-request HTTP
 * timeout, direct `AbortSignal` wiring, and bounded reconnect backoff
 * (`500 ms -> 1_000 ms -> 2_000 ms`, max 3 consecutive failures) on `503` / network drops for
 * multi-hold CLI callers only (`singleHold` callers — MCP `task_wait` and task actors — fail at
 * once on a network error or `503`).
 *
 * For a task actor (`cockpit.actor === 'task'`), the server registers a parked wait when the short
 * hold ends unmatched and returns `{ parked: true, waitId, deadline }`, ending the loop at once.
 */
export async function waitForRuns(
  cockpit: Cockpit,
  ids: string[],
  options: WaitForRunsOptions,
): Promise<WaitResult> {
  const isTask = cockpit.actor === 'task';
  const singleHold = options.singleHold === true || isTask;
  let effectiveFor: WaitFor[] = options.for !== undefined ? [...options.for] : [...DEFAULT_WAIT_FOR];
  const maxTimeoutSeconds = isTask ? TASK_WAIT_TASK_ACTOR_MAX_TIMEOUT_SECONDS : TASK_WAIT_HTTP_MAX_TIMEOUT_SECONDS;
  const waitStartedAt = Date.now();
  const deadline = waitStartedAt + options.timeoutMs;
  const chunkSeconds = Math.min(
    options.holdSeconds ?? (singleHold || !options.onHeartbeat ? CLI_WAIT_CHUNK_SECONDS : HEARTBEAT_WAIT_CHUNK_SECONDS),
    CLI_WAIT_CHUNK_SECONDS,
  );
  let entries: WaitEntry[] = ids.map((id) => ({ id, status: 'unknown', matched: false }));
  const timedOut = (): WaitResult => ({ exitCode: 3, for: effectiveFor, runs: entries, timedOut: true });
  const heartbeat = startWaitHeartbeat(options, waitStartedAt, () => entries);
  let consecutiveFailures = 0;
  try {
    for (;;) {
      throwIfAborted(options.signal, 'wait');
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) return timedOut();
      const { remainingSeconds, holdSeconds, requestTimeoutMs } = computeWaitChunk(remainingMs, chunkSeconds, maxTimeoutSeconds);
      const attempt = await attemptWaitChunk({
        cockpit,
        body: buildWaitRequestBody(ids, options.mode, options.for, isTask, remainingSeconds, holdSeconds),
        requestTimeoutMs,
        remainingMs,
        deadline,
        consecutiveFailures,
        singleHold,
        signal: options.signal,
      });
      if (attempt.kind === 'timed-out') return timedOut();
      if (attempt.kind === 'retry') { consecutiveFailures = attempt.consecutiveFailures; continue; }
      const { chunk } = attempt;
      consecutiveFailures = 0;
      effectiveFor = [...chunk.for];
      entries = chunk.runs;
      if (chunk.parked) return parkedWaitResult(chunk);
      if (chunk.timedOut || Date.now() >= deadline) return timedOut();
      if (chunk.done) {
        return { exitCode: waitExitCode(entries, options.mode), for: [...chunk.for], runs: entries, timedOut: false };
      }
      if (singleHold) return timedOut();
    }
  } finally {
    if (heartbeat !== undefined) clearInterval(heartbeat);
  }
}

const LOG_TYPES = new Set(['text', 'tool-call', 'tool-result', 'step-start', 'error', 'user-message']);

function clip(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > MAX_FIELD_CHARS ? `${text.slice(0, MAX_FIELD_CHARS - 1)}…` : text;
}

/** One printable line per event the log keeps, or undefined for the rest. */
export function logLine(event: RunHistoryEvent): Record<string, unknown> | undefined {
  if (!LOG_TYPES.has(event.type)) return undefined;
  const fields: Record<string, unknown> = {
    seq: event.seq,
    ts: event.ts,
    type: event.type,
    ...(event.stepId === undefined ? {} : { stepId: event.stepId }),
  };
  switch (event.type) {
    case 'text':
    case 'user-message':
      fields.text = clip(event.text);
      break;
    case 'tool-call':
      fields.tool = event.tool;
      fields.input = clip(event.input);
      break;
    case 'tool-result':
      fields.result = clip(event.result);
      break;
    case 'step-start':
      fields.name = event.name;
      if (event.iteration !== undefined) fields.iteration = event.iteration;
      break;
    case 'error':
      fields.message = clip(event.message);
      break;
  }
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/** Keeps the newest lines within `maxChars` (counting the newline between lines). */
class LineTail {
  private lines: string[] = [];
  private size = 0;
  private droppedAny = false;
  constructor(private readonly maxChars: number) {}
  get truncated(): boolean {
    return this.droppedAny;
  }
  push(line: string): void {
    this.lines.push(line);
    this.size += line.length + (this.lines.length > 1 ? 1 : 0);
    while (this.size > this.maxChars && this.lines.length) {
      const dropped = this.lines.shift()!;
      this.size -= dropped.length + (this.lines.length ? 1 : 0);
      this.droppedAny = true;
    }
  }
  drain(): string[] {
    const lines = this.lines;
    this.lines = [];
    this.size = 0;
    return lines;
  }
}

interface SseFrame { event: string; data: string }

/** Minimal SSE framing: `event:` / `data:` fields, blank-line separated. */
async function* sseFrames(body: ReadableStream<Uint8Array>): AsyncGenerator<SseFrame> {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true }).replace(/\r\n/g, '\n');
    let boundary: number;
    while ((boundary = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      let event = 'message';
      const data: string[] = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('event:')) event = line.slice(6).trim();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
      yield { event, data: data.join('\n') };
    }
  }
}

/**
 * `log`, read from the run's SSE stream, which replays every event after `afterSeq` and then
 * streams live. The route subscribes to live `run` updates BEFORE it replays, so a `run` frame
 * says nothing about where the replay is; the only reliable boundary is a `seq`. So:
 *
 * - the replay ends at `asOfSeq`, the event file's high-water mark read from `GET /history` just
 *   before connecting — everything up to it is the tail, bounded to `maxChars`, and without
 *   `follow` the command ends there;
 * - with `follow`, the end is judged by `endsWait` over an entry built by `entryFor` from a run
 *   read (`GET /runs/:id`), so `--for attention` (the default) also stops on a run that needs its
 *   caller, and `--for settled` only on a terminal status. The run is read once after the replay
 *   boundary and again whenever a `run` frame changes what attention reads; never on a timer;
 * - the deciding run ends the command only once the stream has caught up with a SECOND high-water
 *   read taken after that decision, so events the engine wrote just before parking or finishing
 *   are not dropped when the status frame overtakes them (exit 0/1, the final line is the
 *   judged run with `for`). A deleted run (`missing`, exit 1) has no history left to drain, and
 *   its feed closes without a `run` frame (or its events route 404s), so a closed or refused
 *   stream is checked against a run read before it is reported as the cockpit failing (exit 2).
 *
 * One `deadline` bounds every request, the history reads included (exit 3). Deduped by `seq`.
 * The stream rather than `GET /history` pages: a history page starts at its first transcript
 * item, so it drops lifecycle events such as the opening `step-start`.
 */
export interface ReadLogOptions {
  afterSeq: number;
  maxChars: number;
  follow: boolean;
  for: readonly WaitFor[];
  deadline: number;
  print: (line: string) => void;
  signal?: AbortSignal | undefined;
  onSnapshotMeta?: ((meta: { lastSeq: number; truncated: boolean }) => void) | undefined;
}

async function boundedLogRequest(
  cockpit: Cockpit,
  path: string,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<HttpResult | undefined> {
  const budget = deadline - Date.now();
  if (budget <= 0) return undefined;
  const startedAt = Date.now();
  try {
    return await request(cockpit, path, {
      timeoutMs: budget,
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    throwIfAborted(signal, 'log read');
    if (deadline - Date.now() <= 0) return undefined;
    if (abortedPoll(error) && pollHitDeadline(startedAt, budget)) return undefined;
    throw error;
  }
}

const TASK_LOG_MAX_PAGES = 20;

async function fetchTaskHistoryPage(
  cockpit: Cockpit,
  encodedId: string,
  cursor: string | undefined,
  deadline: number,
  signal: AbortSignal | undefined,
): Promise<RunHistoryPage | undefined> {
  const path = cursor === undefined
    ? `/runs/${encodedId}/history`
    : `/runs/${encodedId}/history?cursor=${encodeURIComponent(cursor)}`;
  const res = await boundedLogRequest(cockpit, path, deadline, signal);
  if (res === undefined) return undefined;
  if (res.status !== 200) refuse(res);
  const page = runHistoryPageSchema.safeParse(res.data);
  if (!page.success) invalidResponse('history');
  return page.data;
}

function collectHistoryPageLines(
  events: readonly RunHistoryEvent[],
  afterSeq: number,
  linesBySeq: Map<number, string>,
): number {
  let addedChars = 0;
  for (const event of events) {
    if (event.seq <= afterSeq || linesBySeq.has(event.seq)) continue;
    const formatted = logLine(event);
    if (!formatted) continue;
    const serialized = JSON.stringify(formatted);
    linesBySeq.set(event.seq, serialized);
    addedChars += serialized.length + (linesBySeq.size > 1 ? 1 : 0);
  }
  return addedChars;
}

/**
 * True when a history page has reached or passed `afterSeq`. `pageEventSlice` may prepend up to
 * two turn-opening events (`user-message` + `turn.started`) ahead of an intervening gap on older
 * pages, so that leading prefix never stops pagination on its own while newer events remain.
 */
function pageReachedAfterSeq(events: readonly RunHistoryEvent[], afterSeq: number): boolean {
  if (events.every((event) => event.seq <= afterSeq)) return true;
  let start = 0;
  if (events[start]?.type === 'user-message') start += 1;
  if (events[start]?.type === 'turn.started') start += 1;
  for (let index = start; index < events.length; index += 1) {
    if (events[index]!.seq <= afterSeq) return true;
  }
  return false;
}

async function readTaskActorLog(
  cockpit: Cockpit,
  id: string,
  options: ReadLogOptions,
): Promise<number> {
  if (options.follow) {
    throw new TaskCliError(64, {
      code: 'invalid_input',
      error: commandText('log --follow is not available inside a task; use cez task wait and cez task log instead'),
    });
  }
  const encodedId = encodeURIComponent(id);
  const linesBySeq = new Map<number, string>();
  let collectedChars = 0;
  let lastSeq = options.afterSeq;
  let cursor: string | undefined;
  let stoppedWithUnfetchedOlder = false;

  for (let pageCount = 0; pageCount < TASK_LOG_MAX_PAGES; pageCount += 1) {
    const page = await fetchTaskHistoryPage(cockpit, encodedId, cursor, options.deadline, options.signal);
    if (page === undefined) {
      options.print(JSON.stringify({ id, timedOut: true, lastSeq }));
      return 3;
    }
    if (pageCount === 0) lastSeq = Math.max(options.afterSeq, page.asOfSeq);
    collectedChars += collectHistoryPageLines(page.events, options.afterSeq, linesBySeq);
    const reachedAfterSeq = pageReachedAfterSeq(page.events, options.afterSeq);
    if (collectedChars > options.maxChars || !page.hasOlder || !page.olderCursor || reachedAfterSeq) {
      break;
    }
    if (pageCount + 1 >= TASK_LOG_MAX_PAGES) {
      stoppedWithUnfetchedOlder = true;
      break;
    }
    cursor = page.olderCursor;
  }

  const tail = new LineTail(options.maxChars);
  for (const seq of [...linesBySeq.keys()].sort((a, b) => a - b)) {
    tail.push(linesBySeq.get(seq)!);
  }
  const truncated = tail.truncated || stoppedWithUnfetchedOlder;
  for (const line of tail.drain()) options.print(line);
  options.onSnapshotMeta?.({ lastSeq, truncated });
  return 0;
}

export async function readLog(
  cockpit: Cockpit,
  id: string,
  options: ReadLogOptions,
): Promise<number> {
  throwIfAborted(options.signal, 'log read');
  if (cockpit.actor === 'task') return readTaskActorLog(cockpit, id, options);
  const tail = new LineTail(options.maxChars);
  const remaining = () => options.deadline - Date.now();
  let lastSeq = options.afterSeq;
  let seenSeq = options.afterSeq;
  let status: RunStatus | undefined;
  let drainSeq: number | undefined;
  /** The newest entry known (a run read or a `run` frame), the newest frame's attention key, and whether a read is owed. */
  let latest: WaitEntry | undefined;
  let frameKey: string | undefined;
  let readOwed = false;
  let decided: WaitEntry | undefined;

  const boundarySeq = await highWater();
  if (boundarySeq === undefined) return timedOut();
  let replaying = boundarySeq > options.afterSeq;
  if (!replaying && !options.follow) {
    options.onSnapshotMeta?.({ lastSeq, truncated: false });
    return 0;
  }
  // Nothing to replay: the boundary is already behind us, so the first run read is owed now.
  readOwed = !replaying;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(remaining(), 0));
  const eventSignal = options.signal ? AbortSignal.any([controller.signal, options.signal]) : controller.signal;
  const fetchImpl = cockpit.fetch ?? globalThis.fetch;
  try {
    const response = await openEventStream(fetchImpl, `${cockpit.api}/runs/${encodeURIComponent(id)}/events?afterSeq=${lastSeq}`, eventSignal, controller.signal, options.signal, cockpit.bearerToken);
    if (response === 'timed-out') return timedOut();
    if (!response.ok || !response.body) return await refusedOrMissing(response);
    const streamExit = await consumeEventStream(response.body, controller.signal, options.signal, handleFrame);
    if (streamExit === 'timed-out') return timedOut();
    if (typeof streamExit === 'number') return streamExit;
    // Deleting a run resets its feed and closes the stream without a `run` frame, so a follow
    // asks whether the run is still there before calling the close a cockpit failure.
    const exit = await endIfMissing();
    if (exit !== undefined) return exit;
    throw new TaskCliError(2, { code: 'unavailable', error: 'the cockpit closed the event stream' });
  } finally {
    clearTimeout(timer);
    controller.abort();
  }

  async function handleFrame(frame: SseFrame): Promise<number | undefined> {
    if (!applyFrame(frame)) return undefined;
    let exit = step();
    if (exit === 'judge') exit = await judge();
    if (exit === 'drain') {
      drainSeq = await highWater();
      if (drainSeq === undefined) return timedOut();
      exit = step();
    }
    return typeof exit === 'number' ? exit : undefined;
  }

  /**
   * Ends the replay at its boundary (and owes the first run read there); then a run read that
   * `endsWait` accepts ends the command once drained, unless a changed `run` frame owes a new
   * judgement first.
   */
  function step(): number | 'judge' | 'drain' | undefined {
    if (replaying && seenSeq >= boundarySeq!) {
      replaying = false;
      readOwed = true;
      const truncated = tail.truncated;
      for (const line of tail.drain()) options.print(line);
      if (!options.follow) {
        options.onSnapshotMeta?.({ lastSeq, truncated });
        return 0;
      }
    }
    if (replaying) return undefined;
    if (readOwed) return 'judge';
    if (decided === undefined) return undefined;
    // A deleted run's history is gone with it: there is nothing left to drain.
    if (decided.status === 'missing') return finish(decided);
    if (drainSeq === undefined) return 'drain';
    if (seenSeq < drainSeq) return undefined;
    return finish(decided);
  }

  /** A follow whose run is gone ends as `missing` (exit 1); undefined while the run still exists. */
  async function endIfMissing(): Promise<number | undefined> {
    if (!options.follow) return undefined;
    const entry = await readRun();
    if (entry === undefined) return timedOut();
    if (entry.status !== 'missing') return undefined;
    for (const line of tail.drain()) options.print(line);
    return finish(entry);
  }

  function finish(entry: WaitEntry): number {
    options.print(JSON.stringify(finalLine(entry, false)));
    return isFailure(entry) ? 1 : 0;
  }

  /** `{ id, status, attention, attentionLabel, for, timedOut }`, the run fields as far as known. */
  function finalLine(entry: WaitEntry | undefined, timedOut: boolean) {
    const known = entry ?? (status === undefined ? undefined : { status });
    return {
      id,
      ...(known === undefined ? {} : { status: known.status }),
      ...(entry?.attention === undefined ? {} : { attention: entry.attention, attentionLabel: entry.attentionLabel }),
      for: [...options.for],
      timedOut,
    };
  }

  function timedOut(): number {
    for (const line of tail.drain()) options.print(line);
    // Without --follow the line is unchanged (#931 changes only the follow loop).
    options.print(JSON.stringify(options.follow ? finalLine(latest, true) : { id, ...(status === undefined ? {} : { status }), timedOut: true }));
    return 3;
  }

  /** Route one frame: an event line is printed, a `run` frame refreshes what attention reads. False: skip the step. */
  function applyFrame(frame: SseFrame): boolean {
    if (frame.event === 'run-event' || frame.event === 'ui-event') return applyEventLine(frame);
    if (frame.event === 'run') applyRunFrame(frame);
    return true;
  }

  /** A failed connect: a 404 can still end a follow as `missing`; any other status is refused. */
  async function refusedOrMissing(response: Response): Promise<number> {
    const text = await response.text().catch(() => '');
    let data: unknown = text;
    try { data = JSON.parse(text); } catch { /* not JSON */ }
    // The run can be deleted between the history read and this connect; the route then 404s.
    if (response.status === 404) {
      const exit = await endIfMissing();
      if (exit !== undefined) return exit;
    }
    refuse({ status: response.status, data });
  }

  /** A `run-event`/`ui-event` frame: dedupe by seq, and print only v1 run-event lines. False: a seq-less frame, skipped whole. */
  function applyEventLine(frame: SseFrame): boolean {
    const event = JSON.parse(frame.data) as RunHistoryEvent;
    if (typeof event.seq !== 'number') return false;
    // Both streams share the file's seq space, so either one can reach a boundary;
    // only v1 lines are printed, deduped by seq.
    seenSeq = Math.max(seenSeq, event.seq);
    if (frame.event === 'run-event' && event.seq > lastSeq) {
      lastSeq = event.seq;
      const line = logLine(event);
      if (line) {
        if (replaying) tail.push(JSON.stringify(line));
        else options.print(JSON.stringify(line));
      }
    }
    return true;
  }

  /** A `run` frame: remember the status and, when what attention reads changed, owe a run read. */
  function applyRunFrame(frame: SseFrame): void {
    const run = runRecordSchema.safeParse(JSON.parse(frame.data));
    if (!run.success) return;
    status = run.data.status;
    // Only a change in what attention reads owes a run read; a repeated frame does not.
    const framed = entryFor(id, toRunSummary(run.data));
    const key = attentionKey(framed);
    if (key !== frameKey) { frameKey = key; readOwed = true; latest = framed; }
  }

  /** The owed run read: judge it against `--for`, then let `step` ask for the drain or the end. */
  async function judge(): Promise<number | 'judge' | 'drain' | undefined> {
    const entry = await readRun();
    if (entry === undefined) return timedOut();
    latest = entry;
    readOwed = false;
    // Every judgement replaces the last one, so a run that resumed while the drain caught up
    // is followed again rather than reported in the state it already left.
    decided = endsWait(entry, options.for) ? entry : undefined;
    drainSeq = undefined;
    return step();
  }

  /** One budget-bounded read; undefined once the deadline has passed. */
  async function bounded(path: string): Promise<HttpResult | undefined> {
    throwIfAborted(options.signal, 'log read');
    const budget = remaining();
    if (budget <= 0) return undefined;
    const startedAt = Date.now();
    try {
      return await request(cockpit, path, {
        timeoutMs: budget,
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      throwIfAborted(options.signal, 'log read');
      if (remaining() <= 0) return undefined;
      if (abortedPoll(error) && pollHitDeadline(startedAt, budget)) return undefined;
      throw error;
    }
  }

  /** The event file's high-water mark, or undefined once the deadline has passed. */
  async function highWater(): Promise<number | undefined> {
    const history = await bounded(`/runs/${encodeURIComponent(id)}/history`);
    if (history === undefined) return undefined;
    if (history.status !== 200) refuse(history);
    const page = runHistoryPageSchema.safeParse(history.data);
    return page.success ? page.data.asOfSeq : invalidResponse('history');
  }

  /** The run as `wait` sees it (a 404 is `missing`), or undefined once the deadline has passed. */
  async function readRun(): Promise<WaitEntry | undefined> {
    const result = await bounded(`/runs/${encodeURIComponent(id)}`);
    if (result === undefined) return undefined;
    if (result.status === 404) return entryFor(id, undefined);
    if (result.status !== 200) refuse(result);
    const run = apiRunSchema.safeParse(result.data);
    return run.success ? entryFor(id, toRunSummary(run.data)) : invalidResponse('run');
  }
}

async function openEventStream(
  fetchImpl: typeof fetch,
  url: string,
  eventSignal: AbortSignal,
  deadlineSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
  bearerToken?: string,
): Promise<Response | 'timed-out'> {
  try {
    return await fetchImpl(url, {
      redirect: 'error',
      signal: eventSignal,
      headers: {
        accept: 'text/event-stream',
        ...(bearerToken ? { authorization: `Bearer ${bearerToken}` } : {}),
      },
    });
  } catch (error) {
    throwIfAborted(callerSignal, 'log read');
    if (deadlineSignal.aborted) return 'timed-out';
    throw new TaskCliError(2, { code: 'unavailable', error: `cockpit request failed: ${error instanceof Error ? error.message : String(error)}` });
  }
}

async function consumeEventStream(
  body: ReadableStream<Uint8Array>,
  deadlineSignal: AbortSignal,
  callerSignal: AbortSignal | undefined,
  onFrame: (frame: SseFrame) => Promise<number | undefined>,
): Promise<number | 'timed-out' | undefined> {
  try {
    for await (const frame of sseFrames(body)) {
      throwIfAborted(callerSignal, 'log read');
      const exit = await onFrame(frame);
      if (exit !== undefined) return exit;
    }
  } catch (error) {
    throwIfAborted(callerSignal, 'log read');
    if (!deadlineSignal.aborted) throw error;
  }
  throwIfAborted(callerSignal, 'log read');
  return deadlineSignal.aborted ? 'timed-out' : undefined;
}

export interface LogSnapshot {
  events: Record<string, unknown>[];
  lastSeq: number;
  truncated: boolean;
}

/** Snapshot replay of a run's transcript, bounded to `maxChars`, without writing stdout. */
export async function readLogSnapshot(
  cockpit: Cockpit,
  id: string,
  options: { afterSeq: number; maxChars: number; timeoutMs?: number | undefined; signal?: AbortSignal | undefined },
): Promise<LogSnapshot> {
  const events: Record<string, unknown>[] = [];
  let meta: { lastSeq: number; truncated: boolean } = { lastSeq: options.afterSeq, truncated: false };
  const exit = await readLog(cockpit, id, {
    afterSeq: options.afterSeq,
    maxChars: options.maxChars,
    follow: false,
    for: DEFAULT_WAIT_FOR,
    deadline: Date.now() + (options.timeoutMs ?? 45_000),
    signal: options.signal,
    print: (line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (!('timedOut' in parsed)) events.push(parsed);
    },
    onSnapshotMeta: (next) => { meta = next; },
  });
  if (exit === 3) {
    throw new TaskCliError(3, { code: 'timeout', error: 'timed out reading task log' });
  }
  return { events, lastSeq: meta.lastSeq, truncated: meta.truncated };
}
