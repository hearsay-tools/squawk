import { WAIT_KINDS } from './run/wait-kinds.ts';
import { WaitCapacityError } from '../runs/wait-capacity.ts';
import type { RunRecord, TaskWaitEntry, TaskWaitFor, TaskWaitRelation, Wait, WaitErrorCode } from '@open-mercato/cezar-contract';
import { WAIT_LIMIT } from '@open-mercato/cezar-contract/wait-limits';
import { DelegationPolicyError, MessagingOffError } from '../core/delegation-error.ts';
import { familyRecordOf, grantsOf, holdsOperation, mayOperate, messageRelation } from '../runs/task-rights.ts';
import type { ConversationLedger } from '../runs/ports.ts';
import { acceptedRequest } from '../runs/conversation-ledger.ts';
import { openWaits } from './waits.ts';

/**
 * Who a run may wait on, and what a task or request wait checks at registration: supervised
 * workers, peer root tasks (E3, spec `2026-12-02-task-waits.md` Decision 2), or replies to its
 * own requests. Pure reads of the records `getRun` returns; refusals throw `DelegationPolicyError`.
 * RunManager owns the commit, the arming and the park.
 */
type GetRun = (id: string) => RunRecord | undefined;
const LIVE = ['queued', 'running', 'waiting'];

export interface ResolvedTaskWaitScope {
  relation: TaskWaitRelation;
  for: TaskWaitFor[];
}

/** Scope of a wait on workers: only a task holding `wait` may select, and only workers it supervises. */
export function assertOwnedWorkerWaitScope(run: RunRecord, workerIds: readonly string[], getRun: GetRun): void {
  if (!holdsOperation(run, 'wait')) throw new DelegationPolicyError('denied_scope', 'Only a parent may wait for owned workers');
  for (const id of workerIds) {
    if (!mayOperate(run, getRun(id), 'wait')) throw new DelegationPolicyError('denied_scope', 'not an owned worker');
  }
}

/** Scope of a wait on replies: a task that may message may wait on replies to its own accepted
 *  requests, read from its family record's conversation. Who holds that record changes nothing. */
export function assertRequestWaitScope(run: RunRecord, requestIds: readonly string[], getRun: GetRun, ledger: ConversationLedger): void {
  const root = familyRecordOf(run, getRun);
  if (!root || !grantsOf(run).message.length) {
    throw new DelegationPolicyError('denied_scope', 'Request wait scope denied');
  }
  for (const id of requestIds) {
    if (acceptedRequest(ledger.findMessage(root.id, id))?.senderRunId !== run.id) throw new DelegationPolicyError('denied_scope', 'Request wait scope denied');
  }
}

function resolveTargetRelation(
  run: RunRecord,
  ids: readonly string[],
  getRun: GetRun,
  expectedRelation?: TaskWaitRelation,
): TaskWaitRelation {
  if (expectedRelation === 'supervised') {
    assertOwnedWorkerWaitScope(run, ids, getRun);
    return 'supervised';
  }
  if (expectedRelation === 'peer') {
    for (const id of ids) {
      if (messageRelation(run, getRun(id), getRun) !== 'peer') throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
    }
    return 'peer';
  }
  let relation: TaskWaitRelation | undefined;
  const canSupervise = holdsOperation(run, 'wait');
  for (const id of ids) {
    const target = getRun(id);
    const next: TaskWaitRelation | undefined = canSupervise && mayOperate(run, target, 'wait')
      ? 'supervised'
      : messageRelation(run, target, getRun) === 'peer'
        ? 'peer'
        : undefined;
    if (!next) throw new DelegationPolicyError('denied_scope', 'Task scope denied');
    if (relation !== undefined && relation !== next) {
      throw new DelegationPolicyError('denied_scope', 'Cannot mix supervised and peer tasks in one wait');
    }
    relation = next;
  }
  if (!relation) throw new DelegationPolicyError('denied_scope', 'Task scope denied');
  return relation;
}

