import type { RunRecord } from '../runs/store.ts';
import { INBOX_LIMIT } from '../core/uuid-from.ts';
import { supervisorIdOf } from '../runs/task-rights.ts';

/** Where a supervised task's question goes (hearsay-tools/squawk#4779): its direct supervisor
 *  (`supervisorIdOf`), a close when either end has stopped, or the reason a live supervisor cannot
 *  take the notice, which Squawk answers. */
export type WorkerQuestionRouting =
  | { supervisorId: string }
  | { close: 'worker-stopped' | 'parent-stopped' }
  | { undeliverable: string };

const LIVE = ['queued', 'running', 'waiting'];

export function workerQuestionRouting(task: RunRecord, supervisor: RunRecord | undefined, reads: {
  unreadable(id: string): boolean; supervisorEnding(supervisor: RunRecord): boolean;
}): WorkerQuestionRouting {
  // Recovery can find a question that never left a task which has since stopped or was destroyed.
  if (!LIVE.includes(task.status) || task.stopping || (task.delegation?.role === 'worker' && task.delegation.destroy)) {
    return { close: 'worker-stopped' };
  }
  const supervisorId = supervisorIdOf(task);
  if (supervisorId === undefined) return { close: 'parent-stopped' };
  if (!supervisor) {
    return reads.unreadable(supervisorId) ? { undeliverable: 'the parent record cannot be read' } : { close: 'parent-stopped' };
  }
  if (supervisor.delegation?.role === 'invalid' || !LIVE.includes(supervisor.status) || supervisor.stopping ||
    (supervisor.delegation?.role === 'worker' && supervisor.delegation.destroy) || reads.supervisorEnding(supervisor)) {
    return { close: 'parent-stopped' };
  }
  const undelivered = (supervisor.agentInputs ?? []).filter(entry => !entry.deliveredAt).length;
  if (undelivered >= INBOX_LIMIT) return { undeliverable: 'the supervisor inbox is full' };
  return { supervisorId };
}
