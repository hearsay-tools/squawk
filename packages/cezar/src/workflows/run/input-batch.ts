import { waitPolicyForWait } from './wait-kinds.ts';
import type { AgentInput } from '@open-mercato/cezar-contract';
import type { RunRecord } from '../../runs/store.ts';
import type { ConversationLedger } from '../../runs/ports.ts';
import { agentInputBatch } from '../../core/agent-input-queue.ts';
import { conversationHeader, inputRequestDeadline } from '../../runs/conversation-ledger.ts';
import type { ActiveRun } from '../active-run.ts';
import { wakeBudgetSpent } from './wake-budget.ts';
import { chargesBudget, chargesBudgetMessage, resolvedWaits } from '../waits.ts';

/** The conversation messages the next submission would carry, if nothing but
 * conversation input leads the queue (lifecycle input stays a barrier). */
export function pendingConversationBatch(run: RunRecord | undefined, state: ActiveRun, formatAgentInput: (input: AgentInput) => string, answerId?: string, exclude?: (input: AgentInput) => boolean): { inputs: AgentInput[]; text: string } | undefined {
  // The answer this batch rides on settles every human wait, so only a CI or timer wait holds it
  // (hearsay-tools/cezarion#1234).
  if (!run || run.waits?.some(wait => !waitPolicyForWait(wait).userAnswers) || state.inputState.agentInputFlight) return undefined;
  const openingWakeIds = new Set(state.inputState.openingWake?.inputIds ?? []);
  const batch = agentInputBatch((run.agentInputs ?? []).filter(input => input.id !== state.inputState.openingAgentInputId && !openingWakeIds.has(input.id) && input.id !== answerId && !exclude?.(input)),
    input => formatAgentInput(input));
  return batch?.inputs.every(input => input.conversation) ? batch : undefined;
}

/** A batch with timer results is an automatic wake, and so is an admitted wake turn a peer message
 *  opens (spec 2026-10-27-task-communication-protocol § 8). Past the budget a peer message opens
 *  no turn (`pendingConversationWakes`), so one carried by another wake is free. */
export function reservesAutomaticWake(run: RunRecord | undefined, flight: { admittedWake?: boolean | undefined }, inputIds: readonly string[], automaticWakes: () => number, MAX_AUTO_CONTINUES: number): boolean {
  if (resolvedWaits(run ?? {}).some(wait => chargesBudget(wait) && inputIds.includes(wait.id))) return true;
  return !!flight.admittedWake && !wakeBudgetSpent(run, 'turn', automaticWakes(), MAX_AUTO_CONTINUES) &&
    !!run?.agentInputs?.some(input => inputIds.includes(input.id) && chargesBudgetMessage(input));
}

export function formatAgentInput(input: AgentInput, ledger: ConversationLedger): string {
  const attribution = input.conversation;
  const text = attribution ? `${conversationHeader(input, inputRequestDeadline(input, ledger))}\n${input.text}` : input.text;
  return text + agentInputOutcomeText(input, ledger);
}

/** The settled outcome of the request an input carries or answers, from its ledger (`parentRunId`). */
export function agentInputOutcomeText(input: AgentInput, ledger: ConversationLedger): string {
  const outcome = input.conversation ? ledger.findOutcome(input.parentRunId, input.conversation.requestId ?? input.id) : undefined;
  return outcome ? `\nRequest outcome: ${outcome.status}. This delivery does not reopen the settled request.` : '';
}
