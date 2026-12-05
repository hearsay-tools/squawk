import { commandText } from '../home/command.ts';
import { transitionTurnBoundary } from './run/turn-boundary.ts';
import type { DoneErrorCode, SquawkDoneAnswer } from '@open-mercato/cezar-contract';
import { WAIT_MESSAGE_MAX } from '@open-mercato/cezar-contract/wait-limits';
import type { RunRecord, RunStore } from '../runs/store.ts';
import { retiredFinishPatch } from '../runs/run-exits.ts';
import type { ActiveRun } from './active-run.ts';

type DoneRefusal = Extract<SquawkDoneAnswer, { ok: false }>;
export type CompletionRefusal = {
  code: DoneErrorCode;
  message: string;
  workers: NonNullable<DoneRefusal['workers']>;
  liveWorkerIds: string[];
  requestIds?: string[];
  oncePerCycle?: boolean;
  registerAutoWait?: () => void;
};

/** Read-only core completion policy for supervised tasks. Feature obligations evaluate via `CompletionObligationRegistry`. */
export function rootCompletionRefusal({ questions, blockers }: {
  questions: { workerId: string; askSeq?: number | undefined; messageId?: string | undefined }[];
  blockers: { workerId: string; reason: string }[];
}): CompletionRefusal | undefined {
  // Every command spelled out while it fits the contract's bound, else the general form:
  // `workers` still lists each worker.
  const fit = (full: string, general: string) => full.length <= WAIT_MESSAGE_MAX ? full : general;
  if (questions.length) {
    const allLegacy = questions.every((q): q is { workerId: string; messageId: string } => q.messageId !== undefined);
    const allHaveAskSeq = questions.every((q): q is { workerId: string; askSeq: number } => q.askSeq !== undefined);
    const full = allLegacy
      ? commandText(`Your workers asked questions you have not answered. Answer each (${questions.map(q => `\`cez message reply ${q.workerId} '<answer>' --id <new-UUID> --request-id ${q.messageId}\``).join(', ')}), then call squawk_done again.`)
      : allHaveAskSeq
        ? commandText(`Your supervised tasks asked questions you have not answered. Answer each (${questions.map(q => `\`cez worker answer ${q.workerId} --ask ${q.askSeq} '<answer>'\``).join(', ')}), then call squawk_done again.`)
        : commandText(`Your supervised tasks asked questions you have not answered (${questions.map(q => q.workerId).join(', ')}). Answer each (\`cez worker answer <worker-id> --ask <askSeq> '<answer>'\`), then call squawk_done again.`);
    const general = allLegacy
      ? commandText(`Your workers asked ${questions.length} questions you have not answered; \`workers\` lists the workers and \`cez message inbox\` shows each question. Answer each (\`cez message reply <worker-id> '<answer>' --id <new-UUID> --request-id <question-id>\`), then call squawk_done again.`)
      : commandText(`Your supervised tasks asked ${questions.length} questions you have not answered; \`workers\` lists them. Answer each (\`cez worker answer <worker-id> --ask <askSeq> '<answer>'\`), then call squawk_done again.`);
    return {
      code: 'worker_questions',
      message: fit(full, general),
      workers: questions.map(q => ({ worker_id: q.workerId, reason: 'question' })),
      liveWorkerIds: [],
    };
  }
  const live = blockers.filter(b => b.reason === 'outstanding').map(b => b.workerId);
  if (live.length) {
    return { code: 'workers_outstanding', message: fit(`Workers are still live: ${live.join(', ')}. Wait for them (\`worker wait ${live.join(' ')}\`, then end your turn) or stop them (${live.map(id => `\`worker stop ${id}\``).join(', ')}), collect their results, then call squawk_done again.`,
      `${live.length} workers are still live; \`workers\` lists them. Wait for them (\`worker wait <worker-id>...\`, then end your turn) or stop them (\`worker stop <worker-id>\`), collect their results, then call squawk_done again.`),
    workers: live.map(worker_id => ({ worker_id, reason: 'outstanding' })), liveWorkerIds: live };
  }
  const uncollected = blockers.filter(b => b.reason === 'uncollected').map(b => b.workerId);
  if (uncollected.length) {
    return { code: 'workers_uncollected', message: fit(`Settled worker results are not collected yet. Collect each (${uncollected.map(id => `\`worker collect ${id}\``).join(', ')}), then call squawk_done again.`,
      `${uncollected.length} settled worker results are not collected yet; \`workers\` lists them. Collect each (\`worker collect <worker-id>\`), then call squawk_done again.`),
    workers: uncollected.map(worker_id => ({ worker_id, reason: 'uncollected' })), liveWorkerIds: [] };
  }
  return undefined;
}

/** Tool answers and delivered nudges count once in the same completion cycle. */
export function recordRequestRefusal(state: ActiveRun, refusal: CompletionRefusal, tool = false): void {
  transitionTurnBoundary(state, {
    kind: 'completion-refusal',
    phase: 'record',
    session: state.liveSession.session,
    code: refusal.code,
    tool,
    ...(refusal.oncePerCycle ? { oncePerCycle: true } : {}),
    ...(refusal.requestIds?.length || refusal.registerAutoWait ? { hasAutoWait: true } : {}),
  });
}


/** A human message or a wake (hearsay-tools/cezarion#1301): the turn it opens or steers no longer
 *  answers a refusal nudge, so its blocked done gets a fresh nudge rather than the second step. */
export function startCompletionCycle(state: ActiveRun): void {
  transitionTurnBoundary(state, { kind: 'input-submitted', phase: 'completion-cycle', session: state.liveSession.session });
}

/** Terminal publication retires the accepted Finish intent in the same run write. */
export function settledRootFinishPatch(store: RunStore, runId: string): Partial<Pick<RunRecord, 'delegation'>> {
  return retiredFinishPatch(store.getRun(runId) ?? {});
}

/** Recovery of a failed Finish keeps the error and releases its stale continuation gate. */
export function repairFailedRootFinish(store: RunStore, run: RunRecord): void {
  if (run.status !== 'failed') return;
  const patch = settledRootFinishPatch(store, run.id);
  if (patch.delegation) store.updateRun(run.id, patch);
}
