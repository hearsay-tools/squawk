/**
 * Backend-neutral logical sessions for task execution, follow-ups, waiting, interrupt and
 * resume. Adapters own native process lifetimes and emit normalized events behind this seam.
 * A runner id is an open string (spec 2026-11-18-runner-definitions, decision 5): the registry
 * (`core/runner-registry.ts`) resolves it, and boot fills it from the bundled runner folders and the plugins.
 */

import type { UiEvent } from './ui-events.ts';
import type { RunnerTimings } from './runner-runtime.ts';
import type { SpawnScope } from './spawn-scope.ts';
import type { RunnerFacts } from './runner-facts.ts';

/** Which variables of `AgentRunSpec.env` make `git` and `gh` use the Agents login. It has no values,
 *  because a Git entry can hold a secret. */
export interface AgentsLoginEnv {
  /** The account, for messages. */
  login: string;
  variables: readonly string[];
  /** The author of its commits. `env` has no author variables, because they win over the Git entries. */
  author: { name: string; email: string };
}

export interface AgentRunSpec {
  /** Internal deadline overrides; never persisted or sent to the native wire. */
  timings?: Partial<RunnerTimings> | undefined;
  /** A worker's scope: every process the runner starts for this session starts inside it (ADR 0032).
   *  Internal; never persisted or sent to the native wire. */
  scope?: SpawnScope | undefined;
  /** Appended to the CLI's default system prompt (`--append-system-prompt`). */
  systemPrompt?: string;
  /** Private bundled tool server; capability values belong only in env. */
  squawkTools?: { name: string; command: string; args: string[] };
  userPrompt: string;
  /** Native trigger. userPrompt remains opening context; args belongs to the skill. */
  skill?: SkillTrigger;
  /** Continue sends this trigger only when the adapter opens a fresh native session. */
  resumeFallbackSkill?: SkillTrigger;
  /** Session-start context prefix (`<cezar-context>` blocks + separator) used only when a
   *  resumed launch falls back to a fresh native session (hearsay-tools/squawk#4690). */
  resumeFallbackContextPrefix?: string;
  /** Image blocks delivered with the first user message — screenshots pasted
   *  into the new-task form (spec 002's paste path, at task start). */
  images?: ContentBlock[] | undefined;
  /** The directory the agent runs in — also the only writable root. */
  cwd: string;
  /** The tool list and how it reached the runner. The zero-config default
   *  (`DEFAULT_ALLOWED_TOOLS`) includes `Bash` unrestricted unless the grant
   *  carries a `bashAllowlist`, so treat it as full shell access in `cwd`, not
   *  a sandboxed allowlist (#430). */
  toolGrant: ToolGrant;
  /** A governed session (every root and worker session the delegation listener provisions): turn off native tools that reach another
   * session where a runner keeps them separate from subagent messaging, for this
   * invocation only. Native subagents stay. Adapters map this intent; absent preserves
   * ordinary harness settings. Custom tools and unrestricted shell are not
   * hard-isolated (hearsay-tools/cezarion#2279). */
  restrictCrossSessionMessaging?: boolean;
  /** A bookkeeping call, such as the task namer: start the harness with as little of the user's
   *  and the project's setup as the runner can turn off (hooks, plugins, extensions, skills,
   *  context files, MCP servers, session saving), keeping auth and model selection. On a runner
   *  that ignores `toolGrant`, also restrict what its tools can do. What each runner turns off
   *  differs; its `*_SPEC_SUPPORT.minimal` row names its flags and what still loads or is saved.
   *  Absent keeps the ordinary harness setup. */
  minimal?: boolean;
  /** Extra directories the agent may read/write besides `cwd`. */
  additionalDirectories?: string[];
  /** Extra env vars for the agent process (merged over `process.env`) —
   *  e.g. HSQ_TASK_DIR / HSQ_ARTIFACTS_DIR / HSQ_TASK_ID. */
  env?: Record<string, string>;
  /** The Agents login in `env`, for a runner whose settings can change the variables of a command.
   *  Absent: the session uses the host login. */
  agentsLogin?: AgentsLoginEnv | undefined;
  model?: string | undefined;
  /** Reasoning-effort pin (#45). Canonical `low`/`medium`/`high`/`xhigh`/`max`;
   *  absent means each harness keeps its own default. Same class of override as
   *  `model`, so `modelsLocked` suppresses it too. */
  effort?: string | undefined;
  /** Wall-clock kill switch for the run (ms). */
  timeoutMs?: number | undefined;
  /**
   * Stable session id (UUID) so the user can take over interactively later:
   * `cd <repo> && claude --resume <sessionId>`.
   */
  sessionId?: string | undefined;
  /**
   * Spawn `claude --resume <sessionId>` instead of starting a fresh session —
   * picks up the on-disk conversation (used by "Continue" after a run ends).
   */
  resume?: boolean;
  /**
   * Full system prompt (skill + extra + session instructions) used only when an in-thread
   * resume cannot reopen the stored session and the runner falls back to a
   * fresh one. Continue omits the skill from `systemPrompt` on in-thread
   * resumes; this carries it for that fallback. Absent on resent runners.
   */
  resumeFallbackSystemPrompt?: string;
}

