import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import type { Wait } from '@open-mercato/cezar-contract/waits';
import { isUsageLimitHold } from '@open-mercato/cezar-contract/usage-limit-hold';
import { uuidFrom } from '../../core/uuid-from.ts';
import { commandText } from '../../home/command.ts';
import type { RunEventLog, RunLookup } from '../../runs/ports.ts';
import type { RunEvent, RunRecord } from '../../runs/store.ts';
import { topLevelAssistantText } from '../../runs/task-result-builder.ts';
import { describeWait, isSquawkHumanWait } from '../waits.ts';
import { waitKindForWait } from './wait-kind-registry.ts';
import { waitPolicyForWait } from './wait-kinds.ts';

/** How much of the supervised task's last message a park notice quotes. */
export const PARK_NOTICE_EXCERPT_MAX = 1000;

/** Prefix shared by supervisor park and hold notices (hearsay-tools/squawk#4780). */
export const SUPERVISOR_NOTICE_PREFIX = 'Squawk notice: ';

export type SupervisorNoticeKind = 'park' | 'hold';

/**
 * A supervisor waiting on a task wakes only on its outcome or the wait's deadline, so a task that
 * parks before finishing leaves its supervisor asleep (hearsay-tools/cezarion#1327). Squawk then
 * posts a `source: 'lifecycle'` inbox notice directly to the supervisor (hearsay-tools/squawk#4780):
 * it wakes the supervisor and closes no wait. The ID derives from the supervised task and the
 * supervisor's wait, so one wait gets at most one notice from each task, and crash recovery finds
 * the same input without duplicating it.
 */
export function parkNoticeId(workerRunId: string, waitId: string): string {
  return uuidFrom(`worker-park:${workerRunId}:${waitId}`);
}

/** At most one hold notice per supervised task and supervisor wait: distinct from turn-park notices. */
export function holdNoticeId(workerRunId: string, waitId: string): string {
  return uuidFrom(`worker-hold:${workerRunId}:${waitId}`);
}

/** Indexed projection ID on the supervised task once a park or hold notice is committed. */
export function noticeProjectionId(kind: SupervisorNoticeKind, waitId: string): string {
  return `${kind}-notice-sent:${waitId}`;
}

/** Indexed projection ID when another input already occupies the deterministic notice ID. */
export function noticeIdInUseProjectionId(kind: SupervisorNoticeKind, waitId: string): string {
  return `${kind}-notice-id-in-use:${waitId}`;
}

/** Indexed projection ID when a park or hold notice was skipped because the supervisor inbox was full. */
export function parkNoticeSkippedProjectionId(waitId: string): string {
  return `park-notice-skipped:${waitId}`;
}

/** Whether the task's own turn parked it (`parkReason`, ADR 0064), the one park that earns a
 *  notice (hearsay-tools/squawk#3502). A row saved before the fact reads as a turn's park unless it
 *  is a usage-limit hold. */
export function parkedByTurn(run: Pick<RunRecord, 'status' | 'autoResumeAt' | 'parkReason'>): boolean {
  return (run.parkReason ?? (isUsageLimitHold(run) ? 'hold' : 'turn')) === 'turn';
}

/** True when `input` in the supervisor's inbox is this task's own park/hold notice (an E5
 *  lifecycle notice or a pre-E5 progress notice from the task itself), rather than a colliding
 *  message from another task. */
export function isOwnSupervisorNotice(input: AgentInput, taskId: string, supervisorId: string): boolean {
  if (input.source === 'lifecycle' && input.purpose === undefined && !input.conversation) return true;
  return input.source === 'agent' &&
    input.conversation?.senderRunId === taskId &&
    input.conversation.recipientRunId === supervisorId &&
    input.conversation.kind === 'progress';
}

/** The supervisor's first open wait that awaits `taskId` (via `WaitKindRegistration.awaitsTask`)
 *  and has not already been noticed. */
export function parkNoticeWait(
  taskId: string,
  waits: readonly Wait[],
  store: RunLookup,
  alreadyNoticed: (wait: Wait) => boolean,
): Wait | undefined {
  return waits.find((wait) =>
    wait.phase === 'open' &&
    waitKindForWait(wait)?.awaitsTask?.(wait, taskId, store) === true &&
    !alreadyNoticed(wait));
}

/** Whether the supervised task emitted a `supervisor-contact` event for `supervisorRunId` at or
 *  after `since` (the start of its parking turn), surviving conversation ledger compaction
 *  (hearsay-tools/squawk#4780). */
export function contactedSupervisorSince(
  events: readonly RunEvent[],
  supervisorRunId: string,
  since: string | undefined,
): boolean {
  if (since === undefined) return false;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.type === 'supervisor-contact' && event.supervisorRunId === supervisorRunId) {
      const contactedAt = typeof event.sentAt === 'string' ? event.sentAt : event.ts;
      if (contactedAt >= since) return true;
    }
    if (event.type === 'turn.started') break;
  }
  return false;
}

/** The turn the supervised task parked in: when it started, and its last top-level assistant text.
 *  An event log without a `turn.started` gives no start, and the whole log is that turn. */
export function parkingTurn(events: readonly RunEvent[]): { startedAt?: string; text?: string } {
  let text: string | undefined;
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!;
    if (event.type === 'turn.started') return { startedAt: event.ts, ...(text === undefined ? {} : { text }) };
    const said = text === undefined ? topLevelAssistantText(event) : undefined;
    if (said?.trim()) text = said;
  }
  return text === undefined ? {} : { text };
}

