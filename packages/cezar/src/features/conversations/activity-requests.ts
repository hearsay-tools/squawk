import { savedRunTitle } from '@hearsay-tools/squawk/plugin/contract/github-task-title';
import type { ActivityRequest, ConversationMessage } from '@hearsay-tools/squawk/plugin/contract';
import { ACTIVITY_CLOSED_WINDOW_MS, ACTIVITY_TEXT_MAX } from '@hearsay-tools/squawk/plugin/contract/activity';
import { SQUAWK_CODE_PATTERN } from '@hearsay-tools/squawk/plugin/contract/run-limits';
import type {
  ActivityRequestOptions,
  ActivityRequestRead,
  ActivityRequestReaderDefinition,
  ActivityRequestStore,
} from '../../core/activity-requests-registry.ts';
import { clampText } from '../../core/clamp-text.ts';
import type { RunRecord } from '../../runs/store.ts';
import { conversationOf, historyDeleting, reconcileConversationState } from './conversations.ts';

/** The root whose ledger a run's family requests sit in. */
const familyRoot = (run: RunRecord): string => run.delegation?.role === 'worker' ? run.delegation.parentRunId : run.id;
const displayTitle = (run: RunRecord | undefined): string | undefined => run && savedRunTitle(run);

const validCode = (run: RunRecord | undefined): string | undefined =>
  run?.squawkCode && SQUAWK_CODE_PATTERN.test(run.squawkCode) ? run.squawkCode : undefined;

function openRequest(store: ActivityRequestStore, message: ConversationMessage): ActivityRequest {
  const sender = store.getRun(message.senderRunId);
  const recipient = store.getRun(message.recipientRunId);
  const senderTitle = displayTitle(sender);
  const recipientTitle = displayTitle(recipient);
  const senderSquawkCode = validCode(sender);
  const recipientSquawkCode = validCode(recipient);
  return {
    requestId: message.id,
    relationship: message.relationship ?? 'family',
    senderRunId: message.senderRunId,
    recipientRunId: message.recipientRunId,
    text: clampText(message.text, ACTIVITY_TEXT_MAX),
    ...(senderTitle === undefined ? {} : { senderTitle }),
    ...(recipientTitle === undefined ? {} : { recipientTitle }),
    ...(senderSquawkCode === undefined ? {} : { senderSquawkCode }),
    ...(recipientSquawkCode === undefined ? {} : { recipientSquawkCode }),
    createdAt: message.createdAt,
    ...(message.deadline === undefined ? {} : { deadline: message.deadline }),
  };
}

function readLedger(
  store: ActivityRequestStore,
  rootId: string,
  clock: { nowIso: string; now: number; isSettled: (run: RunRecord) => boolean },
  read: ActivityRequestRead,
): void {
  const root = store.getRun(rootId);
  // A ledger whose history is being deleted is skipped, as `projectConversationEvents` skips it.
  if (!root || historyDeleting(root)) return;
  const stored = conversationOf(root);
  if (!stored) return;
  const state = reconcileConversationState(root, id => store.getRun(id), clock.nowIso, clock.isSettled, id => store.isUnreadable(id)) ?? stored;
  const settled = new Set(state.outcomes.map(outcome => outcome.requestId));
  const requests = new Map<string, ConversationMessage>();
  for (const message of state.messages) {
    // oxlint-disable-next-line cez/wait-kind-literal-outside-engine -- conversation message kind, not WaitKind
    if (message.kind !== 'request') continue;
    requests.set(message.id, message);
    if (message.state !== 'accepted' || settled.has(message.id)) continue;
    read.openLedgers.add(root.id);
    read.requests.push(openRequest(store, message));
  }
  // Only stored outcomes: the ones reconcile adds carry the read's time, not the closure's. A late
  // reply amends a timeout; that request closed already.
  for (const outcome of stored.outcomes) {
    const request = requests.get(outcome.requestId);
    if (!request || outcome.status === 'replied-late' || Date.parse(outcome.observedAt) < clock.now - ACTIVITY_CLOSED_WINDOW_MS) continue;
    read.closed.push({
      requestId: outcome.requestId,
      senderRunId: request.senderRunId,
      recipientRunId: request.recipientRunId,
      status: outcome.status,
      observedAt: outcome.observedAt,
    });
  }
}

/**
 * Open and recently closed conversation requests (spec 2026-11-05-live-activity-view, Read model).
 * Registered on `SquawkPluginApi` by `features/conversations/index.ts`.
 */
export function readConversationActivityRequests(store: ActivityRequestStore, options: ActivityRequestOptions): ActivityRequestRead {
  const foreign = new Set(store.claims.listForeignClaimedRunIds());
  const roots = new Set<string>(store.queries.listRuns().map(familyRoot));
  for (const id of foreign) {
    const run = store.getRun(id);
    if (run) roots.add(familyRoot(run));
  }
  for (const id of options.roots ?? []) roots.add(id);
  for (const id of options.carryOver ?? []) roots.add(id);
  const isSettled = (run: RunRecord) => run.delegation?.role === 'worker'
    ? store.taskExecutions.readTaskExecution(run.id)?.phase === 'complete'
    : !foreign.has(run.id) && !options.isActive(run.id);
  const nowIso = new Date(options.now).toISOString();
  const read: ActivityRequestRead = { requests: [], closed: [], openLedgers: new Set() };
  for (const id of roots) readLedger(store, id, { nowIso, now: options.now, isSettled }, read);
  return read;
}

export const conversationsActivityRequestReader: ActivityRequestReaderDefinition = {
  id: 'conversations:activity-requests',
  read: readConversationActivityRequests,
};
