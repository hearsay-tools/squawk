/**
 * Supervisor Cards controller (spec 2026-12-06-supervisor-cards §§1, 3, 6, 7).
 * Owns agent `squawk_action` (`set`/`clear`), HTTP `submit`/`dismiss`, family-claim fencing,
 * worker-to-parent deterministic lifecycle notices, and post-submit `notify`/`Continue` delivery.
 */
import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import {
  CARD_LIMITS,
  CARD_OPEN_LIMIT,
  isOpenCard,
  trimClosedCards,
  type CardDeliveryPending,
  type CardErrorCode,
  type CardNotify,
  type SquawkActionAnswer,
  type SquawkActionRequest,
  type SubmitCardResponse,
  type DismissCardResponse,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import type { AgentInput, RunRecord, RunStatus } from '@open-mercato/cezar-contract';
import { enqueueAgentInput } from '../../core/agent-input-queue.ts';
import { cardKindDefinition, isCardPolicyAllowed } from '../../core/card-kind-registry.ts';
import { isTaskActor, type TaskActor } from '../../core/task-actor-policy.ts';
import { uuidFrom } from '../../core/uuid-from.ts';
import { RunWriteRefusedError } from '../../runs/run-claims-topic.ts';
import { isLiveStatus } from '../../runs/run-row.ts';
import type { RunStore } from '../../runs/store.ts';
import { supervisorIdOf } from '../../runs/task-rights.ts';
import type { ActiveRun } from '../active-run.ts';
import type { ContinuationResult, ContinueRunOptions } from '../continuation-admission.ts';
import { executionBlockedByRootFinish, familyOf, historyDeletionPending } from './run-guards.ts';
import type { RunMemory } from './run-memory.ts';
import { toolSessionRefusal } from './squawk-tools.ts';

export interface CardActionError {
  readonly ok: false;
  readonly status: 400 | 403 | 404 | 409;
  readonly code: CardErrorCode;
  readonly error: string;
}

export type SubmitCardOutcome = ({ readonly ok: true } & SubmitCardResponse) | CardActionError;
export type DismissCardOutcome = ({ readonly ok: true } & DismissCardResponse) | CardActionError;

export interface SupervisorCardsHost {
  readonly store: RunStore;
  readonly active: ReadonlyMap<string, ActiveRun>;
  readonly memory: RunMemory;
  disposed(): boolean;
  deliverConversationInput(runId: string): void;
  continueRun(runId: string, opts?: ContinueRunOptions, deferForCapacity?: boolean): ContinuationResult;
}

function formatIssues(error: z.ZodError): string {
  return error.issues.map(issue => (issue.path.length ? `${issue.path.join('.')}: ${issue.message}` : issue.message)).join('; ');
}

function desiredDelivery(notify: CardNotify, status: RunStatus): CardDeliveryPending | undefined {
  if (notify === 'never') return undefined;
  if (isLiveStatus(status)) return 'notify';
  if (notify === 'always' && (status === 'done' || status === 'review' || status === 'failed')) return 'continue';
  return undefined;
}

function isActiveContinueRace(error: string | undefined): boolean {
  if (!error) return false;
  return error === 'run is still active' || /^cannot continue a (?:queued|running|waiting) run/.test(error);
}

export function formatCardOutcomeText(card: Pick<SupervisorCard, 'id' | 'kind' | 'title' | 'outcomeSummary' | 'outcomeData'>): string {
  const summary = card.outcomeSummary?.trim() || `Submitted ${card.title}`;
  const data = card.outcomeData && Object.keys(card.outcomeData).length > 0
    ? `\nData: ${JSON.stringify(card.outcomeData)}`
    : '';
  return `Supervisor card "${card.title}" (${card.kind}, id ${card.id}) was submitted.\nOutcome: ${summary}${data}`;
}

export function workerCardNoticeId(workerRunId: string, cardId: string): string {
  return uuidFrom(`supervisor-card:${workerRunId}:${cardId}`);
}

export function cardOutcomeNoticeId(runId: string, cardId: string): string {
  return uuidFrom(`card-outcome:${runId}:${cardId}`);
}

function canReceiveLifecycleNotice(store: RunStore, target: RunRecord | undefined): target is RunRecord {
  if (!target || target.delegation?.role === 'invalid') return false;
  if (!isLiveStatus(target.status) || target.stopping) return false;
  if (target.delegation?.role === 'worker' && target.delegation.destroy) return false;
  if (executionBlockedByRootFinish(store, target) || historyDeletionPending(store, target.id)) return false;
  return !store.claims.writeRefusal(target.id);
}

function cardTargetStateRefusal(store: RunStore, run: RunRecord): CardActionError | undefined {
  const destroy = run.delegation?.role === 'worker' ? run.delegation.destroy : undefined;
  if (run.stopping || destroy || historyDeletionPending(store, run.id)) {
    return { ok: false, status: 409, code: 'incompatible_state', error: 'Task cannot accept card actions right now' };
  }
  return undefined;
}

function enqueueLifecycleNotice(host: SupervisorCardsHost, targetId: string, id: string, text: string): boolean {
  const target = host.store.getRun(targetId);
  if (!canReceiveLifecycleNotice(host.store, target)) return false;
  const notice: AgentInput = {
    id,
    source: 'lifecycle',
    parentRunId: target.id,
    text: text.slice(0, 100_000),
    createdAt: new Date().toISOString(),
  };
  try {
    const next = enqueueAgentInput(target, notice);
    host.store.commitAgentInputs(target.id, next);
    host.deliverConversationInput(target.id);
    return true;
  } catch {
    return false;
  }
}

function notifySupervisorOfWorkerCard(host: SupervisorCardsHost, worker: RunRecord, card: SupervisorCard): void {
  const supervisorId = supervisorIdOf(worker);
  if (!supervisorId) return;
  const text = `Your supervised task ${worker.id} (${worker.titleSummary ?? worker.title}) created a ${card.blocking ? 'blocking ' : ''}${card.kind} card "${card.title}" (cardId: ${card.id}).`;
  enqueueLifecycleNotice(host, supervisorId, workerCardNoticeId(worker.id, card.id), text);
}

function claimRunFamily(store: RunStore, run: RunRecord): boolean {
  const familyId = familyOf(run);
  return store.claims.claimFamilies([familyId]).has(familyId) && !store.claims.writeRefusal(run.id);
}

function openCountOf(cards: readonly SupervisorCard[]): number {
  return cards.filter(isOpenCard).length;
}

export class SupervisorCardsController {
  constructor(private readonly host: SupervisorCardsHost) {}

  private isCardInFlight(runId: string, cardId: string): boolean {
    return this.host.memory.read(runId, 'submittingCards')?.has(cardId) === true;
  }

  private markCardInFlight(runId: string, cardId: string): void {
    const next = new Set(this.host.memory.read(runId, 'submittingCards'));
    next.add(cardId);
    this.host.memory.write(runId, 'submittingCards', next);
  }

  private unmarkCardInFlight(runId: string, cardId: string): boolean {
    const existing = this.host.memory.read(runId, 'submittingCards');
    if (!existing) return true;
    const next = new Set(existing);
    next.delete(cardId);
    this.host.memory.write(runId, 'submittingCards', next.size > 0 ? next : undefined);
    return next.size === 0;
  }

  handleAction(runId: string, generation: string, request: SquawkActionRequest, signal?: AbortSignal): SquawkActionAnswer {
    const run = this.host.store.getRun(runId);
    const active = this.host.active.get(runId);
    const refusal = toolSessionRefusal(run, active, active, generation, signal, this.host.disposed());
    if (refusal || !run) {
      const code: CardErrorCode = refusal === 'manager_disposed' || refusal === 'capability_revoked' ? 'unavailable' : 'incompatible_state';
      return { ok: false, code, message: `Cannot update cards right now (${refusal ?? 'run_missing'}).` };
    }
    if (historyDeletionPending(this.host.store, runId)) {
      return { ok: false, code: 'incompatible_state', message: 'History deletion is pending for this task.' };
    }
    if (!claimRunFamily(this.host.store, run)) {
      return { ok: false, code: 'incompatible_state', message: 'Task family is owned by another Squawk process.' };
    }
    try {
      return request.action === 'set' ? this.setCard(run, request) : this.clearCard(run, request);
    } catch (error) {
      if (error instanceof RunWriteRefusedError) {
        return { ok: false, code: 'incompatible_state', message: error.message };
      }
      throw error;
    }
  }

  private setCard(run: RunRecord, request: SquawkActionRequest): SquawkActionAnswer {
    if (!request.kind || !request.title) {
      return { ok: false, code: 'invalid_input', message: 'action "set" requires both kind and title.' };
    }
    const def = cardKindDefinition(request.kind);
    if (!def) return { ok: false, code: 'unknown_kind', message: `Unknown card kind "${request.kind}".` };
    const parsedPayload = def.inputSchema.safeParse(request.payload ?? {});
    if (!parsedPayload.success) {
      return { ok: false, code: 'invalid_input', message: formatIssues(parsedPayload.error) };
    }
    const blocking = request.blocking ?? def.defaultBlocking;
    const notify = request.notify ?? def.defaultNotify;
    if (!isCardPolicyAllowed(def, blocking, notify)) {
      return {
        ok: false,
        code: 'invalid_card_policy',
        message: `Card policy blocking=${String(blocking)} with notify="${notify}" is not allowed for kind "${def.kind}".`,
      };
    }
    const cards = run.cards ?? [];
    const existing = request.key !== undefined ? cards.find(card => isOpenCard(card) && card.key === request.key) : undefined;
    if (existing?.phase === 'submitting') {
      return { ok: false, code: 'card_already_submitting', message: 'This card is currently submitting and cannot be modified.' };
    }
    const now = new Date().toISOString();
    if (existing) {
      const updated: SupervisorCard = {
        ...existing,
        kind: def.kind,
        authority: def.authority,
        blocking,
        notify,
        title: request.title,
        ...(request.context !== undefined ? { context: request.context } : { context: undefined }),
        payload: parsedPayload.data as Record<string, unknown>,
        updatedAt: now,
      };
      const next = trimClosedCards(cards.map(card => card.id === existing.id ? updated : card));
      this.host.store.cards.commit(run.id, next);
      this.host.store.eventLog.appendEvent(run.id, { type: 'card.updated', cardId: updated.id, kind: updated.kind, title: updated.title });
      return { ok: true, action: 'set', card: updated, open_cards: openCountOf(next) };
    }
    if (openCountOf(cards) >= CARD_OPEN_LIMIT) {
      return { ok: false, code: 'cards_full', message: `At most ${CARD_OPEN_LIMIT} open cards are allowed per task.` };
    }
    const created: SupervisorCard = {
      id: randomUUID(),
      ...(request.key !== undefined ? { key: request.key } : {}),
      kind: def.kind,
      authority: def.authority,
      blocking,
      notify,
      phase: 'open',
      title: request.title,
      ...(request.context !== undefined ? { context: request.context } : {}),
      payload: parsedPayload.data as Record<string, unknown>,
      createdAt: now,
      updatedAt: now,
      createdByRunId: run.id,
    };
    const next = trimClosedCards([...cards, created]);
    this.host.store.cards.commit(run.id, next);
    this.host.store.eventLog.appendEvent(run.id, { type: 'card.created', cardId: created.id, kind: created.kind, title: created.title });
    notifySupervisorOfWorkerCard(this.host, run, created);
    return { ok: true, action: 'set', card: created, open_cards: openCountOf(next) };
  }

  private clearCard(run: RunRecord, request: SquawkActionRequest): SquawkActionAnswer {
    if (!request.cardId && !request.key) {
      return { ok: false, code: 'invalid_input', message: 'action "clear" requires cardId or key.' };
    }
    const cards = run.cards ?? [];
    const target = cards.find(card => isOpenCard(card) && (request.cardId ? card.id === request.cardId : card.key === request.key));
    if (!target) return { ok: false, code: 'card_not_found', message: 'No matching open card was found.' };
    if (target.phase === 'submitting') {
      return { ok: false, code: 'card_already_submitting', message: 'This card is currently submitting and cannot be cleared.' };
    }
    const now = new Date().toISOString();
    const cleared: SupervisorCard = {
      ...target,
      phase: 'cleared',
      resolvedBy: 'agent',
      resolvedAt: now,
      updatedAt: now,
    };
    const next = trimClosedCards(cards.map(card => card.id === target.id ? cleared : card));
    this.host.store.cards.commit(run.id, next);
    this.host.store.eventLog.appendEvent(run.id, { type: 'card.cleared', cardId: cleared.id, kind: cleared.kind, resolvedBy: 'agent' });
    return { ok: true, action: 'clear', card: cleared, open_cards: openCountOf(next) };
  }

  async submitCard(
    runId: string,
    cardId: string,
    values: Record<string, unknown> | undefined,
    actor: TaskActor,
    signal?: AbortSignal,
  ): Promise<SubmitCardOutcome> {
    const precheck = this.prepareSubmit(runId, cardId, values, actor);
    if (!precheck.ok) return precheck;
    const { def, input, parsedValues } = precheck;
    if (this.isCardInFlight(runId, cardId)) {
      return { ok: false, status: 409, code: 'card_already_submitting', error: 'Card is already submitting' };
    }
    if (!this.host.store.runPins.pin(runId, 'card-submit')) {
      return { ok: false, status: 409, code: 'incompatible_state', error: 'Run is currently unavailable' };
    }
    this.markCardInFlight(runId, cardId);
    const submitToken = randomUUID();
    try {
      const claimed = this.claimCardSubmitting(runId, cardId, submitToken, parsedValues);
      if (!claimed.ok) return claimed;
      let result: Awaited<ReturnType<typeof def.execute>>;
      try {
        result = await def.execute({
          run: claimed.run,
          card: claimed.card,
          input,
          values: parsedValues,
          actor,
          submitToken,
          signal,
        });
      } catch (error) {
        this.revertSubmittingCard(runId, cardId, submitToken);
        const message = error instanceof Error ? error.message : String(error);
        return { ok: false, status: 409, code: 'incompatible_state', error: message };
      }
      return this.finalizeSubmittedCard(runId, cardId, submitToken, actor, result);
    } catch (error) {
      if (error instanceof RunWriteRefusedError) {
        return { ok: false, status: 409, code: 'incompatible_state', error: error.message };
      }
      throw error;
    } finally {
      if (this.unmarkCardInFlight(runId, cardId)) {
        this.host.store.runPins.unpin(runId, 'card-submit');
      }
    }
  }

  private loadClaimedCard(
    runId: string,
    cardId: string,
    actor?: TaskActor,
    checkState = true,
  ): { ok: true; run: RunRecord; cards: readonly SupervisorCard[]; card: SupervisorCard } | CardActionError {
    const run = this.host.store.getRun(runId);
    if (!run) return { ok: false, status: 404, code: 'card_not_found', error: 'not found' };
    if (checkState) {
      const stateRefusal = cardTargetStateRefusal(this.host.store, run);
      if (stateRefusal) return stateRefusal;
    }
    if (!claimRunFamily(this.host.store, run)) {
      return { ok: false, status: 409, code: 'incompatible_state', error: 'Task family is owned by another Squawk process' };
    }
    const cards = run.cards ?? [];
    const card = cards.find(entry => entry.id === cardId);
    if (!card) return { ok: false, status: 404, code: 'card_not_found', error: 'card not found' };
    if (actor && card.authority === 'operator' && isTaskActor(actor)) {
      return { ok: false, status: 403, code: 'denied_scope', error: 'Worker scope denied' };
    }
    return { ok: true, run, cards, card };
  }

  private prepareSubmit(
    runId: string,
    cardId: string,
    values: Record<string, unknown> | undefined,
    actor: TaskActor,
  ): { ok: true; def: NonNullable<ReturnType<typeof cardKindDefinition>>; input: unknown; parsedValues: Record<string, unknown> } | CardActionError {
    const loaded = this.loadClaimedCard(runId, cardId, actor);
    if (!loaded.ok) return loaded;
    const { card } = loaded;
    if (card.phase === 'submitting') return { ok: false, status: 409, code: 'card_already_submitting', error: 'Card is already submitting' };
    if (card.phase !== 'open') return { ok: false, status: 409, code: 'card_already_submitted', error: 'Card is already closed' };
    const def = cardKindDefinition(card.kind);
    if (!def) return { ok: false, status: 409, code: 'unknown_kind', error: `Unknown card kind "${card.kind}"` };
    const parsedInput = def.inputSchema.safeParse(card.payload);
    if (!parsedInput.success) return { ok: false, status: 409, code: 'invalid_input', error: formatIssues(parsedInput.error) };
    const parsedValues = def.submitSchema.safeParse(values ?? {});
    if (!parsedValues.success) return { ok: false, status: 400, code: 'invalid_input', error: formatIssues(parsedValues.error) };
    return { ok: true, def, input: parsedInput.data, parsedValues: parsedValues.data as Record<string, unknown> };
  }

  private claimCardSubmitting(
    runId: string,
    cardId: string,
    submitToken: string,
    submittedValues: Record<string, unknown>,
  ): { ok: true; run: RunRecord; card: SupervisorCard } | CardActionError {
    const loaded = this.loadClaimedCard(runId, cardId);
    if (!loaded.ok) return loaded;
    const { run, cards, card: target } = loaded;
    if (target.phase === 'submitting') return { ok: false, status: 409, code: 'card_already_submitting', error: 'Card is already submitting' };
    if (target.phase !== 'open') return { ok: false, status: 409, code: 'card_already_submitted', error: 'Card is already closed' };
    const now = new Date().toISOString();
    const submitting: SupervisorCard = {
      ...target,
      phase: 'submitting',
      submitToken,
      submitStartedAt: now,
      submittedValues,
      updatedAt: now,
    };
    this.host.store.cards.commit(runId, cards.map(entry => entry.id === cardId ? submitting : entry));
    return { ok: true, run: this.host.store.getRun(runId) ?? run, card: submitting };
  }

  private revertSubmittingCard(runId: string, cardId: string, submitToken: string): void {
    const run = this.host.store.getRun(runId);
    if (!run?.cards || !claimRunFamily(this.host.store, run)) return;
    const target = run.cards.find(entry => entry.id === cardId);
    if (!target || target.phase !== 'submitting' || target.submitToken !== submitToken) return;
    const { submitToken: _t, submitStartedAt: _s, submittedValues: _v, ...rest } = target;
    const reverted: SupervisorCard = { ...rest, phase: 'open', updatedAt: new Date().toISOString() };
    try {
      this.host.store.cards.commit(runId, run.cards.map(entry => entry.id === cardId ? reverted : entry));
    } catch {
      // Best-effort revert when claim was lost during async execution.
    }
  }

  private finalizeSubmittedCard(
    runId: string,
    cardId: string,
    submitToken: string,
    actor: TaskActor,
    execResult: { readonly outcomeSummary: string; readonly outcomeData?: Record<string, unknown> | undefined },
  ): SubmitCardOutcome {
    const loaded = this.loadClaimedCard(runId, cardId, undefined, false);
    if (!loaded.ok) return loaded;
    const { run, cards, card: target } = loaded;
    if (target.phase !== 'submitting' || target.submitToken !== submitToken) {
      return { ok: false, status: 409, code: 'incompatible_state', error: 'Card state changed during submission' };
    }
    const now = new Date().toISOString();
    const deliveryPending = desiredDelivery(target.notify, run.status);
    const submitted: SupervisorCard = {
      ...target,
      phase: 'submitted',
      resolvedAt: now,
      resolvedBy: isTaskActor(actor) ? 'parent' : 'operator',
      outcomeSummary: execResult.outcomeSummary.slice(0, CARD_LIMITS.outcomeSummary),
      ...(execResult.outcomeData !== undefined ? { outcomeData: execResult.outcomeData } : {}),
      ...(deliveryPending !== undefined ? { deliveryPending } : { deliveryPending: undefined }),
      updatedAt: now,
    };
    const nextCards = trimClosedCards(cards.map(entry => entry.id === cardId ? submitted : entry));
    this.host.store.cards.commit(runId, nextCards);
    this.host.store.eventLog.appendEvent(runId, {
      type: 'card.submitted',
      cardId: submitted.id,
      kind: submitted.kind,
      resolvedBy: submitted.resolvedBy,
      outcomeSummary: submitted.outcomeSummary,
    });
    return this.deliverPostSubmit(run, submitted, actor);
  }

  private deliverPostSubmit(run: RunRecord, card: SupervisorCard, actor: TaskActor): SubmitCardOutcome {
    if (card.deliveryPending === 'notify') {
      enqueueLifecycleNotice(this.host, run.id, cardOutcomeNoticeId(run.id, card.id), formatCardOutcomeText(card));
      const cleared = this.clearDeliveryPending(run.id, card.id) ?? card;
      return { ok: true, submitted: true, card: cleared };
    }
    if (card.deliveryPending === 'continue') {
      const outcome = this.host.continueRun(run.id, { text: formatCardOutcomeText(card) }, isTaskActor(actor));
      if (outcome.ok) {
        const cleared = this.clearDeliveryPending(run.id, card.id) ?? card;
        return { ok: true, submitted: true, card: cleared, resumed: true };
      }
      if (isActiveContinueRace(outcome.error)) {
        enqueueLifecycleNotice(this.host, run.id, cardOutcomeNoticeId(run.id, card.id), formatCardOutcomeText(card));
        const cleared = this.clearDeliveryPending(run.id, card.id) ?? card;
        return { ok: true, submitted: true, card: cleared, resumed: false, resumeRefusal: 'already_active' };
      }
      const cleared = this.clearDeliveryPending(run.id, card.id) ?? card;
      const refusal = outcome.error === 'no agent session to resume' ? 'no_session' : (outcome.error ?? 'continue_refused');
      return { ok: true, submitted: true, card: cleared, resumed: false, resumeRefusal: refusal };
    }
    if (card.notify === 'always' && run.status === 'cancelled') {
      return { ok: true, submitted: true, card, resumed: false, resumeRefusal: 'cancelled' };
    }
    return { ok: true, submitted: true, card };
  }

  private clearDeliveryPending(runId: string, cardId: string): SupervisorCard | undefined {
    const run = this.host.store.getRun(runId);
    if (!run?.cards || !claimRunFamily(this.host.store, run)) return undefined;
    const target = run.cards.find(entry => entry.id === cardId);
    if (!target || target.deliveryPending === undefined) return target;
    const { deliveryPending: _pending, ...rest } = target;
    const updated: SupervisorCard = { ...rest, updatedAt: new Date().toISOString() };
    try {
      this.host.store.cards.commit(runId, trimClosedCards(run.cards.map(entry => entry.id === cardId ? updated : entry)));
      return updated;
    } catch {
      return target;
    }
  }

  dismissCard(runId: string, cardId: string, actor: TaskActor): DismissCardOutcome {
    const loaded = this.loadClaimedCard(runId, cardId, actor);
    if (!loaded.ok) return loaded;
    const { cards, card: target } = loaded;
    if (target.blocking) {
      return { ok: false, status: 409, code: 'blocking_card_not_dismissible', error: 'Blocking cards cannot be dismissed' };
    }
    if (target.phase === 'submitting') {
      return { ok: false, status: 409, code: 'card_already_submitting', error: 'Card is currently submitting' };
    }
    if (target.phase !== 'open') {
      return { ok: false, status: 409, code: 'card_not_open', error: 'Card is not open' };
    }
    const now = new Date().toISOString();
    const dismissed: SupervisorCard = {
      ...target,
      phase: 'dismissed',
      resolvedAt: now,
      resolvedBy: isTaskActor(actor) ? 'parent' : 'operator',
      updatedAt: now,
    };
    const next = trimClosedCards(cards.map(entry => entry.id === cardId ? dismissed : entry));
    try {
      this.host.store.cards.commit(runId, next);
    } catch (error) {
      if (error instanceof RunWriteRefusedError) {
        return { ok: false, status: 409, code: 'incompatible_state', error: error.message };
      }
      throw error;
    }
    this.host.store.eventLog.appendEvent(runId, {
      type: 'card.dismissed',
      cardId: dismissed.id,
      kind: dismissed.kind,
      resolvedBy: dismissed.resolvedBy,
    });
    return { ok: true, dismissed: true, card: dismissed };
  }
}