export type AgentRunSpecField = keyof AgentRunSpec;

/** A tool list a runner receives, with the command prefixes `Bash` is limited to. */
type ToolList = { readonly tools: readonly string[]; readonly bashAllowlist?: readonly string[] | undefined };

/**
 * A step's tool list as the runner receives it, resolved once before the runner
 * (hearsay-tools/cezarion#1810). The kind says where the list came from, so a
 * runner can tell no list from the step default, a worker's inherited grant and
 * a list someone wrote out. Each runner maps every kind in an exhaustive switch
 * that ends in `unknownToolGrant`, so a new kind fails to compile in each one.
 */
export type ToolGrant =
  /** No list: the harness keeps its own tool set. */
  | { readonly kind: 'unset'; readonly bashAllowlist?: readonly string[] | undefined }
  /** The step sets no `allowedTools`: `allowedToolsForStep`'s default for this runner. */
  | ({ readonly kind: 'step-default' } & ToolList)
  /** An owned worker's grant, pinned at spawn from its parent's. The identity keeps
   *  only the list, so the parent's default and its written list look the same. */
  | ({ readonly kind: 'inherited' } & ToolList)
  /** A list a workflow step or a Squawk caller wrote out, an empty one included. */
  | ({ readonly kind: 'explicit' } & ToolList);
export type ToolGrantKind = ToolGrant['kind'];

/**
 * What one runner does with one `AgentRunSpec` field. `honored` means setting
 * the field changes what reaches the backend, and `via` names the flag, request
 * field or process option it becomes. Not honored means the runner drops it,
 * and `reason` says why the wire cannot carry it or which product decision left
 * it unmapped — never "not implemented yet".
 */
export type SpecFieldSupport =
  | { readonly honored: true; readonly via: string }
  | { readonly honored: false; readonly reason: string };

/**
 * A runner's declaration, one entry per `AgentRunSpec` field. The harness
 * parity matrix drives each runner against its offline mock and fails any
 * declaration the recorded boundary contradicts, in either direction
 * (`harness-parity.test.ts`, #284) — so a caller reading `specSupport` reads
 * what the backend actually receives, not what the adapter meant to send.
 */
export type AgentRunSpecSupport = Readonly<Record<AgentRunSpecField, SpecFieldSupport>>;

/** The slice of `ChildProcess` a termination tracker needs — keeps the helper
 *  usable from the transport layer and from test fakes alike. */
export interface TrackableChild {
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  once(event: 'exit', listener: () => void): unknown;
}

/** One content block of a user message — mirrors the Anthropic wire format
 *  so it can be written to the claude CLI's stdin verbatim. */
export interface SkillTrigger {
  id: string;
  path?: string;
  args: string;
}

export type ContentBlock =
  /** A native trigger, valid only as the first block. Other blocks carry context/images. */
  | ({ type: 'skill' } & SkillTrigger)
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

