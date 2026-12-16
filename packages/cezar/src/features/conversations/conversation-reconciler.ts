import type { ConversationState } from '@hearsay-tools/squawk/plugin/contract';
import type {
  FamilyReconcileParticipantDefinition,
  FamilyReconcileParticipantHandle,
  FamilyReconcileProject,
} from '../../core/family-reconcile-registry.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import type { RunManager } from '../../workflows/run.ts';
import type { FamilyReconcileContext, FamilyReconcileParticipant } from '../../workflows/run/family-reconciler.ts';
import {
  projectConversationEvents,
  reconcileConversationState,
  rootsAwaitingPeer,
} from './conversations.ts';
import { reservedReplies } from './questions.ts';
import { closeLegacyRoutedQuestionOutcome } from './legacy-routed-question.ts';

const RETRY_DELAY_MS = 1_000;

export interface ConversationReconcilerProject {
  readonly store: RunStore;
  readonly manager: Pick<RunManager, 'reconcileWorkerWaits' | 'setFamilyReconcileParticipant'>;
}

/** Earliest open request deadline (epoch ms) in `state`, or `undefined` when none is open. */
function earliestOpenRequestDeadline(state: ConversationState | undefined): number | undefined {
  if (!state) return undefined;
  let earliest: number | undefined;
  for (const message of state.messages) {
    // oxlint-disable-next-line cez/wait-kind-literal-outside-engine -- conversation message kind, not WaitKind
    if (message.kind !== 'request' || !message.deadline) continue;
    if (state.outcomes.some(outcome => outcome.requestId === message.id)) continue;
    const at = Date.parse(message.deadline);
    if (Number.isFinite(at) && (earliest === undefined || at < earliest)) earliest = at;
  }
  return earliest;
}

/**
 * Create a per-project conversation reconcile participant handle (`FamilyReconcileParticipant`).
 * Commits conversation outcomes and projects events during each family reconcile pass before core
 * request-wait evaluation, discovers peer roots awaiting a settled/deleted run, and owns one
 * `request-deadline` timer per root (disposed on `dispose` and on `store.closed`).
 */
export function createConversationReconciler(project: FamilyReconcileProject): FamilyReconcileParticipantHandle {
  const timers = new Map<string, NodeJS.Timeout>();
  let disposed = false;
  let checkpointFailures = 0;

  const clearTimer = (rootId: string): void => {
    const handle = timers.get(rootId);
    if (!handle) return;
    timers.delete(rootId);
    clearTimeout(handle);
  };

  const clearAllTimers = (): void => {
    for (const handle of timers.values()) clearTimeout(handle);
    timers.clear();
  };

  const armDeadline = (rootId: string, delayMs: number): void => {
    if (disposed) return;
    clearTimer(rootId);
    const handle = setTimeout(() => {
      if (timers.get(rootId) !== handle) return;
      timers.delete(rootId);
      if (disposed) return;
      // This root's own family by name: it may have no live member left by its deadline
      // (hearsay-tools/cezarion#779), which the pass over live families would skip.
      const before = checkpointFailures;
      try {
        project.reconcileWorkerWaits(rootId);
        if (checkpointFailures === before) project.reconcileWorkerWaits();
      } catch {
        if (!disposed) armDeadline(rootId, RETRY_DELAY_MS);
      }
    }, delayMs);
    handle.unref?.();
    timers.set(rootId, handle);
  };

  const reconcileRoot = (root: RunRecord, ctx: FamilyReconcileContext): void => {
    if (root.delegation?.role !== 'root' || !root.delegation.conversation) return;
    const next = reconcileConversationState(
      root,
      id => project.store.getRun(id),
      ctx.now,
      ctx.isSettled,
      id => project.store.isUnreadable(id),
    );
    if (next && next !== root.delegation.conversation) {
      try {
        project.store.commitConversation(root.id, next);
      } catch {
        // A failed disk checkpoint retains the obligation; retry on a bounded 1 s delay
        // without projecting uncommitted outcomes or resolving request waits in this pass.
        checkpointFailures += 1;
        if (!disposed) armDeadline(root.id, RETRY_DELAY_MS);
        return;
      }
    }
    const latest = project.store.getRun(root.id);
    if (latest) projectConversationEvents(project.store, latest);
    clearTimer(root.id);
    const earliest = earliestOpenRequestDeadline(next);
    if (earliest !== undefined && !disposed) {
      armDeadline(root.id, Math.max(0, earliest - Date.now()));
    }
  };

  const participant: FamilyReconcileParticipant = {
    canReuseRecovery(family) {
      const delegation = family[0]?.delegation;
      if (delegation?.role !== 'root' || delegation.historyDeletion) return false;
      const state = delegation.conversation;
      if (!state || reservedReplies(state) || earliestOpenRequestDeadline(state) !== undefined) return false;
      // Peer participants and amendments to archived requests have dependencies outside this pass.
      const members = new Set(family.map(run => run.id));
      const messages = new Set(state.messages.map(message => message.id));
      return state.messages.every(m => members.has(m.senderRunId) && members.has(m.recipientRunId)) &&
        state.outcomes.every(outcome => messages.has(outcome.requestId));
    },
    beforeFamilyPass(family, ctx) {
      for (const root of family) reconcileRoot(root, ctx);
    },
    familiesAwaiting(runId) {
      return rootsAwaitingPeer(project.store, runId);
    },
  };

  const unsubscribeLifecycle = project.store.lifecycle.subscribe({
    // Close any legacy pre-E5 `worker-question-routed` RequestOutcome when the asking task's
    // pending ask is answered by anything but its legacy reply, or closed unanswered. A legacy
    // reply has already written its `replied` outcome, which the close keeps.
    'run.event': ({ runId, event }) => {
      let closedRootId: string | undefined;
      if (event.type === 'human-input-delivered' && typeof event.askSeq === 'number') {
        closedRootId = closeLegacyRoutedQuestionOutcome(project.store, runId, event.askSeq, 'completed-without-reply');
      } else if (event.type === 'human-ask-closed' && typeof event.askSeq === 'number') {
        closedRootId = closeLegacyRoutedQuestionOutcome(project.store, runId, event.askSeq, event.reason === 'parent-stopped' ? 'parent-stopped' : 'completed-without-reply');
      }
      if (closedRootId && !disposed) {
        try { project.reconcileWorkerWaits(closedRootId); }
        catch { if (!disposed) armDeadline(closedRootId, RETRY_DELAY_MS); }
      }
    },
    'run.deleted': ({ runId }) => {
      clearTimer(runId);
    },
    'store.closed': () => {
      disposed = true;
      clearAllTimers();
    },
  });

  return {
    participant,
    dispose() {
      disposed = true;
      clearAllTimers();
      unsubscribeLifecycle();
    },
  };
}

/** Attach per-project conversation reconciliation directly to `project.manager` (for focused tests). */
export function attachConversationReconciler(project: ConversationReconcilerProject): () => void {
  const handle = createConversationReconciler({
    store: project.store,
    reconcileWorkerWaits: familyRootId => project.manager.reconcileWorkerWaits(familyRootId),
  });
  const unregisterParticipant = project.manager.setFamilyReconcileParticipant(handle.participant);
  return () => {
    handle.dispose?.();
    unregisterParticipant();
  };
}

/** Family-reconcile participant registered by `features/conversations/index.ts`. */
export const conversationsReconcileParticipant: FamilyReconcileParticipantDefinition = {
  id: 'conversations:reconciler',
  create: createConversationReconciler,
};
