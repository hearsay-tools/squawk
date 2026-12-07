import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import {
  CARD_OPEN_LIMIT,
  CARD_OUTCOME_SUMMARY_MAX,
  hasPendingCardDelivery,
  isOpenCardPhase,
  openCardCountOf,
  openCardsOf,
  pruneClosedCards,
  supervisorCardSchema,
  validateCardPolicy,
  type CardDeliveryPending,
  type CardResumeRefusal,
  type DismissCardResponse,
  type SquawkActionAnswer,
  type SquawkActionClearRequest,
  type SquawkActionRequest,
  type SquawkActionSetRequest,
  type SubmitCardResponse,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import {
  cardKind,
  type AnyCardKindDefinition,
  type CardExecutionResult,
  type CardStartTaskInput,
  type CardStartTaskResult,
  type CardSubmitOptions,
  type CardTaskServices,
} from '../../core/card-kind-registry.ts';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import { isTaskActor, type TaskActor } from '../../core/task-actor-policy.ts';
import { INBOX_LIMIT, uuidFrom } from '../../core/uuid-from.ts';
import { RUN_IN_USE_ELSEWHERE } from '../../runs/run-claims-topic.ts';
import type { RunRecord } from '../../runs/store.ts';
import { supervisedRunsOf } from '../../runs/supervised.ts';
import { familyRecordIdOf, finishing, historyDeleting, supervisorIdOf } from '../../runs/task-rights.ts';
import type { ActiveRun } from '../active-run.ts';
import type { ContinueRunOptions, ContinuationResult } from '../continuation-admission.ts';
import { atContinue } from './launch-read-resolver.ts';
import { familyOf } from './run-guards.ts';
import type { RunMemory } from './run-memory.ts';
import { toolSessionRefusal } from './squawk-tools.ts';
import type { RunModuleContext } from './types.ts';
import type { WaitEngine } from './wait-engine.ts';
import { isQuestionPending } from './human-waits.ts';
import {
  attachBlockingCardToBarrier,
  barrierReferencedCardIds,
  detachBlockingCardFromBarrier,
  openCardBarrierWait,
  reconcileCardBarrier,
  settleSubmittedBlockingCard,
} from './card-barrier.ts';

const LIVE_STATUSES: ReadonlySet<RunRecord['status']> = new Set(['queued', 'running', 'waiting']);
const CONTINUABLE_STATUSES: ReadonlySet<RunRecord['status']> = new Set(['done', 'review', 'failed']);

export class CardActionError extends Error {
  constructor(
    readonly status: 400 | 404 | 409,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'CardActionError';
  }
}

export interface CardControllerHost {
  active: ReadonlyMap<string, ActiveRun>;
  waitEngine?: WaitEngine | undefined;
  createTask?: ((input: CardStartTaskInput, opts?: CardSubmitOptions) => Promise<CardStartTaskResult>) | undefined;
  deliverConversationInput(runId: string): void;
  continueRun(runId: string, opts: ContinueRunOptions, defer: boolean): ContinuationResult;
}

const uuidSchema = z.uuid();

function noticeParentRunId(run: RunRecord): string {
  const family = familyOf(run);
  return uuidSchema.safeParse(family).success ? family : uuidFrom(`family:${family}`);
}

/** Deterministic ID of the worker-to-parent lifecycle notice for a card (§Case Table 1a). */
export function supervisorCardNoticeId(workerRunId: string, cardId: string): string {
  return uuidFrom(`supervisor-card:${workerRunId}:${cardId}`);
}

/** Deterministic ID of the outcome notice delivered to a run after a card submits. */
export function cardOutcomeNoticeId(runId: string, cardId: string): string {
  return uuidFrom(`supervisor-card-outcome:${runId}:${cardId}`);
}

function formatWorkerCardNotice(workerId: string, card: SupervisorCard): string {
  const lines = [
    `Your supervised task ${workerId} opened a supervisor card (${card.id}, kind: ${card.kind}): "${card.title}".`,
    ...(card.context?.trim() ? [`Context: ${card.context.trim().slice(0, 600)}`] : []),
    `Submit or dismiss it via POST /runs/${workerId}/cards/${card.id}/submit or /dismiss.`,
  ];
  return lines.join('\n');
}

function formatCardOutcomeText(card: SupervisorCard): string {
  const who = card.resolvedBy === 'parent' ? 'supervisor' : 'operator';
  const summary = card.outcomeSummary?.trim() || `Submitted "${card.title}"`;
  const lines = [
    `Supervisor card "${card.title}" (${card.kind}, id: ${card.id}) was submitted by the ${who}: ${summary}`,
  ];
  if (card.outcomeData && Object.keys(card.outcomeData).length > 0) {
    lines.push(`Outcome data: ${JSON.stringify(card.outcomeData)}`);
  }
  return lines.join('\n');
}

function hasAcceptedCardContinuation(run: RunRecord, card: Pick<SupervisorCard, 'id' | 'kind'>): boolean {
  const marker = `(${card.kind}, id: ${card.id}) was submitted by the `;
  return atContinue.hasPendingText(run, marker);
}

function stripSubmitScratch(card: SupervisorCard): SupervisorCard {
  const {
    submitToken: _token,
    submitStartedAt: _startedAt,
    submittedValues: _values,
    effectiveTarget: _target,
    ...clean
  } = card;
  return clean;
}

function stripDeliveryPending(card: SupervisorCard): SupervisorCard {
  const { deliveryPending: _pending, ...clean } = card;
  return clean;
}

function deliveryIntentFor(card: SupervisorCard, status: RunRecord['status']): CardDeliveryPending | undefined {
  if (card.notify === 'never') return undefined;
  if (LIVE_STATUSES.has(status)) return 'notify';
  if (card.notify === 'always' && CONTINUABLE_STATUSES.has(status)) return 'continue';
  return undefined;
}

function isParentEligibleForCardNotice(parent: RunRecord | undefined): parent is RunRecord {
  if (!parent) return false;
  if (parent.delegation?.role === 'invalid') return false;
  if (!LIVE_STATUSES.has(parent.status)) return false;
  if (parent.stopping || finishing(parent) || historyDeleting(parent)) return false;
  if (parent.delegation?.role === 'worker' && parent.delegation.destroy) return false;
  return true;
}

function activeContinueRace(error: string | undefined, status: RunRecord['status'] | undefined): boolean {
  if (status && LIVE_STATUSES.has(status)) return true;
  if (!error) return false;
  return /cannot continue|still active|already active/i.test(error);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function noSessionContinueRefusal(error: string | undefined): boolean {
  return Boolean(error && /no agent session to resume|removed runner|no longer ships|is no longer supported/i.test(error));
}

function permanentUnavailableContinueRefusal(error: string | undefined, run: RunRecord | undefined): boolean {
  if (!run || run.archived) return true;
  if (run.delegation?.role === 'invalid' || (run.delegation?.role === 'worker' && run.delegation.destroy) || historyDeleting(run)) {
    return true;
  }
  return Boolean(error && /not found|record is invalid|being destroyed|history deletion is pending/i.test(error));
}

export class CardController {
  constructor(
    private readonly context: RunModuleContext,
    private readonly memory: RunMemory,
    private readonly host: CardControllerHost,
  ) {}

  private claimFamily(run: RunRecord): boolean {
    const family = familyOf(run);
    if (this.context.store.claims.writeRefusal(run.id)) return false;
    return this.context.store.claims.claimFamilies([family]).has(family);
  }

  private addActiveSubmit(runId: string, cardId: string): void {
    const existing = this.memory.read(runId, 'activeCardSubmits');
    const current = new Set(existing ?? []);
    current.add(cardId);
    this.memory.write(runId, 'activeCardSubmits', current);
    if (!existing || existing.size === 0) {
      this.context.store.runPins.pin(runId, 'card-submit');
    }
  }

  private removeActiveSubmit(runId: string, cardId: string): void {
    const existing = this.memory.read(runId, 'activeCardSubmits');
    if (!existing) return;
    const next = new Set(existing);
    next.delete(cardId);
    if (next.size === 0) {
      // Unpin while cardId is still marked active so our own unpin's synchronous live-release
      // event does not immediately retry a transient delivery refusal from this submit.
      this.context.store.runPins.unpin(runId, 'card-submit');
    }
    this.memory.write(runId, 'activeCardSubmits', next.size > 0 ? next : undefined);
  }

  private isSubmitActiveInProcess(runId: string, cardId: string): boolean {
    return this.memory.read(runId, 'activeCardSubmits')?.has(cardId) === true;
  }

  private taskServices(opts?: CardSubmitOptions): CardTaskServices {
    return {
      createTask: async (input) => {
        if (!this.host.createTask) {
          throw new Error('Task creation is unavailable on this card controller.');
        }
        return this.host.createTask(input, opts);
      },
      findRunByClientRequestId: (clientRequestId) => {
        const found = this.context.store.queries.findRunByClientRequestId(clientRequestId);
        return found ? { id: found.id, title: found.title, workflow: found.workflow } : undefined;
      },
    };
  }

  private persistCards(runId: string, cards: readonly SupervisorCard[]): RunRecord | undefined {
    const normalized = cards.length > 0 ? cards.map((card) => supervisorCardSchema.parse(card)) : undefined;
    return this.context.store.updateRun(runId, { cards: normalized });
  }

  /** Agent tool entry (`squawk_action set` / `clear`) for roots and workers. */
  handleAction(
    runId: string,
    request: SquawkActionRequest,
    generation: string,
    signal?: AbortSignal,
  ): SquawkActionAnswer {
    const run = this.context.store.getRun(runId);
    const active = this.host.active.get(runId);
    const refusal = toolSessionRefusal(run, active, active, generation, signal, this.context.disposed());
    if (refusal || !run) {
      return { ok: false, code: 'unavailable', message: `Action tool unavailable (${refusal ?? 'run_missing'}).` };
    }
    if (!this.claimFamily(run)) {
      return { ok: false, code: 'unavailable', message: RUN_IN_USE_ELSEWHERE };
    }
    this.reconcileStaleSubmittingSync(run.id);
    const fresh = this.context.store.getRun(runId);
    if (!fresh) return { ok: false, code: 'unavailable', message: 'Task no longer exists.' };
    return request.action === 'set'
      ? this.handleSet(fresh, request)
      : this.handleClear(fresh, request);
  }

  private validateSetRequest(
    run: RunRecord,
    request: SquawkActionSetRequest,
  ):
    | { ok: true; kindDef: AnyCardKindDefinition; payload: Record<string, unknown>; blocking: boolean; notify: SupervisorCard['notify']; matched: SupervisorCard | undefined }
    | { ok: false; answer: SquawkActionAnswer } {
    const openCards = openCardsOf(run);
    const fail = (code: Extract<SquawkActionAnswer, { ok: false }>['code'], message: string) =>
      ({ ok: false as const, answer: { ok: false as const, code, message, open_cards: openCards } });
    const kindDef = cardKind(request.kind);
    if (!kindDef) return fail('unknown_card_kind', `Unknown card kind "${request.kind}".`);
    const parsedPayload = kindDef.inputSchema.safeParse(request.payload ?? {});
    if (!parsedPayload.success) {
      return fail('invalid_request', `Invalid card payload: ${parsedPayload.error.issues[0]?.message ?? 'validation failed'}`);
    }
    if (!isPlainRecord(parsedPayload.data)) {
      return fail('invalid_request', 'Invalid card payload: schema output must be an object.');
    }
    const blocking = request.blocking ?? kindDef.defaultBlocking;
    const notify = request.notify ?? kindDef.defaultNotify;
    const policyCheck = validateCardPolicy({ blocking, notify }, kindDef);
    if (!policyCheck.ok) return fail(policyCheck.code, policyCheck.message);

    const matched = request.key !== undefined
      ? (run.cards ?? []).find((card) => isOpenCardPhase(card.phase) && card.key === request.key)
      : undefined;
    if (matched?.phase === 'submitting') return fail('card_submitting', `Card "${matched.key}" is currently submitting and cannot be updated.`);
    if (matched && matched.kind !== kindDef.kind) return fail('invalid_request', `Key "${request.key}" belongs to kind "${matched.kind}", not "${kindDef.kind}".`);
    if (!matched && openCardCountOf(run) >= CARD_OPEN_LIMIT) return fail('cards_full', `At most ${CARD_OPEN_LIMIT} open supervisor cards are allowed per task.`);
    return { ok: true, kindDef, payload: parsedPayload.data as Record<string, unknown>, blocking, notify, matched };
  }

  private buildNextCard(
    run: RunRecord,
    request: SquawkActionSetRequest,
    validated: { kindDef: AnyCardKindDefinition; payload: Record<string, unknown>; blocking: boolean; notify: SupervisorCard['notify']; matched: SupervisorCard | undefined },
    now: string,
  ): SupervisorCard {
    const { matched, kindDef, payload, blocking, notify } = validated;
    if (matched) {
      const { context: _prevContext, ...base } = matched;
      return {
        ...base,
        title: request.title,
        ...(request.context !== undefined ? { context: request.context } : {}),
        payload,
        blocking,
        notify,
        updatedAt: now,
      };
    }
    return {
      id: randomUUID(),
      ...(request.key !== undefined ? { key: request.key } : {}),
      kind: kindDef.kind,
      authority: kindDef.authority,
      blocking,
      notify,
      phase: 'open',
      title: request.title,
      ...(request.context !== undefined ? { context: request.context } : {}),
      payload,
      createdAt: now,
      updatedAt: now,
      createdByRunId: run.id,
    };
  }

  private handleSet(run: RunRecord, request: SquawkActionSetRequest): SquawkActionAnswer {
    const validated = this.validateSetRequest(run, request);
    if (!validated.ok) return validated.answer;
    const { matched } = validated;
    const existingCards = run.cards ?? [];
    const baseCard = this.buildNextCard(run, request, validated, new Date().toISOString());
    let nextCard = baseCard;
    let downgradedBlockingId: string | undefined;
    if (validated.blocking) {
      if (!this.host.waitEngine) {
        return { ok: false, code: 'unavailable', message: 'Blocking card barrier wait is unavailable.', open_cards: openCardsOf(run) };
      }
      const attached = attachBlockingCardToBarrier(
        this.context.store,
        this.host.waitEngine,
        run.id,
        this.host.active.get(run.id),
        baseCard.id,
      );
      if (!attached.ok) {
        return { ok: false, code: attached.code, message: attached.message, open_cards: openCardsOf(run) };
      }
      nextCard = { ...baseCard, waitId: attached.waitId };
    } else if (matched?.blocking) {
      downgradedBlockingId = matched.id;
      const { waitId: _prevWaitId, ...withoutWait } = baseCard;
      nextCard = withoutWait;
    }
    const latestRun = this.context.store.getRun(run.id) ?? run;
    const updatedList = matched
      ? existingCards.map((card) => (card.id === matched.id ? nextCard : card))
      : [...existingCards, nextCard];
    const committed = this.persistCards(run.id, pruneClosedCards(updatedList, barrierReferencedCardIds(latestRun)));
    if (downgradedBlockingId && this.host.waitEngine) {
      detachBlockingCardFromBarrier(this.context.store, this.host.waitEngine, run.id, downgradedBlockingId);
    }
    const saved = committed?.cards?.find((card) => card.id === nextCard.id) ?? nextCard;
    this.context.store.eventLog.appendEvent(run.id, {
      type: matched ? 'card.updated' : 'card.created',
      cardId: saved.id,
      kind: saved.kind,
      title: saved.title,
      ...(saved.key ? { key: saved.key } : {}),
    });
    if (!matched) this.notifySupervisorOfWorkerCard(run, saved);
    return {
      ok: true,
      action: 'set',
      card: saved,
      updated: Boolean(matched),
      open_cards: openCardsOf(committed ?? { cards: updatedList }),
    };
  }

  private handleClear(run: RunRecord, request: SquawkActionClearRequest): SquawkActionAnswer {
    const openCards = openCardsOf(run);
    const existingCards = run.cards ?? [];
    const target = existingCards.find((card) => {
      if (!isOpenCardPhase(card.phase)) return false;
      if (request.cardId !== undefined && card.id !== request.cardId) return false;
      if (request.key !== undefined && card.key !== request.key) return false;
      return true;
    });
    if (!target) {
      return { ok: false, code: 'card_not_found', message: 'No matching open supervisor card found.', open_cards: openCards };
    }
    if (target.phase === 'submitting') {
      return { ok: false, code: 'card_submitting', message: 'Cannot clear a card while it is submitting.', open_cards: openCards };
    }
    const now = new Date().toISOString();
    const cleared: SupervisorCard = {
      ...stripSubmitScratch(target),
      phase: 'cleared',
      resolvedAt: now,
      resolvedBy: 'agent',
      updatedAt: now,
    };
    const updatedList = pruneClosedCards(
      existingCards.map((card) => (card.id === target.id ? cleared : card)),
      barrierReferencedCardIds(run),
    );
    const committed = this.persistCards(run.id, updatedList);
    if (target.blocking && this.host.waitEngine) {
      detachBlockingCardFromBarrier(this.context.store, this.host.waitEngine, run.id, target.id);
    }
    const saved = committed?.cards?.find((card) => card.id === cleared.id) ?? cleared;
    this.context.store.eventLog.appendEvent(run.id, {
      type: 'card.cleared',
      cardId: saved.id,
      kind: saved.kind,
      resolvedBy: 'agent',
    });
    return {
      ok: true,
      action: 'clear',
      card: saved,
      open_cards: openCardsOf(committed ?? { cards: updatedList }),
    };
  }

  private notifySupervisorOfWorkerCard(worker: RunRecord, card: SupervisorCard): void {
    const supervisorId = supervisorIdOf(worker);
    if (!supervisorId) return;
    const supervisor = this.context.store.getRun(supervisorId);
    if (!isParentEligibleForCardNotice(supervisor)) return;
    if (this.context.store.claims.writeRefusal(supervisorId)) return;
    const noticeId = supervisorCardNoticeId(worker.id, card.id);
    if ((supervisor.agentInputs ?? []).some((input) => input.id === noticeId)) return;
    const undelivered = (supervisor.agentInputs ?? []).filter((input) => !input.deliveredAt).length;
    if (undelivered >= INBOX_LIMIT) return;
    const notice: AgentInput = {
      id: noticeId,
      source: 'lifecycle',
      parentRunId: noticeParentRunId(supervisor),
      text: this.context.store.redaction.redactText(formatWorkerCardNotice(worker.id, card)),
      createdAt: card.createdAt,
    };
    try {
      const currentInputs = this.context.store.getRun(supervisorId)?.agentInputs ?? supervisor.agentInputs ?? [];
      if (currentInputs.some((input) => input.id === noticeId)) return;
      this.context.store.commitAgentInputs(supervisorId, [...currentInputs, notice]);
      this.host.deliverConversationInput(supervisorId);
    } catch {
      // Best-effort: card stays durable and queryable via task_status / task_result.
    }
  }

  /** Submit a card (`POST /runs/:id/cards/:cardId/submit`). Caller already authorized the actor. */
  async submitCard(
    runId: string,
    cardId: string,
    values: Record<string, unknown> | undefined,
    actor: TaskActor,
    opts?: CardSubmitOptions,
  ): Promise<SubmitCardResponse> {
    await this.reconcileRunCards(runId);
    const initial = this.requireClaimedRun(runId);
    const card = this.requireCard(initial, cardId);
    this.assertCardSubmittable(card);
    const kindDef = cardKind(card.kind);
    if (!kindDef) throw new CardActionError(409, 'unknown_card_kind', `Card kind "${card.kind}" is not registered.`);

    const parsedInput = kindDef.inputSchema.safeParse(card.payload);
    if (!parsedInput.success) {
      throw new CardActionError(409, 'invalid_card_payload', 'Stored card payload is invalid.');
    }
    const parsedSubmit = kindDef.submitSchema.safeParse(values ?? {});
    if (!parsedSubmit.success) {
      const issue = parsedSubmit.error.issues[0];
      throw new CardActionError(400, 'invalid_request', `Invalid submit values: ${issue?.message ?? 'validation failed'}`);
    }
    if (!isPlainRecord(parsedSubmit.data)) {
      throw new CardActionError(400, 'invalid_request', 'Invalid submit values: schema output must be an object.');
    }

    const submitToken = randomUUID();
    const now = new Date().toISOString();
    const effectiveTarget = kindDef.resolveEffectiveTarget?.(parsedInput.data, parsedSubmit.data);

    this.addActiveSubmit(runId, cardId);
    try {
      const submittingCard = this.commitSubmitting(initial, cardId, {
        submitToken,
        submitStartedAt: now,
        submittedValues: parsedSubmit.data as Record<string, unknown>,
        effectiveTarget,
      });

      let result: CardExecutionResult;
      try {
        result = await kindDef.execute({
          runId,
          card: submittingCard,
          input: parsedInput.data,
          submit: parsedSubmit.data,
          actor,
          submitToken,
          effectiveTarget,
          services: this.taskServices(opts),
        });
      } catch (error) {
        return await this.recoverFailedExecution(runId, cardId, submitToken, submittingCard, kindDef, actor, error, opts);
      }

      const { card: submittedCard, runStatus } = this.commitSubmitted(runId, cardId, submitToken, actor, result);
      return this.finishSubmittedCard(runId, cardId, submittedCard, runStatus, actor);
    } finally {
      this.removeActiveSubmit(runId, cardId);
    }
  }

  private async recoverFailedExecution(
    runId: string,
    cardId: string,
    submitToken: string,
    submittingCard: SupervisorCard,
    kindDef: AnyCardKindDefinition,
    actor: TaskActor,
    error: unknown,
    opts?: CardSubmitOptions,
  ): Promise<SubmitCardResponse> {
    if (kindDef.reconcileSubmitting) {
      let reconciled: Awaited<ReturnType<NonNullable<AnyCardKindDefinition['reconcileSubmitting']>>>;
      try {
        reconciled = await kindDef.reconcileSubmitting(submittingCard, {
          runId,
          services: this.taskServices(opts),
        });
      } catch {
        // Existence of side effects is unknown; keep submitting + submitToken for later reconciliation.
        const detail = error instanceof Error ? error.message : String(error);
        throw new CardActionError(409, 'card_execution_failed', detail || 'Card submission failed.');
      }
      if (reconciled.state === 'submitted') {
        const { card: submittedCard, runStatus } = this.commitSubmitted(runId, cardId, submitToken, actor, reconciled.result);
        return this.finishSubmittedCard(runId, cardId, submittedCard, runStatus, actor);
      }
    }
    this.revertSubmitting(runId, cardId, submitToken);
    const detail = error instanceof Error ? error.message : String(error);
    throw new CardActionError(409, 'card_execution_failed', detail || 'Card submission failed.');
  }

  private finishSubmittedCard(
    runId: string,
    cardId: string,
    submittedCard: SupervisorCard,
    runStatus: RunRecord['status'],
    actor: TaskActor,
  ): SubmitCardResponse {
    if (submittedCard.blocking) {
      const barrier = this.host.waitEngine
        ? settleSubmittedBlockingCard(this.context.store, this.host.waitEngine, runId, submittedCard)
        : { barrierResolved: false };
      const latestRun = this.context.store.getRun(runId);
      const latest = latestRun?.cards?.find((entry) => entry.id === cardId) ?? submittedCard;
      return {
        submitted: true,
        card: latest,
        resumed: barrier.barrierResolved && !isQuestionPending(latestRun),
      };
    }
    if (submittedCard.notify === 'always' && runStatus === 'cancelled') {
      return { submitted: true, card: submittedCard, resumed: false, resumeRefusal: 'cancelled' };
    }
    if (submittedCard.deliveryPending !== undefined) {
      const outcome = this.deliverCardOutcome(runId, cardId, isTaskActor(actor));
      const latest = this.context.store.getRun(runId)?.cards?.find((entry) => entry.id === cardId) ?? submittedCard;
      return {
        submitted: true,
        card: latest,
        resumed: outcome.resumed,
        ...(outcome.resumeRefusal ? { resumeRefusal: outcome.resumeRefusal } : {}),
      };
    }
    return { submitted: true, card: submittedCard, resumed: false };
  }

  /** Dismiss a non-blocking open card (`POST /runs/:id/cards/:cardId/dismiss`). */
  async dismissCard(runId: string, cardId: string, actor: TaskActor): Promise<DismissCardResponse> {
    await this.reconcileRunCards(runId);
    const run = this.requireClaimedRun(runId);
    const card = this.requireCard(run, cardId);
    if (card.blocking) {
      throw new CardActionError(409, 'blocking_card', 'Blocking cards cannot be dismissed.');
    }
    if (card.phase === 'submitting') {
      throw new CardActionError(409, 'card_already_submitting', 'Card is currently submitting.');
    }
    if (card.phase !== 'open') {
      throw new CardActionError(409, 'incompatible_state', `Card is already ${card.phase}.`);
    }
    const now = new Date().toISOString();
    const resolvedBy = isTaskActor(actor) ? 'parent' : 'operator';
    const dismissed: SupervisorCard = {
      ...stripSubmitScratch(card),
      phase: 'dismissed',
      resolvedAt: now,
      resolvedBy,
      updatedAt: now,
    };
    const nextCards = pruneClosedCards(
      (run.cards ?? []).map((entry) => (entry.id === cardId ? dismissed : entry)),
      barrierReferencedCardIds(run),
    );
    const committed = this.persistCards(runId, nextCards);
    const saved = committed?.cards?.find((entry) => entry.id === cardId) ?? dismissed;
    this.context.store.eventLog.appendEvent(runId, {
      type: 'card.dismissed',
      cardId: saved.id,
      kind: saved.kind,
      resolvedBy,
    });
    return { dismissed: true, card: saved };
  }

  /** Startup recovery pass across all unarchived runs holding open/submitting cards or pending delivery. */
  async reconcileAll(familyRootId?: string): Promise<void> {
    if (this.context.disposed() || this.context.store.unavailable) return;
    for (const id of this.context.store.queries.listCardReconcileIds()) {
      if (this.context.disposed()) return;
      const run = this.context.store.getRun(id);
      if (!run || run.archived) continue;
      if (familyRootId !== undefined && familyOf(run) !== familyRootId) continue;
      await this.reconcileRunCards(id);
    }
  }

  private schedulePendingReconcile(run: RunRecord): void {
    if (this.context.disposed() || run.archived || !hasPendingCardDelivery(run)) return;
    if (this.memory.read(run.id, 'deliveryReconcileInFlight')) return;
    const hasIdlePending = (run.cards ?? []).some(
      (card) => card.phase === 'submitted' && card.deliveryPending !== undefined && !this.isSubmitActiveInProcess(run.id, card.id),
    );
    if (!hasIdlePending) return;
    queueMicrotask(() => {
      if (this.context.disposed()) return;
      try {
        this.reconcilePendingDeliveries(run.id);
      } catch {
        // Retain deliveryPending so a later run update or restart retries delivery.
      }
    });
  }

  /** Trigger pending delivery retry when a run updates (e.g. inbox drained, run settled, or supervisor resumed). */
  onRunUpdated(run: RunRecord): void {
    if (this.context.disposed() || run.archived) return;
    this.schedulePendingReconcile(run);
    if (LIVE_STATUSES.has(run.status)) {
      for (const worker of supervisedRunsOf(this.context.store, run.id)) {
        this.schedulePendingReconcile(worker);
      }
    }
  }

  /** Retry pending card continuations when maintenance/cleanup releases a run (branch cleanup publishes no run.updated). */
  onMaintenanceReleased(runId: string): void {
    if (this.context.disposed() || this.context.store.unavailable) return;
    const run = this.context.store.getRun(runId);
    if (!run) return;
    this.schedulePendingReconcile(run);
    const familyRootId = familyRecordIdOf(run) ?? run.id;
    if (familyRootId !== runId) {
      const familyRoot = this.context.store.getRun(familyRootId);
      if (familyRoot) this.schedulePendingReconcile(familyRoot);
    }
    for (const worker of this.context.store.queries.listWorkersOf(familyRootId)) {
      if (worker.id !== runId) this.schedulePendingReconcile(worker);
    }
  }

  /** Reconcile stale `submitting` cards, open barriers, missing worker notices, and pending deliveries under family claim. */
  async reconcileRunCards(runId: string): Promise<void> {
    const run = this.context.store.getRun(runId);
    if (!run || run.archived) return;
    if (!run.cards?.length && !openCardBarrierWait(run)) return;
    if (!this.claimFamily(run)) return;

    const staleSubmitting = (run.cards ?? []).filter(
      (card) => card.phase === 'submitting' && !this.isSubmitActiveInProcess(runId, card.id),
    );
    for (const card of staleSubmitting) {
      await this.reconcileOneSubmittingCard(runId, card);
    }
    if (this.host.waitEngine) {
      reconcileCardBarrier(this.context.store, this.host.waitEngine, runId);
    }
    const fresh = this.context.store.getRun(runId);
    if (fresh && !fresh.archived && supervisorIdOf(fresh)) {
      for (const card of fresh.cards ?? []) {
        if (card.phase === 'open') this.notifySupervisorOfWorkerCard(fresh, card);
      }
    }
    this.reconcilePendingDeliveries(runId);
  }

  private reconcileStaleSubmittingSync(runId: string): void {
    const run = this.context.store.getRun(runId);
    if (!run || !run.cards?.length) return;
    let changed = false;
    const now = new Date().toISOString();
    const nextCards = run.cards.map((card) => {
      if (card.phase !== 'submitting' || this.isSubmitActiveInProcess(runId, card.id)) return card;
      const def = cardKind(card.kind);
      if (def?.reconcileSubmitting) return card;
      changed = true;
      return { ...stripSubmitScratch(card), phase: 'open' as const, updatedAt: now };
    });
    if (changed) this.persistCards(runId, nextCards);
  }

  private async reconcileOneSubmittingCard(runId: string, card: SupervisorCard): Promise<void> {
    const current = this.context.store.getRun(runId)?.cards?.find((entry) => entry.id === card.id);
    if (!current || current.phase !== 'submitting' || current.submitToken !== card.submitToken || this.isSubmitActiveInProcess(runId, card.id)) {
      return;
    }
    const kindDef = cardKind(current.kind);
    if (!kindDef?.reconcileSubmitting) {
      this.revertSubmitting(runId, current.id, current.submitToken);
      return;
    }
    this.addActiveSubmit(runId, current.id);
    try {
      const outcome = await kindDef.reconcileSubmitting(current, { runId, services: this.taskServices() });
      if (outcome.state === 'submitted') {
        const actor: TaskActor = { kind: 'operator' };
        this.commitSubmitted(runId, current.id, current.submitToken, actor, outcome.result);
      } else {
        this.revertSubmitting(runId, current.id, current.submitToken);
        if (outcome.note) {
          this.context.store.eventLog.appendEvent(runId, { type: 'note', message: outcome.note });
        }
      }
    } catch {
      // Keep the card `submitting` with its submitToken when lookup or checkpointing fails so
      // a later reconcile pass retries without risking duplicate execution.
    } finally {
      this.removeActiveSubmit(runId, current.id);
    }
  }

  private reconcilePendingDeliveries(runId: string): void {
    if (this.memory.read(runId, 'deliveryReconcileInFlight')) return;
    const run = this.context.store.getRun(runId);
    if (!run || run.archived || !hasPendingCardDelivery(run)) return;
    if (!this.claimFamily(run)) return;

    this.memory.write(runId, 'deliveryReconcileInFlight', true);
    try {
      const pendingIds = (run.cards ?? [])
        .filter((card) => card.phase === 'submitted' && card.deliveryPending !== undefined && !this.isSubmitActiveInProcess(runId, card.id))
        .map((card) => card.id);
      for (const cardId of pendingIds) {
        this.deliverCardOutcome(runId, cardId, true);
      }
    } finally {
      this.memory.write(runId, 'deliveryReconcileInFlight', undefined);
    }
  }

  private requireClaimedRun(runId: string): RunRecord {
    const run = this.context.store.getRun(runId);
    if (!run) throw new CardActionError(404, 'run_not_found', 'not found');
    if (!this.claimFamily(run)) throw new CardActionError(409, 'incompatible_state', RUN_IN_USE_ELSEWHERE);
    return this.context.store.getRun(runId) ?? run;
  }

  private requireCard(run: RunRecord, cardId: string): SupervisorCard {
    const card = run.cards?.find((entry) => entry.id === cardId);
    if (!card) throw new CardActionError(404, 'card_not_found', 'Card not found.');
    return card;
  }

  private assertCardSubmittable(card: SupervisorCard): void {
    if (card.phase === 'submitting') throw new CardActionError(409, 'card_already_submitting', 'Card is already submitting.');
    if (card.phase === 'submitted') throw new CardActionError(409, 'card_already_submitted', 'Card has already been submitted.');
    if (card.phase !== 'open') throw new CardActionError(409, 'incompatible_state', `Card is already ${card.phase}.`);
  }

  private commitSubmitting(
    run: RunRecord,
    cardId: string,
    claim: {
      submitToken: string;
      submitStartedAt: string;
      submittedValues: Record<string, unknown>;
      effectiveTarget?: Record<string, unknown> | undefined;
    },
  ): SupervisorCard {
    const current = this.context.store.getRun(run.id) ?? run;
    const card = this.requireCard(current, cardId);
    this.assertCardSubmittable(card);
    const submitting: SupervisorCard = {
      ...card,
      phase: 'submitting',
      submitToken: claim.submitToken,
      submitStartedAt: claim.submitStartedAt,
      submittedValues: claim.submittedValues,
      ...(claim.effectiveTarget !== undefined ? { effectiveTarget: claim.effectiveTarget } : {}),
      updatedAt: claim.submitStartedAt,
    };
    const nextCards = (current.cards ?? []).map((entry) => (entry.id === cardId ? submitting : entry));
    const committed = this.persistCards(run.id, nextCards);
    return committed?.cards?.find((entry) => entry.id === cardId) ?? submitting;
  }

  private revertSubmitting(runId: string, cardId: string, expectedToken: string | undefined): void {
    const run = this.context.store.getRun(runId);
    if (!run || !run.cards?.length) return;
    const card = run.cards.find((entry) => entry.id === cardId);
    if (!card || card.phase !== 'submitting') return;
    if (expectedToken !== undefined && card.submitToken !== expectedToken) return;
    const now = new Date().toISOString();
    const reverted: SupervisorCard = { ...stripSubmitScratch(card), phase: 'open', updatedAt: now };
    this.persistCards(runId, run.cards.map((entry) => (entry.id === cardId ? reverted : entry)));
  }

  private commitSubmitted(
    runId: string,
    cardId: string,
    expectedToken: string | undefined,
    actor: TaskActor,
    result: CardExecutionResult,
  ): { card: SupervisorCard; runStatus: RunRecord['status'] } {
    const run = this.requireClaimedRun(runId);
    const card = this.requireCard(run, cardId);
    if (card.phase !== 'submitting' || (expectedToken !== undefined && card.submitToken !== expectedToken)) {
      throw new CardActionError(409, 'incompatible_state', 'Card submission token no longer matches.');
    }
    const now = new Date().toISOString();
    const resolvedBy = isTaskActor(actor) ? 'parent' : 'operator';
    const deliveryPending = card.blocking ? undefined : deliveryIntentFor(card, run.status);
    const submitted: SupervisorCard = {
      ...stripSubmitScratch(card),
      phase: 'submitted',
      resolvedAt: now,
      resolvedBy,
      outcomeSummary: result.outcomeSummary.slice(0, CARD_OUTCOME_SUMMARY_MAX),
      ...(result.outcomeData !== undefined ? { outcomeData: result.outcomeData } : {}),
      ...(deliveryPending !== undefined ? { deliveryPending } : {}),
      updatedAt: now,
    };
    const nextCards = pruneClosedCards(
      (run.cards ?? []).map((entry) => (entry.id === cardId ? submitted : entry)),
      barrierReferencedCardIds(run),
    );
    const committed = this.persistCards(runId, nextCards);
    const saved = committed?.cards?.find((entry) => entry.id === cardId) ?? submitted;
    this.context.store.eventLog.appendEvent(runId, {
      type: 'card.submitted',
      cardId: saved.id,
      kind: saved.kind,
      resolvedBy,
      outcomeSummary: saved.outcomeSummary,
    });
    return { card: saved, runStatus: (committed ?? run).status };
  }

  private clearDeliveryPending(runId: string, cardId: string): void {
    const run = this.context.store.getRun(runId);
    if (!run?.cards?.length) return;
    const target = run.cards.find((entry) => entry.id === cardId);
    if (!target || target.deliveryPending === undefined) return;
    const nextCards = pruneClosedCards(
      run.cards.map((entry) => (entry.id === cardId ? stripDeliveryPending(entry) : entry)),
      barrierReferencedCardIds(run),
    );
    this.persistCards(runId, nextCards);
  }

  private deliverCardOutcome(
    runId: string,
    cardId: string,
    deferContinue: boolean,
  ): { resumed: boolean; resumeRefusal?: CardResumeRefusal | undefined } {
    const run = this.context.store.getRun(runId);
    const card = run?.cards?.find((entry) => entry.id === cardId);
    if (!run || !card || card.phase !== 'submitted' || card.deliveryPending === undefined) {
      return { resumed: false };
    }
    if (run.archived) {
      this.clearDeliveryPending(runId, cardId);
      return { resumed: false };
    }
    if (hasAcceptedCardContinuation(run, card)) {
      this.clearDeliveryPending(runId, cardId);
      return { resumed: false };
    }
    if (card.deliveryPending === 'continue' || (!LIVE_STATUSES.has(run.status) && card.notify === 'always')) {
      return this.deliverContinueOutcome(run, card, deferContinue);
    }
    return this.deliverNoticeOutcome(run, card);
  }

  private deliverNoticeOutcome(
    run: RunRecord,
    card: SupervisorCard,
  ): { resumed: false; resumeRefusal?: undefined } {
    if (!LIVE_STATUSES.has(run.status) || run.stopping || (run.delegation?.role === 'worker' && run.delegation.destroy)) {
      this.clearDeliveryPending(run.id, card.id);
      return { resumed: false };
    }
    const noticeId = cardOutcomeNoticeId(run.id, card.id);
    if ((run.agentInputs ?? []).some((input) => input.id === noticeId)) {
      this.clearDeliveryPending(run.id, card.id);
      this.host.deliverConversationInput(run.id);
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
      text: this.context.store.redaction.redactText(formatCardOutcomeText(card)),
      createdAt: card.resolvedAt ?? new Date().toISOString(),
    };
    try {
      const currentInputs = this.context.store.getRun(run.id)?.agentInputs ?? run.agentInputs ?? [];
      if (!currentInputs.some((input) => input.id === noticeId)) {
        this.context.store.commitAgentInputs(run.id, [...currentInputs, notice]);
      }
    } catch (error) {
      if (error instanceof DelegationPolicyError && error.code === 'capacity_limit') return { resumed: false };
      throw error;
    }
    this.clearDeliveryPending(run.id, card.id);
    this.host.deliverConversationInput(run.id);
    return { resumed: false };
  }

  private deliverContinueOutcome(
    run: RunRecord,
    card: SupervisorCard,
    deferContinue: boolean,
  ): { resumed: boolean; resumeRefusal?: CardResumeRefusal | undefined } {
    if (run.status === 'cancelled') {
      this.clearDeliveryPending(run.id, card.id);
      return { resumed: false, resumeRefusal: 'cancelled' };
    }
    if (LIVE_STATUSES.has(run.status)) {
      return this.deliverNoticeOutcome(run, card);
    }
    const text = this.context.store.redaction.redactText(formatCardOutcomeText(card));
    const outcome = this.host.continueRun(run.id, { text }, deferContinue);
    if (outcome.ok) {
      this.clearDeliveryPending(run.id, card.id);
      return { resumed: true };
    }
    const latest = this.context.store.getRun(run.id);
    if (activeContinueRace(outcome.error, latest?.status)) {
      if (latest && LIVE_STATUSES.has(latest.status)) {
        return this.deliverNoticeOutcome(latest, card);
      }
    }
    if (latest?.status === 'cancelled') {
      this.clearDeliveryPending(run.id, card.id);
      return { resumed: false, resumeRefusal: 'cancelled' };
    }
    if (noSessionContinueRefusal(outcome.error)) {
      this.clearDeliveryPending(run.id, card.id);
      return { resumed: false, resumeRefusal: 'no_session' };
    }
    if (permanentUnavailableContinueRefusal(outcome.error, latest)) {
      this.clearDeliveryPending(run.id, card.id);
    }
    return { resumed: false, resumeRefusal: 'unavailable' };
  }
}
