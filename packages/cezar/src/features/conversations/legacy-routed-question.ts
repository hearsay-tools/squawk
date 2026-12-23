import type { RequestOutcome } from '@hearsay-tools/squawk/plugin/contract';
import { uuidFrom } from '../../core/uuid-from.ts';
import type { RunStore } from '../../runs/store.ts';
import { conversationOf, historyDeleting, isFamilyRecord } from '../../runs/task-rights.ts';
import { projectConversationEvents } from './conversations.ts';

/**
 * Close any legacy pre-E5 `worker-question-routed` RequestOutcome when the asking task's pending
 * ask is answered directly by an operator or closed unanswered (hearsay-tools/squawk#4779).
 */
export function closeLegacyRoutedQuestionOutcome(
  store: RunStore,
  runId: string,
  askSeq: number,
  reason: 'parent-stopped' | 'completed-without-reply',
): string | undefined {
  const run = store.getRun(runId);
  if (run?.delegation?.role !== 'worker') return undefined;
  const rootId = run.delegation.parentRunId;
  const root = store.getRun(rootId);
  if (!isFamilyRecord(root) || historyDeleting(root)) return undefined;
  const state = conversationOf(root);
  if (!state) return undefined;
  const requestId = uuidFrom(`worker-question:${runId}:${askSeq}`);
  if (!state.messages.some(message => message.id === requestId && !!message.question)) return undefined;
  if (state.outcomes.some(outcome => outcome.requestId === requestId)) return undefined;
  const status: RequestOutcome['status'] = reason === 'parent-stopped'
    ? (root.status === 'failed' ? 'failed' : root.status === 'cancelled' || root.stopping ? 'cancelled' : 'completed-without-reply')
    : 'completed-without-reply';
  try {
    store.commitConversation(rootId, {
      ...state,
      outcomes: [...state.outcomes, { requestId, status, observedAt: new Date().toISOString() }],
    });
    const updated = store.getRun(rootId);
    if (updated) projectConversationEvents(store, updated);
    return rootId;
  } catch (error) {
    console.warn(`[hsq] legacy routed question outcome not closed: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  }
}
