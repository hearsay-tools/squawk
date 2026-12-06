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
  releaseRunMemory?: ((runId: string) => void) | undefined;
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

function enqueueLifecycleNotice(host: SupervisorCardsHost, targetId: string, id: string, text: string, deliver = true): boolean {
  const target = host.store.getRun(targetId);
  if (!canReceiveLifecycleNotice(host.store, target)) return false;
  if (target.agentInputs?.some(entry => entry.id === id)) {
    if (deliver) host.deliverConversationInput(target.id);
    return true;
  }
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
    if (deliver) host.deliverConversationInput(target.id);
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
    const reconciled = this.reconcileStaleSubmitting(run);
    try {
      return request.action === 'set' ? this.setCard(reconciled, request) : this.clearCard(reconciled, request);
    } catch (error) {
      if (error instanceof RunWriteRefusedError) {
        return { ok: false, code: 'incompatible_state', message: error.message };
      }
      throw error;
    }
  }

  private validateSetCard(request: SquawkActionRequest): {
    ok: true;
    def: NonNullable<ReturnType<typeof cardKindDefinition>>;
    title: string;
    blocking: boolean;
    notify: CardNotify;
    payload: Record<string, unknown>;
  } | Extract<SquawkActionAnswer, { ok: false }> {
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
    if (blocking || !isCardPolicyAllowed(def, blocking, notify)) {
      return {
        ok: false,
        code: 'invalid_card_policy',
        message: blocking
          ? 'Blocking cards are not supported yet (requires Slice 2 barrier wait).'
          : `Card policy blocking=${String(blocking)} with notify="${notify}" is not allowed for kind "${def.kind}".`,
      };
    }
    return { ok: true, def, title: request.title, blocking, notify, payload: parsedPayload.data as Record<string, unknown> };
  }

  private setCard(run: RunRecord, request: SquawkActionRequest): SquawkActionAnswer {
    const validated = this.validateSetCard(request);
    if (!validated.ok) return validated;
    const { def, title, blocking, notify, payload } = validated;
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
        title,
        ...(request.context !== undefined ? { context: request.context } : { context: undefined }),
        payload,
        updatedAt: now,
      };
      const next = trimClosedCards(cards.map(card => card.id === existing.id ? updated : card));
      const committed = this.host.store.cards.commit(run.id, next);
      const saved = committed.find(card => card.id === updated.id) ?? updated;
      this.host.store.eventLog.appendEvent(run.id, { type: 'card.updated', cardId: saved.id, kind: saved.kind, title: saved.title });
      return { ok: true, action: 'set', card: saved, open_cards: openCountOf(committed) };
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
      title,
      ...(request.context !== undefined ? { context: request.context } : {}),
      payload,
      createdAt: now,
      updatedAt: now,
      createdByRunId: run.id,
    };
    const next = trimClosedCards([...cards, created]);
    const committed = this.host.store.cards.commit(run.id, next);
    const saved = committed.find(card => card.id === created.id) ?? created;
    this.host.store.eventLog.appendEvent(run.id, { type: 'card.created', cardId: saved.id, kind: saved.kind, title: saved.title });
    notifySupervisorOfWorkerCard(this.host, run, saved);
    return { ok: true, action: 'set', card: saved, open_cards: openCountOf(committed) };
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
        this.host.releaseRunMemory?.(runId);
      }
    }
  }

  /** Boot / family-adoption recovery: revert orphaned `submitting` cards and replay pending deliveries. */
  recoverCards(familyRootId?: string): void {
    if (this.host.disposed() || this.host.store.unavailable) return;
    const { runs } = this.host.store.queries.listRunSummaries({ archivedWindow: 0 });
    for (const summary of runs) {
      const needsRecovery = summary.hasPendingCardDelivery === true
        || summary.openCards?.some(card => card.phase === 'submitting') === true;
      if (!needsRecovery) continue;
      const run = this.host.store.getRun(summary.id);
      if (!run || (familyRootId !== undefined && familyOf(run) !== familyRootId)) continue;
      if (!claimRunFamily(this.host.store, run)) continue;
      this.reconcileStaleSubmitting(run);
      this.replayPendingDeliveries(run.id);
    }
  }

  /** Replay any `deliveryPending` outcomes on `runId` (called on inbox drain, settlement, and recovery). */
  replayPendingDeliveries(runId: string, opts: { deliver?: boolean } = {}): void {
    const initial = this.host.store.getRun(runId);
    const pendingIds = initial?.cards
      ?.filter(card => card.phase === 'submitted' && card.deliveryPending !== undefined)
      .map(card => card.id);
    if (!initial || !pendingIds?.length || !claimRunFamily(this.host.store, initial)) return;
    for (const cardId of pendingIds) {
      const current = this.host.store.getRun(runId);
      const card = current?.cards?.find(entry => entry.id === cardId);
      if (!current || !card || card.phase !== 'submitted' || card.deliveryPending === undefined) continue;
      this.deliverPostSubmit(current, card, card.resolvedBy === 'parent', opts.deliver ?? true);
    }
  }

  /** Revert any `phase: 'submitting'` card that is not actively executing in this process (crash recovery). */
  private reconcileStaleSubmitting(run: RunRecord): RunRecord {
    const cards = run.cards;
    if (!cards?.some(card => card.phase === 'submitting' && !this.isCardInFlight(run.id, card.id))) return run;
    const now = new Date().toISOString();
    const nextCards = cards.map((card): SupervisorCard => {
      if (card.phase !== 'submitting' || this.isCardInFlight(run.id, card.id)) return card;
      const { submitToken: _t, submitStartedAt: _s, submittedValues: _v, ...rest } = card;
      return { ...rest, phase: 'open', updatedAt: now };
    });
    try {
      this.host.store.cards.commit(run.id, nextCards);
    } catch {
      return run;
    }
    return this.host.store.getRun(run.id) ?? run;
  }

  private loadClaimedCard(
    runId: string,
    cardId: string,
    actor?: TaskActor,
    checkState = true,
    reconcileStale = true,
  ): { ok: true; run: RunRecord; cards: readonly SupervisorCard[]; card: SupervisorCard } | CardActionError {
    let run = this.host.store.getRun(runId);
    if (!run) return { ok: false, status: 404, code: 'card_not_found', error: 'not found' };
    if (checkState) {
      const stateRefusal = cardTargetStateRefusal(this.host.store, run);
      if (stateRefusal) return stateRefusal;
    }
    if (!claimRunFamily(this.host.store, run)) {
      return { ok: false, status: 409, code: 'incompatible_state', error: 'Task family is owned by another Squawk process' };
    }
    if (reconcileStale) run = this.reconcileStaleSubmitting(run);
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
    const loaded = this.loadClaimedCard(runId, cardId, undefined, false, false);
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
    const committed = this.host.store.cards.commit(runId, nextCards);
    const saved = committed.find(entry => entry.id === submitted.id) ?? submitted;
    this.host.store.eventLog.appendEvent(runId, {
      type: 'card.submitted',
      cardId: saved.id,
      kind: saved.kind,
      resolvedBy: saved.resolvedBy,
      outcomeSummary: saved.outcomeSummary,
    });
    return this.deliverPostSubmit(run, saved, isTaskActor(actor), true);
  }

  private deliverPostSubmit(run: RunRecord, card: SupervisorCard, deferForCapacity: boolean, deliver = true): SubmitCardOutcome {
    const current = this.host.store.getRun(run.id) ?? run;
    if (card.deliveryPending === 'notify') {
      if (isLiveStatus(current.status)) {
        const enqueued = enqueueLifecycleNotice(this.host, current.id, cardOutcomeNoticeId(current.id, card.id), formatCardOutcomeText(card), deliver);
        const next = enqueued ? (this.clearDeliveryPending(current.id, card.id) ?? card) : card;
        return { ok: true, submitted: true, card: next };
      }
      if (card.notify === 'always' && (current.status === 'done' || current.status === 'review' || current.status === 'failed')) {
        return this.deliverContinueOutcome(current, card, deferForCapacity, deliver);
      }
      const cleared = this.clearDeliveryPending(current.id, card.id) ?? card;
      if (card.notify === 'always' && current.status === 'cancelled') {
        return { ok: true, submitted: true, card: cleared, resumed: false, resumeRefusal: 'cancelled' };
      }
      return { ok: true, submitted: true, card: cleared };
    }
    if (card.deliveryPending === 'continue') {
      return this.deliverContinueOutcome(current, card, deferForCapacity, deliver);
    }
    if (card.notify === 'always' && current.status === 'cancelled') {
      return { ok: true, submitted: true, card, resumed: false, resumeRefusal: 'cancelled' };
    }
    return { ok: true, submitted: true, card };
  }

  private deliverActiveNotice(run: RunRecord, card: SupervisorCard, deliver: boolean): SupervisorCard {
    const enqueued = enqueueLifecycleNotice(this.host, run.id, cardOutcomeNoticeId(run.id, card.id), formatCardOutcomeText(card), deliver);
    return enqueued ? (this.clearDeliveryPending(run.id, card.id) ?? card) : card;
  }

  private deliverContinueOutcome(run: RunRecord, card: SupervisorCard, deferForCapacity: boolean, deliver: boolean): SubmitCardOutcome {
    if (isLiveStatus(run.status)) {
      return { ok: true, submitted: true, card: this.deliverActiveNotice(run, card, deliver), resumed: false, resumeRefusal: 'already_active' };
    }
    if (run.status === 'cancelled') {
      const cleared = this.clearDeliveryPending(run.id, card.id) ?? card;
      return { ok: true, submitted: true, card: cleared, resumed: false, resumeRefusal: 'cancelled' };
    }
    const outcome = this.host.continueRun(run.id, { text: formatCardOutcomeText(card) }, deferForCapacity);
    if (outcome.ok) {
      const cleared = this.clearDeliveryPending(run.id, card.id) ?? card;
      return { ok: true, submitted: true, card: cleared, resumed: true };
    }
    if (isActiveContinueRace(outcome.error)) {
      return { ok: true, submitted: true, card: this.deliverActiveNotice(run, card, deliver), resumed: false, resumeRefusal: 'already_active' };
    }
    const cleared = this.clearDeliveryPending(run.id, card.id) ?? card;
    const refusal = outcome.error === 'no agent session to resume' ? 'no_session' : (outcome.error ?? 'continue_refused');
    return { ok: true, submitted: true, card: cleared, resumed: false, resumeRefusal: refusal };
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
