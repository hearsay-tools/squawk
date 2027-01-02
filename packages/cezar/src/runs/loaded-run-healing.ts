import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import { cardKind, cardKindsSealed } from '../core/card-kind-registry.ts';
import { cardOutcomeNoticeId, formatCardOutcomeText, readPrunedOutcome } from './pr-card-clear.ts';
import { applyReference, lostPrReference, resolvePrCandidate } from './run-references.ts';
import type { RepoHandle, RunRecord } from './store.ts';

/** Heal reference metadata through the store's existing declaration and resolution rules. */
export function restoreLostReferencedPullRequest(run: RunRecord, scope: RepoHandle | null | undefined): void {
  // Heal a record written before `referencedPrDeclaration` existed: a task that re-declared
  // `CEZ:PR` with the PR it had just CREATED cleared the PR it was ABOUT, because no candidate
  // could match the created number. The evidence is all still on the record — only the
  // conclusion drawn from it was wrong — so re-resolve without that declaration instead of
  // asking for a migration. Deliberately one-directional: it only runs on a record that HAS no
  // referenced PR, so it can never take one away from a record written by an older Squawk whose
  // candidate list no longer explains it. `prNumber` is not recoverable this way (the
  // declaration overwrote it) and is left alone — the restored URL is what paints the chip.
  if (lostPrReference(run)) applyReference(run, 'pr', resolvePrCandidate(run), scope);
}

function pendingLifecycle(input: AgentInput): boolean {
  // Recovery requeues delivered inputs whose harness never confirmed reading them.
  return input.source === 'lifecycle' && (!input.deliveredAt || (!!input.awaitingRead && !input.consumedAt));
}

/** The lifecycle input can outlive deliveryPending. Project it before any wake can read the old text. */
export function restoreQueuedCardOutcomes(run: RunRecord): void {
  if (!run.agentInputs?.some(pendingLifecycle) || !cardKindsSealed()) return;
  const submitted = new Map((run.cards ?? []).filter(card => card.phase === 'submitted').map(card => [cardOutcomeNoticeId(run.id, card.id), card]));
  run.agentInputs = run.agentInputs.flatMap(input => {
    if (!pendingLifecycle(input)) return [input];
    const card = submitted.get(input.id) ?? readPrunedOutcome(run.id, input.id, input.text);
    if (!card) return [input];
    const outcome = cardKind(card.kind)?.agentOutcome?.(card);
    if (outcome === undefined) return [input];
    return outcome ? [{ ...input, text: formatCardOutcomeText({ ...card, ...outcome }) }] : [];
  });
}
