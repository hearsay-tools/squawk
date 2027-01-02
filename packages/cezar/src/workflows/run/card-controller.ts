import { randomUUID } from 'node:crypto';
import {
  CARD_OPEN_LIMIT,
  cardPullRequestFromRecord,
  hasPendingCardDelivery,
  isOpenCardPhase,
  openCardCountOf,
  openCardsOf,
  pruneClosedCards,
  supervisorCardSchema,
  validateCardPolicy,
  type CardPullRequestIdentity,
  type DismissCardResponse,
  type SquawkActionAnswer,
  type SquawkActionClearRequest,
  type SquawkActionRequest,
  type SquawkActionSetRequest,
  type SubmitCardRequest,
  type SubmitCardResponse,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import {
  CardSubmitRefusalError,
  cardKind,
  type AnyCardKindDefinition,
  type CardCreateContext,
  type CardExecutionResult,
  type CardForgeServices,
  type CardRunContext,
  type CardStartTaskInput,
  type CardStartTaskResult,
  type CardSubmitOptions,
  type CardTaskServices,
  type NativeQuestionAnswerResult,
} from '../../core/card-kind-registry.ts';
import { isNativeQuestionCard, questionCardAskSeq } from '../../core/question-card.ts';
import { isAgentQuestionCard, recordQuestionAnswer } from './question-cards.ts';
import { isTaskActor, type TaskActor } from '../../core/task-actor-policy.ts';
import { RUN_IN_USE_ELSEWHERE } from '../../runs/run-claims-topic.ts';
import { stripDeliveryPending } from '../../runs/card-exits.ts';
import { redactPatch } from '../../runs/record-write-rules.ts';
import type { RunRecord } from '../../runs/store.ts';
import { supervisedRunsOf } from '../../runs/supervised.ts';
import { familyRecordIdOf, supervisorIdOf } from '../../runs/task-rights.ts';
import type { ActiveRun } from '../active-run.ts';
import type { ContinueRunOptions, ContinuationResult } from '../continuation-admission.ts';
import { claimRunFamily, familyOf } from './run-guards.ts';
import type { RunMemory } from './run-memory.ts';
import { toolSessionRefusal } from './squawk-tools.ts';
import type { RunModuleContext } from './types.ts';
import type { WaitEngine } from './wait-engine.ts';
import { isQuestionPending } from './human-waits.ts';
import { sendingMessage } from './pending-question-answer.ts';
import { canReconcileMessage, reconcileSubmittingAskQuestionCard, repairMessageAnswers } from './question-card-bridge.ts';
import { cardAttachmentRefusal } from './card-attachments.ts';
import {
  attachBlockingCardToBarrier,
  barrierReferencedCardIds,
  detachBlockingCardFromBarrier,
  openCardBarrierWait,
  reconcileCardBarrier,
} from './card-barrier.ts';
import { applyCardBarrierEffect, applyCardExit, writeCardExits } from './card-exit-apply.ts';
import {
  deliverCardOutcome as deliverCardOutcomeHelper,
  notifySupervisorOfWorkerCard as notifySupervisorOfWorkerCardHelper,
} from './card-delivery.ts';
import {
  CardActionError,
  LIVE_STATUSES,
  assertCardAsRead,
  cardOutcomeNoticeId,
  deliveryIntentFor,
  firstIssueText,
  keyNotice,
  followUpCard,
  isPlainRecord,
  laterTimestamp,
  reopenedCard,
  sameCardContent,
  supervisorCardNoticeId,
} from './card-helpers.ts';
import type { QuestionSettlement } from './question-settlement.ts';
import { demoteRecoveredNativeCards } from './saved-ask-conversion.ts';
import { restoreUnsavedAskCards } from './unsaved-ask-cards.ts';

export { CardActionError, cardOutcomeNoticeId, supervisorCardNoticeId };

export interface CardControllerHost {
  active: ReadonlyMap<string, ActiveRun>;
  waitEngine?: WaitEngine | undefined;
  forge?: CardForgeServices | undefined;
  createTask?: ((input: CardStartTaskInput, opts?: CardSubmitOptions) => Promise<CardStartTaskResult>) | undefined;
  deliverConversationInput(runId: string): void;
  continueRun(runId: string, opts: ContinueRunOptions, defer: boolean): ContinuationResult;
  /** A worker's question card notifies its parent with `--ask N` (`worker-questions.ts`). */
  routeWorkerQuestion?: ((runId: string) => void) | undefined;
  readonly questionSettlement: Pick<QuestionSettlement, 'accepted' | 'closed'>;
  /** A human answer restarts the automatic-wake budget (`WakeAdmission.resetBudgetForHumanAnswer`). */
  resetBudgetForHumanAnswer?: ((runId: string) => void) | undefined;
  /** Deliver a live native question card's answer directly through the runner seam (spec R5). */
  answerNativeQuestion?: ((runId: string, requestId: string, answer: string) => NativeQuestionAnswerResult) | undefined;
  /** Post-commit lifecycle cleanup after an immediate native question answer succeeds. */
  afterNativeQuestionAnswered?: ((runId: string) => void) | undefined;
  /** True when `runId` holds a live open runner session. */
  isLiveNativeSession?: ((runId: string) => boolean) | undefined;
}

function latestDecision(run: RunRecord, key: string | undefined): string | undefined {
  return run.cards?.filter(card => card.key === key && card.phase === 'submitted').at(-1)?.id;
}

function cardAttentionDeadline(matched: SupervisorCard | undefined, requested: string | undefined): string | undefined {
  if (!matched) return requested;
  if (!matched.attentionAfter || !requested) return undefined;
  return matched.attentionAfter < requested ? matched.attentionAfter : requested;
}

function runContextOf(run: RunRecord): CardRunContext {
  return {
    id: run.id,
    branch: run.branch,
    pullRequestUrl: run.pullRequestUrl,
    pullRequests: run.pullRequests,
    worktreePath: run.worktreePath,
  };
}

/** Who a submit or a dismiss names on the card it closes. */
function resolverOf(actor: TaskActor): 'parent' | 'operator' {
  return isTaskActor(actor) ? 'parent' : 'operator';
}

export class CardController {
  constructor(
    private readonly context: RunModuleContext,
    private readonly memory: RunMemory,
    private readonly host: CardControllerHost,
  ) {}

  private claimFamily(run: RunRecord): boolean {
    return claimRunFamily(this.context.store, run);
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
    const forge = opts?.forge ?? this.host.forge;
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
      ...(forge ? { forge } : {}),
      ...(this.host.answerNativeQuestion ? { answerNativeQuestion: this.host.answerNativeQuestion } : {}),
    };
  }

  private createContext(run: RunRecord, opts?: CardSubmitOptions): CardCreateContext {
    return {
      run: runContextOf(run),
      services: this.taskServices(opts),
    };
  }

  private persistCards(runId: string, cards: readonly SupervisorCard[]): RunRecord | undefined {
    const normalized = cards.length > 0 ? cards.map((card) => supervisorCardSchema.parse(card)) : undefined;
    return this.context.store.updateRun(runId, { cards: normalized });
  }

  /** Agent tool entry (`squawk_action set` / `clear`) for roots and workers. */
  async handleAction(
    runId: string,
    request: SquawkActionRequest,
    generation: string,
    signal?: AbortSignal,
  ): Promise<SquawkActionAnswer> {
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
      ? await this.handleSet(fresh, request, generation, signal)
      : this.handleClear(fresh, request);
  }

  private validateSetRequest(
    run: RunRecord,
    request: SquawkActionSetRequest,
  ):
    | { ok: true; kindDef: AnyCardKindDefinition; payload: Record<string, unknown>; key: string | undefined; blocking: boolean; notify: SupervisorCard['notify']; matched: SupervisorCard | undefined }
    | { ok: false; answer: SquawkActionAnswer } {
    const openCards = openCardsOf(run);
    const fail = (code: Extract<SquawkActionAnswer, { ok: false }>['code'], message: string) =>
      ({ ok: false as const, answer: { ok: false as const, code, message, open_cards: openCards } });
    const kindDef = cardKind(request.kind);
    if (!kindDef) return fail('unknown_card_kind', `Unknown card kind "${request.kind}".`);
    const parsedPayload = kindDef.inputSchema.safeParse(request.payload ?? {});
    if (!parsedPayload.success) {
      return fail('invalid_request', `Invalid card payload: ${firstIssueText(parsedPayload.error)}`);
    }
    if (!isPlainRecord(parsedPayload.data)) {
      return fail('invalid_request', 'Invalid card payload: schema output must be an object.');
    }
    const blocking = request.blocking ?? kindDef.defaultBlocking;
    const notify = request.notify ?? kindDef.defaultNotify;
    const policyCheck = validateCardPolicy({ blocking, notify }, kindDef);
    if (!policyCheck.ok) return fail(policyCheck.code, policyCheck.message);

    const key = kindDef.cardKey?.(parsedPayload.data) ?? request.key;
    const matched = key !== undefined
      ? (run.cards ?? []).find((card) => isOpenCardPhase(card.phase) && card.key === key)
      : undefined;
    if (matched?.phase === 'submitting') return fail('card_submitting', `Card "${matched.key}" is currently submitting and cannot be updated.`);
    if (matched && matched.kind !== kindDef.kind) return fail('invalid_request', `Key "${key}" belongs to kind "${matched.kind}", not "${kindDef.kind}".`);
    if (!matched && openCardCountOf(run) >= CARD_OPEN_LIMIT) return fail('cards_full', `At most ${CARD_OPEN_LIMIT} open supervisor cards are allowed per task.`);
    return { ok: true, kindDef, payload: parsedPayload.data as Record<string, unknown>, key, blocking, notify, matched };
  }

  private buildNextCard(
    run: RunRecord,
    request: SquawkActionSetRequest,
    validated: {
      kindDef: AnyCardKindDefinition;
      payload: Record<string, unknown>;
      key: string | undefined;
      blocking: boolean;
      notify: SupervisorCard['notify'];
      matched: SupervisorCard | undefined;
      pr?: CardPullRequestIdentity | undefined;
    },
  ): SupervisorCard {
    const { matched, kindDef, payload, key, blocking, notify, pr } = validated;
    if (matched) {
      const { context: _prevContext, attachments: _prevAttachments, pr: _prevPr, ...base } = matched;
      const next: SupervisorCard = {
        ...base,
        title: request.title,
        ...(request.context !== undefined ? { context: request.context } : {}),
        ...(request.attachments?.length ? { attachments: request.attachments } : {}),
        payload,
        blocking,
        notify,
        ...(pr ? { pr } : {}),
      };
      // The saved card is redacted, so the new one is compared as it would be saved.
      const asSaved = redactPatch({ cards: [next] }, (text) => this.context.store.redaction.redactText(text)).cards![0]!;
      return sameCardContent(asSaved, matched)
        ? { ...next, touchedAt: laterTimestamp(matched.touchedAt) }
        : { ...next, updatedAt: laterTimestamp(matched.updatedAt) };
    }
    const now = new Date().toISOString();
    return {
      id: randomUUID(),
      ...(key !== undefined ? { key } : {}),
      kind: kindDef.kind,
      authority: kindDef.authority,
      blocking,
      notify,
      phase: 'open',
      title: request.title,
      ...(request.context !== undefined ? { context: request.context } : {}),
      ...(request.attachments?.length ? { attachments: request.attachments } : {}),
      payload,
      ...(pr ? { pr } : {}),
      createdAt: now,
      updatedAt: now,
      createdByRunId: run.id,
    };
  }

  private async prepareSetCard(
    initialRun: RunRecord,
    request: SquawkActionSetRequest,
  ): Promise<
    | { ok: true; pr?: CardPullRequestIdentity | undefined; attentionAfter?: string | undefined }
    | { ok: false; answer: SquawkActionAnswer }
  > {
    const initial = this.validateSetRequest(initialRun, request);
    if (!initial.ok) return initial;

    if (request.attachments?.length) {
      const refused = await cardAttachmentRefusal(this.context.store, initialRun.id, request.attachments);
      if (refused) return { ok: false, answer: { ok: false, ...refused, open_cards: openCardsOf(initialRun) } };
    }
    const createCtx = this.createContext(initialRun);
    let attentionAfter: string | undefined;
    if (initial.kindDef.checkCreate) {
      const previous = initialRun.cards?.filter(card => card.kind === initial.kindDef.kind && card.key === initial.key && (card.phase === 'submitted' || card.phase === 'open'));
      const check = await initial.kindDef.checkCreate(initial.payload, { ...createCtx, previous });
      if (!check.ok) {
        return { ok: false, answer: { ok: false, code: check.code, message: check.message, open_cards: openCardsOf(initialRun) } };
      }
      attentionAfter = check.attentionAfter;
    }
    const pr = initial.kindDef.extractPr
      ? await initial.kindDef.extractPr(initial.payload, createCtx)
      : cardPullRequestFromRecord(initial.payload);

    return { ok: true, pr, attentionAfter };
  }

  private revalidateSetAfterPrepare(
    runId: string,
    request: SquawkActionSetRequest,
    generation: string,
    signal?: AbortSignal,
  ):
    | { ok: true; run: RunRecord; validated: Extract<ReturnType<CardController['validateSetRequest']>, { ok: true }> }
    | { ok: false; answer: SquawkActionAnswer } {
    const latest = this.context.store.getRun(runId);
    const active = this.host.active.get(runId);
    const refusal = toolSessionRefusal(latest, active, active, generation, signal, this.context.disposed());
    if (refusal || !latest) {
      return { ok: false, answer: { ok: false, code: 'unavailable', message: `Action tool unavailable (${refusal ?? 'run_missing'}).` } };
    }
    if (!this.claimFamily(latest)) {
      return { ok: false, answer: { ok: false, code: 'unavailable', message: RUN_IN_USE_ELSEWHERE } };
    }
    const revalidated = this.validateSetRequest(latest, request);
    if (!revalidated.ok) return revalidated;
    return { ok: true, run: latest, validated: revalidated };
  }

  private async handleSet(
    initialRun: RunRecord,
    request: SquawkActionSetRequest,
    generation: string,
    signal?: AbortSignal,
  ): Promise<SquawkActionAnswer> {
    const prepared = await this.prepareSetCard(initialRun, request);
    if (!prepared.ok) return prepared.answer;
    // Revalidate synchronously after the final await so concurrent set calls cannot bypass dedupeKey or the 4-card cap.
    const revalidated = this.revalidateSetAfterPrepare(initialRun.id, request, generation, signal);
    if (!revalidated.ok) return revalidated.answer;
    const { run, validated } = revalidated;
    // A decision made during the forge read can leave a retry card or an instruction not to ask again.
    if (validated.key && latestDecision(run, validated.key) !== latestDecision(initialRun, validated.key)) {
      return { ok: false, code: 'invalid_request', message: 'The card was submitted during the check. Read the decision before setting another card.', open_cards: openCardsOf(run) };
    }
    const { pr } = prepared;
    const { matched } = validated;
    const existingCards = run.cards ?? [];
    const baseCard = this.buildNextCard(run, request, { ...validated, pr });
    // A repeat may shorten the delay, but never postpone a decision or hide a visible card.
    baseCard.attentionAfter = cardAttentionDeadline(matched, prepared.attentionAfter);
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
    if (matched) this.appendCardEvent(run.id, 'card.updated', saved);
    else this.announceNewCard(run, saved);
    return {
      ok: true,
      action: 'set',
      card: saved,
      updated: Boolean(matched),
      ...keyNotice(request, saved),
      open_cards: openCardsOf(committed ?? { cards: updatedList }),
    };
  }

  private appendCardEvent(runId: string, type: 'card.created' | 'card.updated', { id, kind, title, key }: SupervisorCard): void {
    this.context.store.eventLog.appendEvent(runId, { type, cardId: id, kind, title, ...(key ? { key } : {}) });
  }

  private announceNewCard(run: RunRecord, card: SupervisorCard): void {
    this.appendCardEvent(run.id, 'card.created', card);
    this.notifySupervisorOfWorkerCard(run, card);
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
    if (isNativeQuestionCard(target) && this.host.isLiveNativeSession?.(run.id)) {
      return { ok: false, code: 'invalid_request', message: 'A live native question cannot be cleared; answer it instead.', open_cards: openCards };
    }
    const askSeq = questionCardAskSeq(target);
    if (askSeq !== undefined) this.host.questionSettlement.closed(run.id, askSeq, 'withdrawn');
    else applyCardExit(this.context.store, this.host.waitEngine, run.id, { cardId: target.id, exit: 'agent-clear' });
    const cleared = this.context.store.getRun(run.id) ?? run;
    return {
      ok: true,
      action: 'clear',
      card: cleared.cards?.find((card) => card.id === target.id) ?? target,
      open_cards: openCardsOf(cleared),
    };
  }

  private notifySupervisorOfWorkerCard(worker: RunRecord, card: SupervisorCard): void {
    notifySupervisorOfWorkerCardHelper(
      { store: this.context.store, deliverConversationInput: (id) => this.host.deliverConversationInput(id) },
      worker,
      card,
    );
  }

  /**
   * Submit a card (`POST /runs/:id/cards/:cardId/submit`). Caller already authorized the actor.
   * `submission.updatedAt` is the card as it was read: other content is refused with `card_changed`,
   * at entry and again after the kind's own reads.
   */
  async submitCard(
    runId: string,
    cardId: string,
    submission: SubmitCardRequest,
    actor: TaskActor,
    opts?: CardSubmitOptions,
  ): Promise<SubmitCardResponse> {
    await this.reconcileRunCards(runId);
    const initial = this.requireClaimedRun(runId);
    const card = this.requireCard(initial, cardId);
    this.assertCardSubmittable(card);
    assertCardAsRead(card, submission.updatedAt, runId, actor);
    const kindDef = cardKind(card.kind);
    if (!kindDef) throw new CardActionError(409, 'unknown_card_kind', `Card kind "${card.kind}" is not registered.`);

    const parsedInput = kindDef.inputSchema.safeParse(card.payload);
    if (!parsedInput.success) {
      throw new CardActionError(409, 'invalid_card_payload', 'Stored card payload is invalid.');
    }
    const parsedSubmit = kindDef.submitSchema.safeParse(submission.values ?? {});
    if (!parsedSubmit.success) {
      const issue = parsedSubmit.error.issues[0];
      throw new CardActionError(400, 'invalid_request', `Invalid submit values: ${issue?.message ?? 'validation failed'}`);
    }
    if (!isPlainRecord(parsedSubmit.data)) {
      throw new CardActionError(400, 'invalid_request', 'Invalid submit values: schema output must be an object.');
    }

    const submitToken = randomUUID();
    const now = new Date().toISOString();
    const createCtx = this.createContext(initial, opts);
    const effectiveTarget = kindDef.resolveEffectiveTarget
      ? await kindDef.resolveEffectiveTarget(parsedInput.data, parsedSubmit.data, createCtx)
      : undefined;
    const claimed = this.requireClaimedRun(runId);
    const currentCard = this.requireCard(claimed, cardId);
    this.assertCardSubmittable(currentCard);
    assertCardAsRead(currentCard, submission.updatedAt, runId, actor);

    this.addActiveSubmit(runId, cardId);
    try {
      const submittingCard = this.commitSubmitting(claimed, cardId, {
        submitToken,
        submitStartedAt: now,
        submittedValues: parsedSubmit.data as Record<string, unknown>,
        effectiveTarget,
      });

      const canProceed = () => {
        if (this.context.disposed()) return false;
        const latest = this.context.store.getRun(runId)?.cards?.find((entry) => entry.id === cardId);
        return latest?.phase === 'submitting' && latest.submitToken === submitToken;
      };

      let result: CardExecutionResult;
      try {
        result = await kindDef.execute({
          runId,
          run: runContextOf(claimed),
          card: submittingCard,
          input: parsedInput.data,
          submit: parsedSubmit.data,
          actor,
          submitToken,
          effectiveTarget,
          services: this.taskServices(opts),
          canProceed,
        });
      } catch (error) {
        return await this.recoverFailedExecution(runId, cardId, submitToken, submittingCard, kindDef, actor, error, opts);
      }

      this.ensureBlockingBarrier(runId, cardId, submitToken, submittingCard, result);
      const { card: submittedCard, runStatus } = this.commitSubmitted(runId, cardId, submitToken, actor, result);
      const askSeq = questionCardAskSeq(submittedCard);
      if (askSeq !== undefined) this.host.questionSettlement.accepted(runId, askSeq);
      recordQuestionAnswer(this.context.store, runId, submittedCard);
      if (result.immediateDelivery) return this.finishImmediateCard(runId, cardId, submittedCard, actor);
      return this.finishSubmittedCard(runId, cardId, submittedCard, runStatus, actor);
    } finally {
      this.removeActiveSubmit(runId, cardId);
    }
  }

  private ensureBlockingBarrier(
    runId: string,
    cardId: string,
    submitToken: string,
    card: SupervisorCard,
    result: CardExecutionResult,
  ): void {
    if (result.immediateDelivery || !card.blocking || !this.host.waitEngine) return;
    if (openCardBarrierWait(this.context.store.getRun(runId))?.cardIds.includes(cardId)) return;
    const attached = attachBlockingCardToBarrier(this.context.store, this.host.waitEngine, runId, undefined, cardId);
    if (attached.ok) return;
    this.revertSubmitting(runId, cardId, submitToken);
    throw new CardActionError(409, 'incompatible_state', attached.message);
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
    if (error instanceof CardSubmitRefusalError && !error.mutated) {
      this.revertSubmitting(runId, cardId, submitToken);
      throw new CardActionError(error.status, error.code, error.message);
    }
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

  private finishImmediateCard(
    runId: string,
    cardId: string,
    submittedCard: SupervisorCard,
    actor: TaskActor,
  ): SubmitCardResponse {
    if (actor.kind === 'operator' && isAgentQuestionCard(submittedCard)) this.host.resetBudgetForHumanAnswer?.(runId);
    if (submittedCard.blocking && this.host.waitEngine) {
      applyCardBarrierEffect(this.context.store, this.host.waitEngine, runId, 'submit-delivered', submittedCard);
    }
    this.host.afterNativeQuestionAnswered?.(runId);
    const latest = this.context.store.getRun(runId)?.cards?.find((entry) => entry.id === cardId) ?? submittedCard;
    return { submitted: true, card: latest, resumed: true };
  }

  private finishSubmittedCard(
    runId: string,
    cardId: string,
    submittedCard: SupervisorCard,
    runStatus: RunRecord['status'],
    actor: TaskActor,
  ): SubmitCardResponse {
    // An operator's answer to a question is a human answer: it restarts the wake budget, as on every
    // human answer path (spec R3). A parent's submission does not.
    if (actor.kind === 'operator' && isAgentQuestionCard(submittedCard)) this.host.resetBudgetForHumanAnswer?.(runId);
    if (submittedCard.blocking) {
      const barrier = this.host.waitEngine
        ? applyCardBarrierEffect(this.context.store, this.host.waitEngine, runId, 'submit', submittedCard)
        : { barrierResolved: false };
      const latestRun = this.context.store.getRun(runId);
      const latest = latestRun?.cards?.find((entry) => entry.id === cardId) ?? submittedCard;
      return {
        submitted: true,
        card: latest,
        resumed: barrier.barrierResolved && !isQuestionPending(latestRun),
      };
    }
    if (cardKind(submittedCard.kind)?.agentOutcome?.(submittedCard) === null) return { submitted: true, card: submittedCard, resumed: false };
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
    const [dismissed] = writeCardExits(this.context.store, runId, [{ cardId, exit: 'dismiss', resolvedBy: resolverOf(actor) }]);
    return { dismissed: true, card: dismissed ?? card };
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
      (card) => (card.phase === 'submitted' || card.phase === 'cleared')
        && card.deliveryPending !== undefined
        && !this.isSubmitActiveInProcess(run.id, card.id),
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

  /** Detach externally auto-cleared blocking cards from the live `kind: 'card'` barrier wait. */
  reconcileAutoClearedCards(runId: string, clearedBlockingIds: readonly string[]): void {
    if (this.context.disposed() || !this.host.waitEngine || clearedBlockingIds.length === 0) return;
    for (const cardId of clearedBlockingIds) {
      detachBlockingCardFromBarrier(this.context.store, this.host.waitEngine, runId, cardId);
    }
  }

  /** Reconcile stale `submitting` cards, open barriers, missing worker notices, and pending deliveries under family claim. */
  async reconcileRunCards(runId: string): Promise<void> {
    const run = this.context.store.getRun(runId);
    if (!run || run.archived) return;
    if (this.context.store.unavailable || (!run.cards?.length && !openCardBarrierWait(run))) return;
    if (!this.claimFamily(run)) return;

    repairMessageAnswers(this.context.store, runId);
    const staleSubmitting = (run.cards ?? []).filter(
      (card) => card.phase === 'submitting' && !this.holdsSubmit(run, card),
    );
    for (const card of staleSubmitting) {
      await this.reconcileOneSubmittingCard(runId, card);
    }
    if (this.host.waitEngine) {
      if (!this.host.isLiveNativeSession?.(runId)) {
        demoteRecoveredNativeCards(this.context.store, this.host.waitEngine, runId);
      }
      restoreUnsavedAskCards(this.context.store, runId);
      reconcileCardBarrier(this.context.store, this.host.waitEngine, runId);
    }
    this.restoreCardNotices(runId);
    this.reconcilePendingDeliveries(runId);
  }

  private restoreCardNotices(runId: string): void {
    const fresh = this.context.store.getRun(runId);
    if (fresh && !fresh.archived && supervisorIdOf(fresh)) {
      for (const card of fresh.cards ?? []) {
        if (card.phase === 'open' && questionCardAskSeq(card) === undefined) this.notifySupervisorOfWorkerCard(fresh, card);
      }
      this.host.routeWorkerQuestion?.(runId);
    }
  }

  private holdsSubmit(run: RunRecord, card: SupervisorCard): boolean {
    if (this.isSubmitActiveInProcess(run.id, card.id)) return true;
    if (!card.submittedValues?.messageBinding) return false;
    return sendingMessage(card.submitToken) || !canReconcileMessage(run);
  }

  private reconcileStaleSubmittingSync(runId: string): void {
    const initial = this.context.store.getRun(runId);
    if (!initial?.cards?.length) return;
    if (this.context.store.unavailable) return;
    repairMessageAnswers(this.context.store, runId);
    for (const card of initial.cards) {
      if (card.phase === 'submitting' && !this.holdsSubmit(initial, card) && questionCardAskSeq(card) !== undefined) {
        reconcileSubmittingAskQuestionCard(this.context.store, this.host.waitEngine, runId, card);
      }
    }
    const run = this.context.store.getRun(runId);
    if (!run || !run.cards?.length) return;
    let changed = false;
    const nextCards = run.cards.map((card) => {
      if (card.phase !== 'submitting' || this.holdsSubmit(run, card)) return card;
      const def = cardKind(card.kind);
      if (def?.reconcileSubmitting) return card;
      changed = true;
      return reopenedCard(card);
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
      if (questionCardAskSeq(current) !== undefined
        && reconcileSubmittingAskQuestionCard(this.context.store, this.host.waitEngine, runId, current)) {
        return;
      }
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
        .filter((card) => (card.phase === 'submitted' || card.phase === 'cleared')
          && card.deliveryPending !== undefined
          && !this.isSubmitActiveInProcess(runId, card.id))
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
    // Keep card.pr as the pre-submit identity while submitting (effectiveTarget carries any edited target for summary/reconcile).
    const submitting: SupervisorCard = {
      ...card,
      phase: 'submitting',
      submitToken: claim.submitToken,
      submitStartedAt: claim.submitStartedAt,
      submittedValues: claim.submittedValues,
      ...(claim.effectiveTarget !== undefined ? { effectiveTarget: claim.effectiveTarget } : {}),
    };
    const nextCards = (current.cards ?? []).map((entry) => (entry.id === cardId ? submitting : entry));
    const committed = this.persistCards(run.id, nextCards);
    return committed?.cards?.find((entry) => entry.id === cardId) ?? submitting;
  }

  private revertSubmitting(runId: string, cardId: string, expectedToken?: string): void {
    const run = this.context.store.getRun(runId);
    if (!run || !run.cards?.length) return;
    const card = run.cards.find((entry) => entry.id === cardId);
    if (!card || card.phase !== 'submitting') return;
    if (expectedToken !== undefined && card.submitToken !== expectedToken) return;
    this.persistCards(runId, run.cards.map((entry) => (entry.id === cardId ? reopenedCard(card) : entry)));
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
    let followUp: SupervisorCard | undefined;
    const [submitted] = writeCardExits(this.context.store, runId, [{
      cardId,
      exit: result.immediateDelivery ? 'submit-delivered' : 'submit',
      resolvedBy: resolverOf(actor),
      outcomeSummary: result.outcomeSummary,
      outcomeData: result.outcomeData,
      deliveryPending: card.blocking || result.skipDelivery ? undefined : deliveryIntentFor(card, run.status),
      pr: cardPullRequestFromRecord(card.effectiveTarget),
      followUp: (closed) => (followUp = followUpCard(closed, result)),
    }]);
    if (followUp) this.announceNewCard(run, followUp);
    return { card: submitted ?? card, runStatus: (this.context.store.getRun(runId) ?? run).status };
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

  private deliverCardOutcome(runId: string, cardId: string, deferContinue: boolean) {
    return deliverCardOutcomeHelper(
      {
        store: this.context.store,
        deliverConversationInput: (id) => this.host.deliverConversationInput(id),
        continueRun: (id, opts, defer) => this.host.continueRun(id, opts, defer),
        clearDeliveryPending: (id, cid) => this.clearDeliveryPending(id, cid),
      },
      runId,
      cardId,
      deferContinue,
    );
  }
}
