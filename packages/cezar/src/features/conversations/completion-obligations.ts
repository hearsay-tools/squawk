import type { ConversationMessage } from '@hearsay-tools/squawk/plugin/contract';
import { commandText } from '../../home/command.ts';
import {
  registerCompletionObligation,
  type CompletionObligationDefinition,
} from '../../core/completion-obligation-registry.ts';
import type { RunStore } from '../../runs/store.ts';
import { holdsCompletionGate } from '../../runs/supervised.ts';
import { familyRecordOf } from '../../runs/task-rights.ts';
import { openWaits } from '../../workflows/waits.ts';
import { WAIT_KINDS } from '../../workflows/run/wait-kinds.ts';
import { rootsAwaitingPeer } from './conversations.ts';

export const CONVERSATIONS_OPEN_REQUESTS_OBLIGATION_ID = 'conversations:open-requests';

/**
 * The open requests a run's completion answers for: the ones it sent and the ones sent to it, in
 * its family's ledger, and for the task that holds that ledger the peer requests that await it.
 * Read for every run the completion gate holds (`holdsCompletionGate`); a worker that supervises
 * nobody has no gate and reads none. Only named ledgers are read; incoming peer requests live in
 * their sender's ledger.
 */
export function openCompletionRequests(store: RunStore, runId: string): {
  sent: ConversationMessage[];
  incoming: ConversationMessage[];
} {
  const run = store.getRun(runId);
  const family = familyRecordOf(run, id => store.getRun(id));
  if (!family || !holdsCompletionGate(run, family, store)) return { sent: [], incoming: [] };
  const requests = (family.id === runId ? [runId, ...rootsAwaitingPeer(store, runId, { writableOnly: false })] : [family.id]).flatMap(id => {
    const root = store.getRun(id);
    const conversation = root?.delegation?.role === 'root' ? root.delegation.conversation : undefined;
    // oxlint-disable-next-line cez/wait-kind-literal-outside-engine -- conversation message kind, not WaitKind
    return conversation?.messages.filter(message => message.kind === 'request' && message.state === 'accepted' &&
      !conversation.outcomes.some(outcome => outcome.requestId === message.id) &&
      // Pre-E5 routed questions whose pendingAsk closed (for example via direct operator answer) never block completion.
      !(message.question && store.transcriptFacts && store.transcriptFacts.transcriptFacts(message.senderRunId).pendingAsk?.routedMessageId !== message.id)) ?? [];
  });
  return {
    sent: requests.filter(request => request.senderRunId === runId),
    incoming: requests.filter(request => request.recipientRunId === runId),
  };
}

export function sentRequestInstructions(requests: ConversationMessage[]): string {
  return commandText(`Requests are still open: ${requests.map(request => `${request.id} to ${request.recipientRunId} (deadline ${request.deadline})`).join(', ')}. Wait with \`cez message wait --request <UUID>\`, then end your turn, or cancel a request you no longer need with \`cez message cancel-request <UUID>\`.`);
}

/** As with worker refusals, bound the text while the gate retains every obligation. */
export function incomingRequestInstructions(requests: ConversationMessage[]): string {
  const shown = requests.slice(0, 40);
  const omitted = requests.length - shown.length;
  return `Requests are unanswered: ${shown.map(request => `${request.id} from ${request.senderRunId}`).join(', ')}. ${omitted ? `${omitted} more incoming requests omitted. ` : ''}Reply to each (a short refusal counts), or call squawk_done again to finish without replying. ${commandText('Read history with `cez message conversation <sender>`.')}`;
}

export const conversationsOpenRequestsObligation: CompletionObligationDefinition = {
  id: CONVERSATIONS_OPEN_REQUESTS_OBLIGATION_ID,
  bypassOnHumanFinish: true,
  evaluate(ctx) {
    const requests = openCompletionRequests(ctx.store, ctx.runId);
    if (requests.sent.length > 0) {
      return {
        code: 'requests_outstanding',
        message: sentRequestInstructions(requests.sent),
        requestIds: requests.sent.map(request => request.id),
      };
    }
    if (requests.incoming.length > 0 && !ctx.incomingRefused) {
      return {
        code: 'requests_unanswered',
        message: incomingRequestInstructions(requests.incoming),
        oncePerCycle: true,
      };
    }
    return undefined;
  },
  hasFinishablePending(store, runId) {
    return openCompletionRequests(store, runId).sent.length > 0;
  },
  noWaitNudge({ store, runId }) {
    const sent = openCompletionRequests(store, runId).sent;
    return sent.length > 0 ? sentRequestInstructions(sent) : undefined;
  },
  monitorsLiveObligation(run) {
    return (WAIT_KINDS.request?.select(openWaits(run)) ?? []).length > 0;
  },
};

/** Register the bundled delegation completion obligations. Idempotent for repeated calls. */
export function registerDelegationCompletionObligations(): void {
  registerCompletionObligation(conversationsOpenRequestsObligation);
}