/** Normalized event stream — the GUI renders these, the store persists them. */
export type AgentEvent =
  | { type: 'text'; text: string }
  | { type: 'tool-call'; id: string; tool: string; input: unknown }
  | { type: 'tool-result'; toolCallId: string; result: string; isError: boolean }
  /** An image inside a tool result (screenshot tools, Read on a PNG…) —
   *  raw base64 here; the run manager persists it and re-emits a URL. */
  | { type: 'image'; mediaType: string; data: string }
  | { type: 'token-usage'; tokensUsed: number }
  | { type: 'cost'; usd: number }
  /** The backend's real session id, once known — codex threads and opencode
   *  sessions mint their own id, so the run manager persists this to enable
   *  resume ("Continue") and "open in CLI". Claude's equals `spec.sessionId`. */
  | { type: 'session'; sessionId: string; resumed: boolean }
  /** `unconsumedInputIds`: agent input accepted in this turn that the model never
   *  read before the turn ended idle (#505). */
  | { type: 'turn-end'; unconsumedInputIds?: readonly string[] }
  /** Accepted agent input the harness will not read without a new prompt, reported
   *  outside a turn (an OpenCode lost wake) (#505). */
  | { type: 'input-unconsumed'; inputIds: readonly string[] }
  | { type: 'note'; message: string }
  | { type: 'done' }
  | { type: 'error'; message: string };

export interface AgentToolCallRecord {
  id: string;
  name: string;
  input: unknown;
}

export interface AgentRunResult {
  /** Concatenated assistant text across the run, trimmed. */
  text: string;
  toolCalls: AgentToolCallRecord[];
  /** Cost-weighted token usage; 0 when the backend surfaced no telemetry. */
  tokensUsed: number;
  sessionId?: string | undefined;
}

export interface SessionOptions {
  /** Native stdout/SSE activity, including progress and heartbeat frames that
   * do not map to presentation events. Used by managed open-turn liveness. */
  onActivity?: () => void;
  /** Close the session shortly after the first turn ends (single-turn
   *  behavior, used for non-interactive workflow steps). Interactive
   *  sessions omit this and control `end()` themselves. */
  autoEndAfterFirstTurn?: boolean | undefined;
  /** Internal synchronous veto, checked when the auto-end timer fires. A held
   * turn stays open; a later turn may auto-end normally. Explicit end/interrupt
   * and provider failure still close the session. */
  shouldAutoEnd?: () => boolean;
  /** Protocol-v2 channel: receives the normalized `UiEvent` stream emitted
   *  ALONGSIDE the v1 `AgentEvent`s (additive — v1 keeps flowing unchanged).
   *  RunManager consumption lands in R2 step 2.1. */
  onUiEvent?: (event: UiEvent) => void;
  /** The model thinks and the backend hides the text. A time signal with no content: it adds no
   *  event, and the host limits its rate. */
  onThinkingProgress?: () => void;
  /** Readiness hint only, not an acknowledgement or a turn completion. The
   * caller rechecks session identity, ask state and queue before retrying. */
  onAgentInputReady?: (() => void) | undefined;
  /** The model received these inputs (replay echo, userMessage item, …). Fires at most
   * once per ID and never from a transport acknowledgement (#505). */
  onAgentInputConsumed?: (inputIds: readonly string[]) => void;
  /** The session's backend process was replaced after `startSession` returned (OMP's R13
   *  respawn, OpenCode's retried `opencode serve` start — #872); `AgentSession.pid` already
   *  names the new one. Callers that registered the
   *  first pid for telemetry or cleanup register this one instead. */
  onPidChange?: (pid: number) => void;
}

/** What a runner sends beside a tool call's arguments: the MCP request's `_meta`, or `{ agent }` from
 *  an extension's call context. Only scalars, up to one object deep, reach the session. */
export type AgentToolCallMeta = Readonly<Record<string, unknown>>;

/**
 * A live logical agent session. A backend may replace its process during the
 * session (`onPidChange`) and resume the same native session id for follow-ups.
 */