/**
 * Authorize every target id and resolve the wait's `relation` and sorted `for` conditions.
 * Supervised targets default to `['settled']` and refuse `'message'`; peer targets default to
 * `['message', 'settled']`. Mixing supervised and peer ids fails with `denied_scope`.
 */
export function resolveTaskWaitScope(
  run: RunRecord,
  ids: readonly string[],
  waitFor: readonly TaskWaitFor[] | undefined,
  getRun: GetRun,
  expectedRelation?: TaskWaitRelation,
): ResolvedTaskWaitScope {
  const relation = resolveTargetRelation(run, ids, getRun, expectedRelation);
  const resolvedFor: TaskWaitFor[] = waitFor === undefined
    ? (relation === 'supervised' ? ['settled'] : ['message', 'settled'])
    : [...new Set(waitFor)].sort();
  if (relation === 'supervised' && resolvedFor.includes('message')) {
    throw new DelegationPolicyError('invalid_input', 'Supervised task waits cannot wait for message');
  }
  return { relation, for: resolvedFor };
}

/** The CLI's capacity refusal, shared by task and request waits. */
export function waitCapacityPolicyError(): DelegationPolicyError {
  return new DelegationPolicyError('capacity_limit', `This run already has ${WAIT_LIMIT} open waits; cancel one first`);
}

/** The run's peer `task` wait `waitId`, open or settled, for `hsq message cancel-wait`. */
export function peerTaskWaitOf(run: RunRecord | undefined, waitId: string): TaskWaitEntry {
  const entry = WAIT_KINDS.task.select([...run?.waits ?? [], ...run?.lastWaits ?? []])
    .find((wait) => wait.id === waitId && wait.relation === 'peer');
  if (!entry) throw new DelegationPolicyError('denied_scope', 'Worker scope denied');
  return entry;
}

/** Runs whose open peer `task` wait names `peer`, once it has settled; a deleted peer is its id. */
export function runsAwaitingPeer(peer: RunRecord | string, runs: () => readonly RunRecord[]): string[] {
  if (typeof peer !== 'string' && LIVE.includes(peer.status)) return [];
  const peerId = typeof peer === 'string' ? peer : peer.id;
  const taskRow = WAIT_KINDS.task;
  if (!taskRow) return [];
  const names = (wait: Wait) => taskRow.is(wait) && wait.relation === 'peer' && wait.ids.includes(peerId);
  return runs().filter((run) => openWaits(run).some(names)).map((run) => run.id);
}

/** Runs whose open `task` wait watches `targetId` for `'attention'`, split by relation. */
export function runsAwaitingTaskAttention(targetId: string, runs: () => readonly RunRecord[]): { supervised: RunRecord[]; peerIds: string[] } {
  const taskRow = WAIT_KINDS.task;
  if (!taskRow) return { supervised: [], peerIds: [] };
  const supervised: RunRecord[] = [];
  const peerIds: string[] = [];
  for (const run of runs()) {
    const watching = taskRow.selectOpen(run.waits ?? []).filter((wait) => wait.for.includes('attention') && wait.ids.includes(targetId));
    if (watching.some((wait) => wait.relation === 'supervised')) supervised.push(run);
    if (watching.some((wait) => wait.relation === 'peer')) peerIds.push(run.id);
  }
  return { supervised, peerIds };
}

/** A task or request wait's refusal under `squawk_wait`'s own codes. Anything but a policy refusal is
 *  rethrown, for the tool server to answer `unavailable`. */
export function delegationWaitRefusal(error: unknown, finishing: () => boolean): WaitErrorCode {
  if (error instanceof WaitCapacityError) return 'capacity';
  if (!(error instanceof DelegationPolicyError)) throw error;
  if (error.code === 'denied_scope') return 'denied_scope';
  if (error.code === 'capacity_limit') return 'capacity';
  if (error.code === 'invalid_input') return 'invalid_request';
  if (error instanceof MessagingOffError) return 'messaging_off';
  return finishing() ? 'root_finish_pending' : 'unavailable';
}
