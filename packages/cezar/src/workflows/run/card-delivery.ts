import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import {
  cardPullRequestFromRecord,
  type CardResumeRefusal,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import { cardKind } from '../../core/card-kind-registry.ts';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import { INBOX_LIMIT } from '../../core/uuid-from.ts';
import { pullRequestKey } from '../../runs/pull-requests.ts';
import type { RunRecord, RunStore } from '../../runs/store.ts';
import { supervisorIdOf } from '../../runs/task-rights.ts';
import type { ContinueRunOptions, ContinuationResult } from '../continuation-admission.ts';
import {
  LIVE_STATUSES,
  activeContinueRace,
  cardAutoClearNoticeId,
  cardOutcomeNoticeId,
  formatAutoClearCardNotice,
  formatCardOutcomeText,
  formatWorkerCardNotice,
  hasAcceptedCardContinuation,
  isParentEligibleForCardNotice,
  noSessionContinueRefusal,
  noticeParentRunId,
  permanentUnavailableContinueRefusal,
  supervisorCardNoticeId,
} from './card-helpers.ts';

const AUTO_CLEAR_LIVE_STATUSES: ReadonlySet<RunRecord['status']> = new Set(['running', 'waiting']);

/**
 * Post-submit outcome delivery (lifecycle notices + `Continue` admission) and worker-to-parent
 * card creation notices extracted from `CardController`.
 */

export interface CardDeliveryDeps {
  readonly store: RunStore;
  deliverConversationInput(runId: string): void;
  continueRun(runId: string, opts: ContinueRunOptions, defer: boolean): ContinuationResult;
  clearDeliveryPending(runId: string, cardId: string): void;
}

export function notifySupervisorOfWorkerCard(
  deps: Pick<CardDeliveryDeps, 'store' | 'deliverConversationInput'>,
  worker: RunRecord,
  card: SupervisorCard,
): void {
  const supervisorId = supervisorIdOf(worker);
  if (!supervisorId) return;
  const supervisor = deps.store.getRun(supervisorId);
  if (!isParentEligibleForCardNotice(supervisor)) return;
  if (deps.store.claims.writeRefusal(supervisorId)) return;
  const noticeId = supervisorCardNoticeId(worker.id, card.id);
  if ((supervisor.agentInputs ?? []).some((input) => input.id === noticeId)) return;
  const undelivered = (supervisor.agentInputs ?? []).filter((input) => !input.deliveredAt).length;
  if (undelivered >= INBOX_LIMIT) return;
  const notice: AgentInput = {
    id: noticeId,
    source: 'lifecycle',
    parentRunId: noticeParentRunId(supervisor),
    text: deps.store.redaction.redactText(formatWorkerCardNotice(worker.id, card)),
    createdAt: card.createdAt,
  };
  try {
    const currentInputs = deps.store.getRun(supervisorId)?.agentInputs ?? supervisor.agentInputs ?? [];
    if (currentInputs.some((input) => input.id === noticeId)) return;
    deps.store.commitAgentInputs(supervisorId, [...currentInputs, notice]);
    deps.deliverConversationInput(supervisorId);
  } catch {
    // Best-effort: card stays durable and queryable via task_status / task_result.
  }
}

export function deliverCardOutcome(
  deps: CardDeliveryDeps,
  runId: string,
  cardId: string,
  deferContinue: boolean,
): { resumed: boolean; resumeRefusal?: CardResumeRefusal | undefined } {
  const run = deps.store.getRun(runId);
  const card = run?.cards?.find((entry) => entry.id === cardId);
  if (!run || !card || card.deliveryPending === undefined) {
    return { resumed: false };
  }
  if (run.archived) {
    deps.clearDeliveryPending(runId, cardId);
    return { resumed: false };
  }
  if (card.phase === 'cleared') {
    return deliverAutoClearPendingNotice(deps, run, card);
  }
  if (card.phase !== 'submitted') {
    return { resumed: false };
  }
  const outcome = cardKind(card.kind)?.agentOutcome?.(card);
  if (outcome === null || hasAcceptedCardContinuation(run, card)) {
    deps.clearDeliveryPending(runId, cardId);
    return { resumed: false };
  }
  const message = outcome ? { ...card, ...outcome } : card;
  if (card.deliveryPending === 'continue' || (!LIVE_STATUSES.has(run.status) && card.notify === 'always')) {
    return deliverContinueOutcome(deps, run, message, deferContinue);
  }
  return deliverNoticeOutcome(deps, run, message);
}

function isRunActiveForNotice(run: RunRecord, statuses: ReadonlySet<RunRecord['status']>): boolean {
  return statuses.has(run.status) && !run.stopping && !(run.delegation?.role === 'worker' && run.delegation.destroy);
}

function deliverAutoClearPendingNotice(
  deps: CardDeliveryDeps,
  run: RunRecord,
  card: SupervisorCard,
): { resumed: false; resumeRefusal?: undefined } {
  // Auto-clear notices apply only while the run is live (`running`/`waiting`); never continue settled tasks.
  if (card.resolvedBy !== 'auto-clear' || card.notify !== 'while-open' || !isRunActiveForNotice(run, AUTO_CLEAR_LIVE_STATUSES)) {
    deps.clearDeliveryPending(run.id, card.id);
    return { resumed: false };
  }
  const pr = card.pr ?? cardPullRequestFromRecord(card.effectiveTarget) ?? cardPullRequestFromRecord(card.payload);
  if (pr && pullRequestKey(pr) === run.pendingFinish?.prKey) {
    deps.clearDeliveryPending(run.id, card.id);
    return { resumed: false };
  }
  return enqueueLifecycleCardNotice(
    deps,
    run,
    card,
    cardAutoClearNoticeId(run.id, card.id),
    formatAutoClearCardNotice(card, pr ? pullRequestKey(pr) : undefined, card.outcomeSummary),
  );
}

function enqueueLifecycleCardNotice(
  deps: CardDeliveryDeps,
  run: RunRecord,
  card: SupervisorCard,
  noticeId: string,
  text: string,
): { resumed: false; resumeRefusal?: undefined } {
  if ((run.agentInputs ?? []).some((input) => input.id === noticeId)) {
    deps.clearDeliveryPending(run.id, card.id);
    deps.deliverConversationInput(run.id);
    return { resumed: false };
  }
  const undelivered = (run.agentInputs ?? []).filter((input) => !input.deliveredAt).length;
  if (undelivered >= INBOX_LIMIT) {
    // Retain deliveryPending so run.updated / recovery retries once the inbox drains.
    return { resumed: false };
  }
  const notice: AgentInput = {
    id: noticeId,
    source: 'lifecycle',
    parentRunId: noticeParentRunId(run),
    text: deps.store.redaction.redactText(text),
    createdAt: card.resolvedAt ?? new Date().toISOString(),
  };
  try {
    const currentInputs = deps.store.getRun(run.id)?.agentInputs ?? run.agentInputs ?? [];
    if (!currentInputs.some((input) => input.id === noticeId)) {
      deps.store.commitAgentInputs(run.id, [...currentInputs, notice]);
    }
  } catch (error) {
    if (error instanceof DelegationPolicyError && error.code === 'capacity_limit') return { resumed: false };
    throw error;
  }
  deps.clearDeliveryPending(run.id, card.id);
  deps.deliverConversationInput(run.id);
  return { resumed: false };
}

function deliverNoticeOutcome(
  deps: CardDeliveryDeps,
  run: RunRecord,
  card: SupervisorCard,
): { resumed: false; resumeRefusal?: undefined } {
  if (!isRunActiveForNotice(run, LIVE_STATUSES)) {
    deps.clearDeliveryPending(run.id, card.id);
    return { resumed: false };
  }
  return enqueueLifecycleCardNotice(
    deps,
    run,
    card,
    cardOutcomeNoticeId(run.id, card.id),
    formatCardOutcomeText(card),
  );
}

function deliverContinueOutcome(
  deps: CardDeliveryDeps,
  run: RunRecord,
  card: SupervisorCard,
  deferContinue: boolean,
): { resumed: boolean; resumeRefusal?: CardResumeRefusal | undefined } {
  if (run.status === 'cancelled') {
    deps.clearDeliveryPending(run.id, card.id);
    return { resumed: false, resumeRefusal: 'cancelled' };
  }
  if (LIVE_STATUSES.has(run.status)) {
    return deliverNoticeOutcome(deps, run, card);
  }
  const text = deps.store.redaction.redactText(formatCardOutcomeText(card));
  const outcome = deps.continueRun(run.id, { text }, deferContinue);
  if (outcome.ok) {
    deps.clearDeliveryPending(run.id, card.id);
    return { resumed: true };
  }
  const latest = deps.store.getRun(run.id);
  if (activeContinueRace(outcome.error, latest?.status)) {
    if (latest && LIVE_STATUSES.has(latest.status)) {
      return deliverNoticeOutcome(deps, latest, card);
    }
  }
  if (latest?.status === 'cancelled') {
    deps.clearDeliveryPending(run.id, card.id);
    return { resumed: false, resumeRefusal: 'cancelled' };
  }
  if (noSessionContinueRefusal(outcome.error)) {
    deps.clearDeliveryPending(run.id, card.id);
    return { resumed: false, resumeRefusal: 'no_session' };
  }
  if (permanentUnavailableContinueRefusal(outcome.error, latest)) {
    deps.clearDeliveryPending(run.id, card.id);
  }
  return { resumed: false, resumeRefusal: 'unavailable' };
}