export interface AgentSession {
  /** Resolves when the backend process exits — the session is fully over. */
  result: Promise<AgentRunResult>;
  /** Resolves once the provider has accepted the session's opening prompt (or booted its session
   *  wire). Optional for external plugins and test doubles whose opening prompt is synchronous. */
  readonly openingReady?: Promise<void> | undefined;
  /** OS pid of the spawned backend process — the root of the run's process
   *  tree (agents spawn Bash children under it). Absent when the spawn
   *  failed before a pid existed. Feeds live resource telemetry (#348). */
  readonly pid?: number | undefined;
  /** Write a user message into the live session. False when it is closed. */
  sendMessage(content: ContentBlock[]): boolean;
  /** True when a native subagent of this session made the Squawk tool call (hearsay-tools/squawk#5865).
   *  Read only the runner's own data about the call. False when that data does not say, because a
   *  wrong true refuses the session's own agent. Absent when the runner has no such data. */
  isSubagentToolCall?(meta: AgentToolCallMeta): boolean;
  /** Resolve a native approval using opaque runner-owned request/option ids. */
  respondPermission?(requestId: string, optionId: string): boolean;
  /** Answer a live native question using the `requestId` emitted on its `ask.requested` event.
   *  Returns false when closed or when `requestId` no longer matches the pending native ask. */
  respondQuestion?(requestId: string, text: string): boolean;
  /** Synchronous non-human reservation: false refuses without writing; a Promise
   * confirms the HARNESS ACCEPTED the input — mid-turn on a `steer` runner — not that
   * the model consumed it (#505). Reject retains caller ownership for replay.
   * `inputIds` correlate `onAgentInputConsumed` and `turn-end.unconsumedInputIds`.
   * Never fall back to the human-answer seam. A submission this session's own `end()`
   * cuts off rejects with `SessionEndedBeforeAcknowledgement`; any other rejection is a
   * delivery failure (hearsay-tools/squawk#3508). */
  sendAgentMessage(content: ContentBlock[], inputIds?: readonly string[]): false | Promise<void>;
  /**
   * Drop follow-ups queued while a turn was still in flight. A turn end that
   * surfaces a question (a `squawk_ask` card or the human gate) calls this so a
   * mid-turn `sendMessage` cannot start a new turn after the question. Backends
   * that never queue (they write or steer immediately) no-op.
   */
  discardQueuedMessages(): void;
  /** True while this session still holds a human follow-up from `sendMessage`
   *  that the model has not consumed and that the runner will still deliver (#486).
   *  A held input releases only when (a) the normalized `turn.started` of the turn
   *  that carries it has been emitted, (b) it is read inside an open normalized turn,
   *  or, when input consumption is unobservable, at that carrying turn's completion,
   *  or (c) a rejection or a close means it can never start, or a
   *  `discardQueuedMessages` drops it. A discard cannot retract an input the wire
   *  already wrote or spawned: the runner then either drops only the hold, and the
   *  input can still run, or keeps the hold because its discard is a no-op (the H2
   *  entries of `PARITY_EXEMPTIONS`). Close needs no runner code: run.ts reads
   *  the hold only while the session is `open`. A native ack, a native run-start
   *  frame, a spawn or a queue shift is not a release on its own; it releases only
   *  when one of those exits already holds. run.ts parks a boundary whose hold reads
   *  false (hearsay-tools/cezarion#1112). A held follow-up that
   *  drains at an idle boundary without opening a new turn must call
   *  `onAgentInputReady` so run.ts can re-settle that boundary; the 250 ms recheck is
   *  the backstop. Each runner's hold comment lists its exit frames. */
  holdsHumanInput(): boolean;
  /** Count of human follow-ups still held behind `holdsHumanInput`. Every built-in
   *  runner reports it from the same state `holdsHumanInput` reads
   *  (`holdsHumanInput() === count > 0`). Optional only on wrappers and test fakes. */
  heldHumanInputCount?(): number;
  /** Graceful close: end input, then a SIGTERM→SIGKILL watchdog. */
  end(): void;
  /**
   * The close after an accepted done (hearsay-tools/squawk#1680). Exactly the runners whose facts
   * row declares `nativePermission: 'after-turn'` implement it. `open` reads false at once, so the
   * session takes no input. It stays up `AUTO_END_DELAY_MS` for a permission request the wire raises
   * after the turn ended; such a request still reaches `respondPermission`, and the session ends once
   * none is pending and the turn it reopened has ended. Every other runner closes with `end()`.
   */
  endWhenQuiet?(): void;
  /** True from `endWhenQuiet` until the session ends: closed to input, still live for its late
   *  permission request and for a human Finish or Stop. */
  readonly closingQuietly?: boolean;
  /** Hard stop (used by cancel). */
  interrupt(): void;
  /** True while the session still accepts messages. */
  readonly open: boolean;
}

/**
 * How a runner admits input while a turn runs (hearsay-tools/cezarion#505). The fields shared by both modes; a
 * runner declares one of the `InputDelivery` variants.
 */
