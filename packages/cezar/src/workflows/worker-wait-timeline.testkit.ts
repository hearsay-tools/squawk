/**
 * The worker-wait helpers that need no fixture: `until`, the event timeline and the readers of a
 * run's worker wait. `worker-wait-core.testkit.ts` re-exports them. A test that uses only these
 * imports this module, so it loads no `RunManager` (hearsay-tools/cezarion#3242).
 */
import { expect, vi } from 'vitest';
import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import type { WorkerWait } from '@open-mercato/cezar-contract/delegation';
import { hasRequestDeadline, hasTaskDeadline, workerWaitEntryToLegacy, workerWaitView, type DeadlinedRequestWaitEntry, type DeadlinedTaskWaitEntry, type RequestWaitEntry, type TaskWaitEntry } from '@open-mercato/cezar-contract/waits';
import type { RunEvent, RunRecord } from '../runs/store.ts';
import { decodeTaskWaitRow } from '../runs/task-wait-codec.ts';
import { holdNoticeId, parkNoticeId } from './run/supervisor-notices.ts';

export const terminal = ['review', 'done', 'failed', 'cancelled'];
/** Every failure names its predicate; `explain` adds state, such as `() => timeline(id)`, lazily. */
export async function until(predicate: () => boolean, explain?: () => string) {
  // bound: fail a stuck state/termination check after 15 s; the predicate remains the signal.
  await vi.waitFor(() => expect(predicate()).toBe(true), { timeout: 15_000, interval: 10 }).catch((error: unknown) => {
    if (error instanceof Error) {
      let explanation = '';
      try {
        if (explain) explanation = `${explain()}: `;
      } catch (diagnosticError) {
        explanation = `diagnostics unavailable: ${String(diagnosticError)}: `;
      }
      error.message = `Waiting for ${predicate.toString()}\n${explanation}${error.message}`;
    }
    throw error;
  });
}
/** A run's events after `afterSeq`, one line each: seq, UTC time of day, type, turn, step and the
 *  first characters of its text, note or message. The time shows whether a stuck wait began late or
 *  stalled after its last event (hearsay-tools/squawk#2535). An event without a `turnId` takes the
 *  one its `turn.started` opened, until the `turn-end`; events between turns show `turn=-`. The last line, `assertion`, takes the
 *  `: expected …` that Vitest appends to a message. */
export function formatTimeline(runId: string, events: readonly RunEvent[], afterSeq = 0): string {
  const lines: string[] = []; let turn: string | undefined;
  for (const event of events) {
    const own = typeof event.turnId === 'string' ? event.turnId : undefined;
    if (event.type === 'turn.started') turn = own;
    if (event.seq > afterSeq) {
      // A note's `message` is a string; a conversation message's is an object with its `text`.
      const message = typeof event.message === 'object' && event.message !== null ? (event.message as { text?: unknown }).text : event.message;
      const said = typeof event.text === 'string' ? event.text : typeof message === 'string' ? message : '';
      const excerpt = said.replace(/\s+/g, ' ').trim();
      lines.push(`  ${event.seq} ${event.ts.slice(11, 23)} ${event.type} turn=${own ?? turn ?? '-'} step=${event.stepId ?? '-'}`
        + (excerpt ? ` ${JSON.stringify(excerpt.length > 80 ? `${excerpt.slice(0, 80)}…` : excerpt)}` : ''));
    }
    if (event.type === 'turn-end') turn = undefined;
  }
  return [`events of run ${runId} after seq ${afterSeq}:`, ...(lines.length ? lines : ['  (none)']), 'assertion'].join('\n');
}
/** Decode a raw on-disk schema-16 run row (from `readPersistedRuns`) on a shallow copy so readers work on disk or store records alike. */
function decodedRun(run: RunRecord | undefined): RunRecord | undefined {
  if (!run) return undefined;
  const copy: Record<string, unknown> = { ...run };
  decodeTaskWaitRow(copy);
  return copy as RunRecord;
}
/** The run's worker wait in the legacy `WorkerWait` shape (`workerWaitView`): since
 *  hearsay-tools/cezarion#1235 phase 3a an agent's worker wait is a `worker` entry in the list. */
export const waitOf = (run: RunRecord | undefined): WorkerWait | undefined => {
  const decoded = decodedRun(run);
  return decoded ? workerWaitView(decoded) : undefined;
};
/** The newest settled worker/request wait (`lastWaits`), in the legacy shape: what `delegation.lastWait` was. */
export const lastWaitOf = (run: RunRecord | undefined): WorkerWait | undefined => {
  const entry = (decodedRun(run)?.lastWaits ?? []).filter((wait): wait is DeadlinedTaskWaitEntry | DeadlinedRequestWaitEntry =>
    (wait.kind === 'task' && wait.relation === 'supervised' && hasTaskDeadline(wait))
    || (wait.kind === 'request' && hasRequestDeadline(wait))).at(-1);
  return entry ? workerWaitEntryToLegacy(entry) : undefined;
};
/** The open worker/request entry of a run, for fixtures that move its deadline. */
export const workerEntryOf = (run: RunRecord | undefined): TaskWaitEntry | RequestWaitEntry | undefined =>
  (decodedRun(run)?.waits ?? []).filter((wait): wait is TaskWaitEntry | RequestWaitEntry =>
    ((wait.kind === 'task' && wait.relation === 'supervised') || wait.kind === 'request') && wait.phase === 'open').at(-1);
/** Whether `input` is a supervised worker's deterministic park or hold notice for one of `run`'s
 *  supervised task waits (hearsay-tools/squawk#4780). */
export function isWorkerParkNotice(run: RunRecord | undefined, input: AgentInput): boolean {
  if (!run || input.source !== 'lifecycle' || input.purpose !== undefined || input.conversation) return false;
  const decoded = decodedRun(run);
  for (const wait of [...decoded?.waits ?? [], ...decoded?.lastWaits ?? []]) {
    if (wait.kind !== 'task' || wait.relation !== 'supervised') continue;
    for (const workerId of wait.ids) {
      if (input.id === parkNoticeId(workerId, wait.id) || input.id === holdNoticeId(workerId, wait.id)) return true;
    }
  }
  return false;
}
/** The root took input that is not its workers' own messages or deterministic park/hold notices.
 *  An idle worker tells its parent why it parked (hearsay-tools/cezarion#1327,
 *  hearsay-tools/cezarion#2410, hearsay-tools/squawk#4780); a wake's own input is what a
 *  capacity check reads. */
export function deliveredBesideWorkerMessages(run: RunRecord | undefined): boolean {
  return !!run?.agentInputs?.some(input => input.deliveredAt &&
    !(input.conversation && input.conversation.senderRunId !== run.id && input.conversation.recipientRunId === run.id) &&
    !isWorkerParkNotice(run, input));
}