/** The task's own words, without Squawk's control lines, cut to `PARK_NOTICE_EXCERPT_MAX`. */
export function parkNoticeExcerpt(text: string): string | undefined {
  const prose = text.split('\n').filter(line => !line.trim().startsWith('CEZ:')).join('\n').trim();
  if (!prose) return undefined;
  return prose.length > PARK_NOTICE_EXCERPT_MAX ? `${prose.slice(0, PARK_NOTICE_EXCERPT_MAX)}…` : prose;
}

/** What the supervisor reads: who parked, what it waits on, what it last said, and what to do next. */
export function formatParkNoticeText(input: { workerRunId: string; waitId: string; waits: readonly Wait[]; lastText?: string }): string {
  // A worker parked on a question gets no notice; its question reaches the supervisor instead.
  const open = input.waits.filter(wait => wait.phase === 'open' && !waitPolicyForWait(wait).userAnswers && !isSquawkHumanWait(wait));
  const excerpt = input.lastText === undefined ? undefined : parkNoticeExcerpt(input.lastText);
  return [
    `${SUPERVISOR_NOTICE_PREFIX}your worker ${input.workerRunId} parked before finishing. Your wait ${input.waitId} stays open; this message closes no wait.`,
    open.length ? `It waits on: ${open.map(describeWait).join('; ')}.` : 'It has no open wait: it waits for a message from you.',
    ...(excerpt === undefined ? [] : ['Its last message:', excerpt]),
    commandText(`Check it with cez worker inspect ${input.workerRunId}, or instruct it with cez message request ${input.workerRunId} '<instruction>' --id <new-message-UUID>.`),
  ].join('\n');
}

/** Build the `source: 'lifecycle'` AgentInput for a park notice, redacted. */
export function parkNoticeInput(input: {
  workerRunId: string; supervisorRunId: string; waitId: string; waits: readonly Wait[]; lastText?: string; now: string; redact(text: string): string;
}): AgentInput {
  return {
    id: parkNoticeId(input.workerRunId, input.waitId),
    source: 'lifecycle',
    parentRunId: input.supervisorRunId,
    text: input.redact(formatParkNoticeText(input)),
    createdAt: input.now,
  };
}

/** What the supervisor reads when a worker enters a usage-limit or provider-error hold. */
export function formatHoldNoticeText(input: {
  workerRunId: string; waitId: string; reason: 'usage-limit' | 'provider-error'; resumeAt: string;
  error?: string; runner?: string; model?: string; effort?: string;
}): string {
  const kind = input.reason === 'provider-error' ? 'provider error' : 'usage limit';
  const detail = input.error ? parkNoticeExcerpt(input.error) : undefined;
  const settings = [
    ...(input.runner ? [`runner: ${input.runner}`] : []),
    ...(input.model ? [`model: ${input.model}`] : []),
    ...(input.effort ? [`effort: ${input.effort}`] : []),
  ];
  return [
    `${SUPERVISOR_NOTICE_PREFIX}your worker ${input.workerRunId} hit a ${kind} and is on hold until ${input.resumeAt}. Your wait ${input.waitId} stays open; this message closes no wait.`,
    ...(detail === undefined ? [] : [`Error: ${detail}`]),
    ...(settings.length ? [`Current settings: ${settings.join(', ')}.`] : []),
    commandText(`Wait for automatic resume, inspect with cez worker inspect ${input.workerRunId}, or resume now with cez worker resume ${input.workerRunId} '<instruction>' --id <new-message-UUID> [--model <model>] [--effort <level>].`),
  ].join('\n');
}

/** Build the `source: 'lifecycle'` AgentInput for a hold notice, redacted. */
export function holdNoticeInput(input: {
  workerRunId: string; supervisorRunId: string; waitId: string; reason: 'usage-limit' | 'provider-error'; resumeAt: string;
  error?: string; runner?: string; model?: string; effort?: string; now: string; redact(text: string): string;
}): AgentInput {
  return {
    id: holdNoticeId(input.workerRunId, input.waitId),
    source: 'lifecycle',
    parentRunId: input.supervisorRunId,
    text: input.redact(formatHoldNoticeText(input)),
    createdAt: input.now,
  };
}

/** Another input already took the notice's deterministic ID in the supervisor inbox
 *  (hearsay-tools/cezarion#1990 review): no notice can be sent for this wait, and the task's log
 *  says so once. */
export function parkNoticeIdInUse(
  store: { readonly eventLog: RunEventLog },
  workerId: string,
  waitId: string,
  kind: SupervisorNoticeKind = 'park',
): void {
  const projectionId = noticeIdInUseProjectionId(kind, waitId);
  if (store.eventLog.hasProjection(workerId, projectionId)) return;
  store.eventLog.appendEvent(workerId, {
    type: 'note',
    tone: 'warning',
    projectionId,
    message: kind === 'hold'
      ? 'On hold, but the hold notice ID is already in use in the supervisor inbox: no hold notice was sent.'
      : 'Parked, but the park notice ID is already in use in the supervisor inbox: no park notice was sent.',
  });
}

/** Record once that a park or hold notice could not be queued because the supervisor inbox was full. */
export function recordParkNoticeSkipped(store: { readonly eventLog: RunEventLog }, workerId: string, waitId: string): void {
  const projectionId = parkNoticeSkippedProjectionId(waitId);
  if (store.eventLog.hasProjection(workerId, projectionId)) return;
  store.eventLog.appendEvent(workerId, {
    type: 'note',
    tone: 'warning',
    projectionId,
    message: 'Parked, but the supervisor inbox is full: no park notice was sent.',
  });
}