interface InputDeliveryFacts {
  /** Whether the wire tells us when the model actually received the input. */
  readonly consumption: 'observable' | 'unobservable';
  /**
   * What resolves `sendAgentMessage`'s Promise (hearsay-tools/cezarion#2991). `write`: the local
   * pipe write, so the provider can neither delay nor reject it (Claude's stdin). `response`: a
   * native signal the provider can delay or reject (an RPC result, an HTTP acknowledgement, a
   * prompt response id, or the first agent update in the ACP turn a prompt opens).
   */
  readonly acknowledgement: 'write' | 'response';
  /** The native mechanism. Documentation only: no code branches on it. */
  readonly via: string;
}
/**
 * `steer`: non-human input is accepted mid-turn and consumed inside the running turn.
 * `boundary`: it is refused while busy.
 *
 * `humanInputAtTurnEnd` says whether a human `sendMessage` written while a turn runs can still
 * be held, unread, when that turn ends (hearsay-tools/cezarion#2991); turn-end code then keeps
 * the session for the turn it opens. `never-held`: the harness always reads it inside the
 * running turn. `held-when-late`: it reads it in the running turn, unless it arrives after the
 * turn's last model call; then the harness holds it and it opens the next turn.
 * `always-held`: the harness queues it until the running turn ends, and it opens the next turn.
 * A boundary runner has no mid-turn input channel, so the type fixes it to `always-held`. A
 * message written after the harness already ended the turn natively is not mid-turn input.
 */
export type InputDelivery = InputDeliveryFacts & (
  | { readonly mode: 'steer'; readonly humanInputAtTurnEnd: 'never-held' | 'held-when-late' | 'always-held' }
  | { readonly mode: 'boundary'; readonly humanInputAtTurnEnd: 'always-held' }
);
/**
 * How this runner delivers `spec.systemPrompt` across session/process boundaries (#790).
 *
 * - `resent`: every session/process receives `spec.systemPrompt` again. Claude
 *   `--resume` keeps the launch `--append-system-prompt` and ignores new flags
 *   (resending is harmless; changed extra/delegation/artifact/session
 *   instructions never reach a resumed session). Pi `--session` *replaces*
 *   stored prompt sections with the new flags, so resend is required — a
 *   resumed skill task lacks the playbook unless the caller sends it. OMP was
 *   not live-verified (not installed here) and is declared `resent` as the
 *   safe value.
 * - `in-thread`: the system prompt was prepended into the opening turn and is
 *   part of the resumed thread's history (OpenCode, Codex). Re-sending
 *   the skill on the same session duplicates it; a fresh-session continuation
 *   (no `sessionId`, or OpenCode's lost-session fallback) still needs it.
 *
 * The flag is the caller's dedupe policy for the skill prefix, not a statement
 * that in-thread runners ignore `systemPrompt` on resume. Codex and
 * OpenCode still re-prepend the whole `spec.systemPrompt` (extra prompt + session instructions)
 * on every resumed opening turn; Continue omits only the skill prefix on a
 * same-session in-thread resume.
 */
export type SystemPromptOnResume = 'resent' | 'in-thread';

/** Builds the runner for a backend id. The engine depends on this type only; the entry points
 *  pass `createRunner` from `runner-registry.ts`, which loads the registered runner's adapter, and
 *  a test passes a factory for the one runner it drives (hearsay-tools/cezarion#2939). */
export type RunnerFactory = (backend: string | undefined) => Promise<AgentRunner>;

export interface AgentRunner {
  readonly backend: string;
  /** Which `AgentRunSpec` fields this runner honors, and how — see `AgentRunSpecSupport`. */
  readonly specSupport: AgentRunSpecSupport;
  /** How this runner carries `spec.systemPrompt` onto a resumed session (#790). Required. */
  readonly systemPromptOnResume: SystemPromptOnResume;
  /** How non-human input is admitted while a turn runs; absent means `boundary` (#505). */
  readonly inputDelivery?: InputDelivery;
  /** This runner's row of `RUNNER_FACTS` (hearsay-tools/cezarion#2991). Every built-in runner
   *  declares it; optional only on wrappers and test fakes. Shared code reads the table by id. */
  readonly facts?: RunnerFacts;
  run(spec: AgentRunSpec, onEvent?: (event: AgentEvent) => void): Promise<AgentRunResult>;
  startSession(
    spec: AgentRunSpec,
    onEvent?: (event: AgentEvent) => void,
    opts?: SessionOptions,
  ): AgentSession;
  interrupt(): Promise<void>;
}
