import { randomUUID } from 'node:crypto';
import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import {
  CARD_LIMITS,
  CARD_OPEN_LIMIT,
  CARD_RECENT_CLOSED_LIMIT,
  isCardOpen,
  projectOpenCards,
  toSupervisorCardSummary,
  type CardDeliveryPending,
  type CardDismissResponse,
  type CardSubmitResponse,
  type SquawkActionAnswer,
  type SquawkActionErrorCode,
  type SquawkActionRequest,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import { pullRequestUrlParts } from '@open-mercato/cezar-contract/pull-request-urls';
import { enqueueAgentInput } from '../../core/agent-input-queue.ts';
import { cardKind, validateCardPolicy, type CardKindDefinition } from '../../core/card-kind-registry.ts';
import type { TaskActor } from '../../core/task-actor-policy.ts';
import { INBOX_LIMIT, uuidFrom } from '../../core/uuid-from.ts';
import { redactSupervisorCard } from '../../runs/record-write-rules.ts';
import { finishing, historyDeleting, supervisorIdOf } from '../../runs/task-rights.ts';
import type { RunRecord } from '../../runs/store.ts';
import type { ActiveRun } from '../active-run.ts';
import { familyOf, historyDeletionPending, rootFinishRequested } from './run-guards.ts';
import type { RunMemory } from './run-memory.ts';
import { toolSessionRefusal } from './squawk-tools.ts';
import type { RunModuleContext } from './types.ts';

const LIVE_STATUSES = new Set(['queued', 'running', 'waiting']);
const CONTINUABLE_STATUSES = new Set(['done', 'review', 'failed']);

export interface CardControllerHost {
  active: ReadonlyMap<string, ActiveRun>;
  deliverConversationInput(runId: string): void;
  continueRun(runId: string, opts: { text: string }, defer?: boolean): { ok: boolean; error?: string };
}

export type CardRouteResult<T> =
  | { status: 200; body: T }
  | { status: 400 | 404 | 409; body: { error: string; code?: string } };

export type CardContinueOp = (
  runId: string,
  text: string,
  cardId?: string,
) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };

/** Deterministic notice ID for worker-to-parent card creation notices (spec Case Tables 1a/1b). */
export function workerCardNoticeId(workerRunId: string, cardId: string): string {
  return uuidFrom(`supervisor-card:${workerRunId}:${cardId}`);
}

/** Deterministic notice ID for post-submit card outcome lifecycle notices. */
export function cardOutcomeNoticeId(runId: string, cardId: string, submitToken: string): string {
  return uuidFrom(`supervisor-card-outcome:${runId}:${cardId}:${submitToken}`);
}

/**
 * Bound closed cards to `CARD_RECENT_CLOSED_LIMIT` (16) by resolution time, always keeping all
 * open/submitting cards and exempting any closed card holding `deliveryPending` or a barrier `waitId`.
 */
export function retainCards(cards: readonly SupervisorCard[]): SupervisorCard[] {
  const closedPrunable: SupervisorCard[] = [];
  for (const card of cards) {
    if (!isCardOpen(card) && card.deliveryPending === undefined && card.waitId === undefined) {
      closedPrunable.push(card);
    }
  }
  if (closedPrunable.length <= CARD_RECENT_CLOSED_LIMIT) return [...cards];
  const byResolvedOldestFirst = [...closedPrunable].sort((a, b) =>
    (a.resolvedAt ?? a.updatedAt).localeCompare(b.resolvedAt ?? b.updatedAt));
  const dropCount = closedPrunable.length - CARD_RECENT_CLOSED_LIMIT;
  const dropped = new Set(byResolvedOldestFirst.slice(0, dropCount));
  return cards.filter((card) => !dropped.has(card));
}

function formatZodIssue(error: { issues?: ReadonlyArray<{ path?: readonly PropertyKey[]; message?: string }> }): string {
  const first = error.issues?.[0];
  if (!first) return 'Invalid card payload.';
  const path = first.path?.length ? `${first.path.map(String).join('.')}: ` : '';
  return `${path}${first.message ?? 'invalid value'}`.slice(0, CARD_LIMITS.message);
}

function formatWorkerCardNoticeText(workerId: string, card: SupervisorCard): string {
  const lines = [
    `Squawk notice: your worker ${workerId} opened a ${card.kind} card (${card.id}): "${card.title}".`,
    `Authority: ${card.authority}. Policy: blocking=${card.blocking}, notify=${card.notify}.`,
  ];
  if (card.context) {
    const excerpt = card.context.length > 500 ? `${card.context.slice(0, 499)}…` : card.context;
    lines.push(`Context: ${excerpt}`);
  }
  return lines.join('\n');
}

function formatCardOutcomeText(card: SupervisorCard): string {
  const who = card.resolvedBy === 'parent' ? 'Your supervisor' : 'The operator';
  const lines = [
    `Squawk card completed: "${card.title}" (${card.kind}, id ${card.id}).`,
    `${who} submitted this card.`,
  ];
  if (card.outcomeSummary) lines.push(`Outcome: ${card.outcomeSummary}`);
  return lines.join('\n');
}

function deriveCardPr(kind: string, payload: Record<string, unknown>) {
  if (kind === 'manual' && typeof payload.url === 'string') {
    return pullRequestUrlParts(payload.url);
  }
  return undefined;
}

function phaseConflict(phase: SupervisorCard['phase']): { status: 409; body: { code: string; error: string } } {
  if (phase === 'submitting') return { status: 409, body: { code: 'card_already_submitting', error: 'Card submission is already in progress' } };
  if (phase === 'submitted') return { status: 409, body: { code: 'card_already_submitted', error: 'Card has already been submitted' } };
  return { status: 409, body: { code: 'card_not_open', error: `Card is already ${phase}` } };
}

function isContinueActiveRace(error: string | undefined, latestStatus: RunRecord['status'] | undefined): boolean {
  if (latestStatus && LIVE_STATUSES.has(latestStatus)) return true;
  if (!error) return false;
  return error === 'run is still active' || /^cannot continue a (?:running|queued|waiting) run$/i.test(error);
}

function isNoSessionRefusal(error: string | undefined): boolean {
  return error === 'no agent session to resume';
}

export class CardController {
  constructor(
    private readonly context: RunModuleContext,
    private readonly host: CardControllerHost,
    private readonly memory: RunMemory,
  ) {}

  /** Trigger pending card outcome delivery when a run's inbox drains or its status settles. */
  onRunUpdated(run: RunRecord): void {
    if (this.context.disposed() || run.archived || !run.cards?.length) return;
    if (this.memory.read(run.id, 'deliveryReconcileInFlight')) return;
    const activeSet = this.memory.read(run.id, 'activeCardSubmits');
    const hasPending = run.cards.some(
      (card) => card.phase === 'submitted' && card.deliveryPending !== undefined && !activeSet?.has(card.id),
    );
    if (!hasPending) return;
    const undelivered = (run.agentInputs ?? []).filter((entry) => !entry.deliveredAt).length;
    if (undelivered >= INBOX_LIMIT && LIVE_STATUSES.has(run.status) && !run.stopping) return;
    this.memory.write(run.id, 'deliveryReconcileInFlight', true);
    queueMicrotask(() => {
      void this.drainPendingDeliveriesLocked(run.id).finally(() => {
        this.memory.write(run.id, 'deliveryReconcileInFlight', undefined);
      });
    });
  }

  /** Reconcile stale `submitting` cards, missed worker notices, and pending deliveries after restart or adoption. */
  async reconcilePendingCards(familyRootId?: string): Promise<void> {
    if (this.context.disposed()) return;
    const candidateIds = this.context.store.queries.listRunsNeedingCardReconcile();
    for (const runId of candidateIds) {
      if (this.context.disposed()) return;
      const run = this.context.store.getRun(runId);
      if (!run || run.archived || !run.cards?.length) continue;
      if (familyRootId !== undefined && familyOf(run) !== familyRootId) continue;
      await this.reconcileRunCards(runId, undefined, true);
    }
  }

  /** Reconcile stale `submitting` cards, missed worker notices, and pending post-submit delivery for one unarchived run. */
  async reconcileRunCards(runId: string, continueOp?: CardContinueOp, deferContinue = false): Promise<void> {
    const run = this.context.store.getRun(runId);
    if (!run || run.archived || !run.cards?.length) return;
    if (!this.needsCardReconcile(run)) return;
    if (this.claimFamilyRefusal(run)) return;
    if (this.memory.read(runId, 'deliveryReconcileInFlight')) return;

    this.memory.write(runId, 'deliveryReconcileInFlight', true);
    try {
      this.reconcileStaleSubmittingSync(runId);
      this.reconcileWorkerCardNotices(runId);
      await this.drainPendingDeliveriesLocked(runId, continueOp, deferContinue);
    } finally {
      this.memory.write(runId, 'deliveryReconcileInFlight', undefined);
    }
  }

  private needsCardReconcile(run: RunRecord): boolean {
    const cards = run.cards ?? [];
    const activeSet = this.memory.read(run.id, 'activeCardSubmits');
    return cards.some((card) =>
      (card.phase === 'submitting' && !activeSet?.has(card.id))
      || (card.phase === 'submitted' && card.deliveryPending !== undefined)
      || (run.delegation?.role === 'worker' && card.phase === 'open'));
  }

  private reconcileWorkerCardNotices(runId: string): void {
    const run = this.context.store.getRun(runId);
    if (!run || run.archived || run.delegation?.role !== 'worker' || !run.cards?.length) return;
    for (const card of run.cards) {
      if (card.phase === 'open') this.deliverWorkerCreatedNotice(run, card);
    }
  }

  /** Deliver any persisted `deliveryPending` card intents on an unarchived run under family claim. */
  async reconcilePendingDeliveries(runId: string, continueOp?: CardContinueOp, deferContinue = false): Promise<void> {
    if (this.context.disposed() || this.memory.read(runId, 'deliveryReconcileInFlight')) return;
    this.memory.write(runId, 'deliveryReconcileInFlight', true);
    try {
      await this.drainPendingDeliveriesLocked(runId, continueOp, deferContinue);
    } finally {
      this.memory.write(runId, 'deliveryReconcileInFlight', undefined);
    }
  }

  private async drainPendingDeliveriesLocked(runId: string, continueOp?: CardContinueOp, deferContinue = false): Promise<void> {
    if (this.context.disposed()) return;
    const run = this.context.store.getRun(runId);
    if (!run || run.archived || !run.cards?.length) return;
    const activeSet = this.memory.read(runId, 'activeCardSubmits');
    const pending = run.cards.filter(
      (card) => card.phase === 'submitted' && card.deliveryPending !== undefined && !activeSet?.has(card.id),
    );
    if (pending.length === 0) return;
    if (this.claimFamilyRefusal(run)) return;
    for (const card of pending) {
      const current = this.context.store.getRun(runId);
      if (!current || current.archived) break;
      await this.deliverAfterSubmit(runId, card, current.status, card.submitToken ?? card.id, continueOp, deferContinue);
    }
  }

  /** Synchronously revert any `submitting` card not held by an active in-process guard back to `open`. */
  private reconcileStaleSubmittingSync(runId: string, allowCardId?: string): void {
    const run = this.context.store.getRun(runId);
    if (!run || run.archived || !run.cards?.length) return;
    const activeSet = this.memory.read(runId, 'activeCardSubmits');
    const isStale = (card: SupervisorCard) =>
      card.phase === 'submitting' && (card.id === allowCardId || !activeSet?.has(card.id));
    if (!run.cards.some(isStale)) return;
    if (this.claimFamilyRefusal(run)) return;
    const now = new Date().toISOString();
    const nextCards = run.cards.map((card) => {
      if (!isStale(card)) return card;
      const { submitToken: _t, submitStartedAt: _s, submittedValues: _v, effectiveTarget: _e, ...rest } = card;
      return { ...rest, phase: 'open' as const, updatedAt: now };
    });
    this.context.store.updateRun(runId, { cards: nextCards });
  }

  private redactCard(card: SupervisorCard): SupervisorCard {
    return redactSupervisorCard(card, (text) => this.context.store.redaction.redactText(text));
  }

  /** Handle one `squawk_action` tool call from a live agent session. */
  handleAction(runId: string, generation: string, request: SquawkActionRequest, signal?: AbortSignal): SquawkActionAnswer {
    const run = this.context.store.getRun(runId);
    const active = this.host.active.get(runId);
    const refusal = toolSessionRefusal(run, active, active, generation, signal, this.context.disposed());
    if (refusal) {
      return this.fail(refusal, `Cannot run squawk_action: ${refusal}.`, run);
    }
    if (historyDeletionPending(this.context.store, runId)) {
      return this.fail('history_deleting', 'History deletion is pending for this task.', run);
    }
    if (rootFinishRequested(this.context.store, runId)) {
      return this.fail('root_finish_pending', 'Parent finish is pending.', run);
    }
    const writeRefusal = this.claimFamilyRefusal(run!);
    if (writeRefusal) {
      return this.fail('persistence', writeRefusal, run);
    }
    this.reconcileStaleSubmittingSync(runId);
    return request.action === 'set'
      ? this.handleSet(runId, request)
      : this.handleClear(runId, request);
  }

  private loadClaimedRun(runId: string): { run: RunRecord } | { status: 404 | 409; body: { error: string } } {
    const run = this.context.store.getRun(runId);
    if (!run) return { status: 404, body: { error: 'not found' } };
    const claimError = this.claimFamilyRefusal(run);
    if (claimError) return { status: 409, body: { error: claimError } };
    return { run };
  }

  private targetStateRefusal(run: RunRecord, action: 'submit' | 'dismiss'): { status: 409; body: { code: string; error: string } } | undefined {
    const destroy = run.delegation?.role === 'worker' ? run.delegation.destroy : undefined;
    if (destroy || run.stopping || historyDeletionPending(this.context.store, run.id)) {
      return { status: 409, body: { code: 'incompatible_state', error: `Task cannot ${action} cards while stopping, destroying, or deleting history` } };
    }
    return undefined;
  }

  /** Dismiss an open non-blocking card (`POST /runs/:id/cards/:cardId/dismiss`). */
  dismissCard(runId: string, cardId: string, actor: TaskActor): CardRouteResult<CardDismissResponse> {
    const loaded = this.loadClaimedRun(runId);
    if ('status' in loaded) return loaded;
    const stateRefusal = this.targetStateRefusal(loaded.run, 'dismiss');
    if (stateRefusal) return stateRefusal;
    this.reconcileStaleSubmittingSync(runId);
    const run = this.context.store.getRun(runId);
    if (!run) return { status: 404, body: { error: 'not found' } };

    const cards = run.cards ?? [];
    const index = cards.findIndex((entry) => entry.id === cardId);
    if (index < 0) return { status: 404, body: { error: 'card not found' } };
    const card = cards[index]!;
    if (card.phase !== 'open') return phaseConflict(card.phase);
    if (card.blocking) {
      return { status: 409, body: { code: 'blocking_card_cannot_dismiss', error: 'Blocking cards cannot be dismissed' } };
    }

    const now = new Date().toISOString();
    const resolvedBy = actor.kind === 'operator' ? 'operator' as const : 'parent' as const;
    const dismissed = this.redactCard({
      ...card,
      phase: 'dismissed',
      resolvedAt: now,
      resolvedBy,
      updatedAt: now,
    });
    const nextCards = retainCards(cards.map((entry, idx) => (idx === index ? dismissed : entry)));
    this.context.store.updateRun(runId, { cards: nextCards });
    this.context.store.eventLog.appendEvent(runId, {
      type: 'card.dismissed',
      cardId: dismissed.id,
      kind: dismissed.kind,
      title: dismissed.title,
      resolvedBy,
      card: dismissed,
    });
    return { status: 200, body: { dismissed: true, card: dismissed } };
  }

  /** Submit an open card (`POST /runs/:id/cards/:cardId/submit`). */
  async submitCard(
    runId: string,
    cardId: string,
    rawValues: Record<string, unknown> | undefined,
    actor: TaskActor,
    continueOp?: CardContinueOp,
  ): Promise<CardRouteResult<CardSubmitResponse>> {
    const loaded = this.loadClaimedRun(runId);
    if ('status' in loaded) return loaded;
    const stateRefusal = this.targetStateRefusal(loaded.run, 'submit');
    if (stateRefusal) return stateRefusal;

    const activeSet = this.memory.read(runId, 'activeCardSubmits');
    if (activeSet?.has(cardId)) {
      return { status: 409, body: { code: 'card_already_submitting', error: 'Card submission is already in progress' } };
    }
    if (!this.context.store.runPins.pin(runId, 'maintenance')) {
      return { status: 409, body: { error: this.context.store.claims.writeRefusal(runId) ?? 'Run is not writable' } };
    }
    const nextActive = activeSet ?? new Set<string>();
    nextActive.add(cardId);
    if (!activeSet) this.memory.write(runId, 'activeCardSubmits', nextActive);
    try {
      this.reconcileStaleSubmittingSync(runId, cardId);
      return await this.runSubmit(runId, cardId, rawValues, actor, continueOp);
    } finally {
      const held = this.memory.read(runId, 'activeCardSubmits');
      held?.delete(cardId);
      if (!held || held.size === 0) {
        this.memory.write(runId, 'activeCardSubmits', undefined);
        this.context.store.runPins.unpin(runId, 'maintenance');
      }
    }
  }

  private async runSubmit(
    runId: string,
    cardId: string,
    rawValues: Record<string, unknown> | undefined,
    actor: TaskActor,
    continueOp?: CardContinueOp,
  ): Promise<CardRouteResult<CardSubmitResponse>> {
    const prepared = this.prepareSubmit(runId, cardId, rawValues);
    if (!prepared.ok) return prepared.result;
    const { submittingCard, definition, parsedInput, parsedValues, submitToken } = prepared;

    let execution;
    try {
      execution = await definition.execute({
        run: this.context.store.getRun(runId) ?? prepared.run,
        card: submittingCard,
        input: parsedInput,
        values: parsedValues,
        actor,
        submitToken,
      });
    } catch (error) {
      this.revertSubmittingCard(runId, cardId, submitToken);
      const message = error instanceof Error ? error.message : 'Card execution failed';
      return { status: 409, body: { code: 'card_execution_failed', error: message.slice(0, CARD_LIMITS.message) } };
    }

    const committed = this.commitSubmittedCard(runId, cardId, submitToken, actor, execution);
    if ('status' in committed) return committed;
    return await this.deliverAfterSubmit(runId, committed.card, committed.statusBeforeDelivery, submitToken, continueOp);
  }

  private prepareSubmit(runId: string, cardId: string, rawValues: Record<string, unknown> | undefined):
    | { ok: false; result: { status: 400 | 404 | 409; body: { error: string; code?: string } } }
    | { ok: true; run: RunRecord; submittingCard: SupervisorCard; definition: CardKindDefinition<any, any>; parsedInput: unknown; parsedValues: unknown; submitToken: string } {
    const run = this.context.store.getRun(runId);
    if (!run) return { ok: false, result: { status: 404, body: { error: 'not found' } } };
    const cards = run.cards ?? [];
    const index = cards.findIndex((entry) => entry.id === cardId);
    if (index < 0) return { ok: false, result: { status: 404, body: { error: 'card not found' } } };
    const card = cards[index]!;
    if (card.phase !== 'open') return { ok: false, result: phaseConflict(card.phase) };

    const definition = cardKind(card.kind);
    if (!definition) {
      return { ok: false, result: { status: 409, body: { code: 'unknown_kind', error: `Unknown card kind '${card.kind}'` } } };
    }
    const parsedInput = definition.inputSchema.safeParse(card.payload);
    if (!parsedInput.success) {
      return { ok: false, result: { status: 409, body: { code: 'invalid_payload', error: formatZodIssue(parsedInput.error) } } };
    }
    const parsedValues = definition.submitSchema.safeParse(rawValues ?? {});
    if (!parsedValues.success) {
      return { ok: false, result: { status: 400, body: { code: 'invalid_values', error: formatZodIssue(parsedValues.error) } } };
    }

    const now = new Date().toISOString();
    const submitToken = randomUUID();
    const submittingCard: SupervisorCard = {
      ...card,
      phase: 'submitting',
      submitToken,
      submitStartedAt: now,
      submittedValues: parsedValues.data as Record<string, unknown>,
      updatedAt: now,
    };
    const nextCards = cards.map((entry, idx) => (idx === index ? submittingCard : entry));
    this.context.store.updateRun(runId, { cards: nextCards });
    return { ok: true, run, submittingCard, definition, parsedInput: parsedInput.data, parsedValues: parsedValues.data, submitToken };
  }

  private revertSubmittingCard(runId: string, cardId: string, submitToken: string): void {
    const latest = this.context.store.getRun(runId);
    if (!latest?.cards || this.claimFamilyRefusal(latest)) return;
    const index = latest.cards.findIndex((entry) => entry.id === cardId);
    if (index < 0) return;
    const current = latest.cards[index]!;
    if (current.phase !== 'submitting' || current.submitToken !== submitToken) return;
    const { submitToken: _t, submitStartedAt: _s, submittedValues: _v, ...rest } = current;
    const reverted: SupervisorCard = { ...rest, phase: 'open', updatedAt: new Date().toISOString() };
    this.context.store.updateRun(runId, {
      cards: latest.cards.map((entry, idx) => (idx === index ? reverted : entry)),
    });
  }

  private commitSubmittedCard(
    runId: string,
    cardId: string,
    submitToken: string,
    actor: TaskActor,
    execution: { outcomeSummary: string; outcomeData?: Record<string, unknown> | undefined },
  ): { card: SupervisorCard; statusBeforeDelivery: RunRecord['status'] } | { status: 409; body: { error: string; code?: string } } {
    const latest = this.context.store.getRun(runId);
    if (!latest) return { status: 409, body: { error: 'Run no longer exists' } };
    const claimError = this.claimFamilyRefusal(latest);
    if (claimError) return { status: 409, body: { error: claimError } };

    const cards = latest.cards ?? [];
    const index = cards.findIndex((entry) => entry.id === cardId);
    const current = index >= 0 ? cards[index] : undefined;
    if (!current || current.phase !== 'submitting' || current.submitToken !== submitToken) {
      return { status: 409, body: { code: 'card_state_changed', error: 'Card state changed during submission' } };
    }

    const now = new Date().toISOString();
    const resolvedBy = actor.kind === 'operator' ? 'operator' as const : 'parent' as const;
    const deliveryPending = this.plannedDelivery(current.notify, latest.status);
    const submitted = this.redactCard({
      ...current,
      phase: 'submitted',
      resolvedAt: now,
      resolvedBy,
      updatedAt: now,
      outcomeSummary: execution.outcomeSummary.slice(0, CARD_LIMITS.outcomeSummary),
      ...(execution.outcomeData !== undefined ? { outcomeData: execution.outcomeData } : {}),
      ...(deliveryPending !== undefined ? { deliveryPending } : {}),
    });
    const nextCards = retainCards(cards.map((entry, idx) => (idx === index ? submitted : entry)));
    this.context.store.updateRun(runId, { cards: nextCards });
    this.context.store.eventLog.appendEvent(runId, {
      type: 'card.submitted',
      cardId: submitted.id,
      kind: submitted.kind,
      title: submitted.title,
      resolvedBy,
      outcomeSummary: submitted.outcomeSummary,
      card: submitted,
    });
    return { card: submitted, statusBeforeDelivery: latest.status };
  }

  private plannedDelivery(notify: SupervisorCard['notify'], status: RunRecord['status']): CardDeliveryPending | undefined {
    if (notify === 'never') return undefined;
    if (LIVE_STATUSES.has(status)) return 'notify';
    if (notify === 'always' && CONTINUABLE_STATUSES.has(status)) return 'continue';
    return undefined;
  }

  private async deliverAfterSubmit(
    runId: string,
    card: SupervisorCard,
    statusBeforeDelivery: RunRecord['status'],
    submitToken: string,
    continueOp?: CardContinueOp,
    deferContinue = false,
  ): Promise<CardRouteResult<CardSubmitResponse>> {
    if (card.notify === 'always' && statusBeforeDelivery === 'cancelled') {
      const cleared = this.updateDeliveryPending(runId, card.id, undefined) ?? card;
      return { status: 200, body: { submitted: true, card: cleared, resumed: false, resumeRefusal: 'cancelled' } };
    }
    if (card.deliveryPending === 'notify') {
      const delivery = this.deliverOutcomeNotice(runId, card, submitToken);
      if (delivery === 'inbox_full') {
        return { status: 200, body: { submitted: true, card, ...(card.notify === 'always' ? { resumed: false } : {}) } };
      }
      if (delivery === 'terminal' && card.notify === 'always') {
        const latestStatus = this.context.store.getRun(runId)?.status;
        if (latestStatus && CONTINUABLE_STATUSES.has(latestStatus)) {
          const switched = this.updateDeliveryPending(runId, card.id, 'continue') ?? card;
          return await this.deliverContinue(runId, switched, submitToken, continueOp, deferContinue);
        }
      }
      const cleared = this.updateDeliveryPending(runId, card.id, undefined) ?? card;
      return {
        status: 200,
        body: { submitted: true, card: cleared, ...(card.notify === 'always' ? { resumed: false } : {}) },
      };
    }
    if (card.deliveryPending === 'continue') {
      return await this.deliverContinue(runId, card, submitToken, continueOp, deferContinue);
    }
    return { status: 200, body: { submitted: true, card } };
  }

  private async deliverContinue(
    runId: string,
    card: SupervisorCard,
    submitToken: string,
    continueOp?: CardContinueOp,
    deferContinue = false,
  ): Promise<CardRouteResult<CardSubmitResponse>> {
    const before = this.context.store.getRun(runId);
    if (!before || before.archived) {
      return { status: 200, body: { submitted: true, card, resumed: false, resumeRefusal: 'refused', resumeError: 'archived' } };
    }
    const text = formatCardOutcomeText(card);
    const result = await (continueOp
      ? continueOp(runId, text, card.id)
      : deferContinue ? this.host.continueRun(runId, { text }, true) : this.host.continueRun(runId, { text }));
    if (result.ok) {
      const cleared = this.updateDeliveryPending(runId, card.id, undefined) ?? card;
      return { status: 200, body: { submitted: true, card: cleared, resumed: true } };
    }
    if (isNoSessionRefusal(result.error)) {
      const cleared = this.updateDeliveryPending(runId, card.id, undefined) ?? card;
      return { status: 200, body: { submitted: true, card: cleared, resumed: false, resumeRefusal: 'no_session' } };
    }
    const latest = this.context.store.getRun(runId);
    if (isContinueActiveRace(result.error, latest?.status)) {
      const delivery = this.deliverOutcomeNotice(runId, card, submitToken);
      if (delivery === 'inbox_full') {
        const kept = this.updateDeliveryPending(runId, card.id, 'notify') ?? card;
        return { status: 200, body: { submitted: true, card: kept, resumed: false } };
      }
      const cleared = this.updateDeliveryPending(runId, card.id, undefined) ?? card;
      return { status: 200, body: { submitted: true, card: cleared, resumed: false } };
    }
    const cleared = this.updateDeliveryPending(runId, card.id, undefined) ?? card;
    return {
      status: 200,
      body: {
        submitted: true,
        card: cleared,
        resumed: false,
        resumeRefusal: 'refused',
        ...(result.error ? { resumeError: result.error } : {}),
      },
    };
  }

  private updateDeliveryPending(runId: string, cardId: string, intent: CardDeliveryPending | undefined): SupervisorCard | undefined {
    const latest = this.context.store.getRun(runId);
    if (!latest?.cards) return undefined;
    const index = latest.cards.findIndex((entry) => entry.id === cardId);
    if (index < 0) return undefined;
    const current = latest.cards[index]!;
    if (current.deliveryPending === intent) return current;
    const { deliveryPending: _pending, ...base } = current;
    const updated: SupervisorCard = intent === undefined ? base : { ...base, deliveryPending: intent };
    const nextCards = retainCards(latest.cards.map((entry, idx) => (idx === index ? updated : entry)));
    this.context.store.updateRun(runId, { cards: nextCards });
    return updated;
  }

  private deliverOutcomeNotice(runId: string, card: SupervisorCard, submitToken: string): 'delivered' | 'inbox_full' | 'terminal' {
    const target = this.context.store.getRun(runId);
    if (!target || !LIVE_STATUSES.has(target.status) || target.stopping) return 'terminal';
    const noticeId = cardOutcomeNoticeId(runId, card.id, submitToken);
    if ((target.agentInputs ?? []).some((entry) => entry.id === noticeId)) return 'delivered';
    const undelivered = (target.agentInputs ?? []).filter((entry) => !entry.deliveredAt).length;
    if (undelivered >= INBOX_LIMIT) return 'inbox_full';
    const input: AgentInput = {
      id: noticeId,
      source: 'lifecycle',
      parentRunId: target.id,
      text: this.context.store.redaction.redactText(formatCardOutcomeText(card)),
      createdAt: new Date().toISOString(),
    };
    this.context.store.commitAgentInputs(runId, enqueueAgentInput(target, input));
    if (target.status === 'running' || target.status === 'waiting') {
      this.host.deliverConversationInput(runId);
    }
    return 'delivered';
  }

  private deliverWorkerCreatedNotice(worker: RunRecord, card: SupervisorCard): void {
    const supervisorId = supervisorIdOf(worker);
    if (!supervisorId) return;
    const supervisor = this.context.store.getRun(supervisorId);
    if (!this.supervisorAcceptsCardNotice(supervisor)) return;
    const noticeId = workerCardNoticeId(worker.id, card.id);
    const projectionId = `card-notice-sent:${card.id}`;
    if (this.context.store.eventLog.hasProjection(worker.id, projectionId)) return;
    if ((supervisor.agentInputs ?? []).some((entry) => entry.id === noticeId)) return;
    const undelivered = (supervisor.agentInputs ?? []).filter((entry) => !entry.deliveredAt).length;
    if (undelivered >= INBOX_LIMIT) return;
    const input: AgentInput = {
      id: noticeId,
      source: 'lifecycle',
      parentRunId: supervisorId,
      text: this.context.store.redaction.redactText(formatWorkerCardNoticeText(worker.id, card)),
      createdAt: card.createdAt,
    };
    try {
      this.context.store.commitAgentInputs(supervisorId, enqueueAgentInput(supervisor, input));
      this.context.store.eventLog.appendEvent(worker.id, {
        type: 'card.notice-sent',
        projectionId,
        cardId: card.id,
        supervisorId,
      });
      if (supervisor.status === 'running' || supervisor.status === 'waiting') {
        this.host.deliverConversationInput(supervisorId);
      }
    } catch {
      // Best effort: the card itself is already persisted on the worker and visible via task_status/task_result.
    }
  }

  private supervisorAcceptsCardNotice(supervisor: RunRecord | undefined): supervisor is RunRecord {
    if (!supervisor || supervisor.delegation?.role === 'invalid') return false;
    if (!LIVE_STATUSES.has(supervisor.status) || supervisor.stopping) return false;
    if (supervisor.delegation?.role === 'worker' && supervisor.delegation.destroy) return false;
    if (historyDeleting(supervisor) || finishing(supervisor)) return false;
    if (rootFinishRequested(this.context.store, supervisor.id)) return false;
    return true;
  }

  private handleSet(runId: string, request: Extract<SquawkActionRequest, { action: 'set' }>): SquawkActionAnswer {
    const current = this.context.store.getRun(runId)!;
    const definition = cardKind(request.kind);
    if (!definition) {
      return this.fail('unknown_kind', `Unknown card kind '${request.kind}'.`, current);
    }
    const blocking = request.blocking ?? definition.defaultBlocking;
    const notify = request.notify ?? definition.defaultNotify;
    const policy = validateCardPolicy(definition, blocking, notify);
    if (!policy.ok) {
      return this.fail(policy.code, policy.message, current);
    }
    const parsedPayload = definition.inputSchema.safeParse(request.payload ?? {});
    if (!parsedPayload.success) {
      return this.fail('invalid_payload', formatZodIssue(parsedPayload.error), current);
    }
    return this.commitSetCard(current, definition, request, blocking, notify, parsedPayload.data as Record<string, unknown>);
  }

  private commitSetCard(
    current: RunRecord,
    definition: CardKindDefinition<any, any>,
    request: Extract<SquawkActionRequest, { action: 'set' }>,
    blocking: boolean,
    notify: SupervisorCard['notify'],
    payload: Record<string, unknown>,
  ): SquawkActionAnswer {
    const cards = current.cards ?? [];
    const existingIndex = request.key !== undefined
      ? cards.findIndex((entry) => entry.key === request.key && isCardOpen(entry))
      : -1;
    if (existingIndex >= 0 && cards[existingIndex]!.phase === 'submitting') {
      return this.fail('card_submitting', `Card with key '${request.key}' is currently submitting.`, current);
    }
    if (existingIndex < 0 && cards.filter(isCardOpen).length >= CARD_OPEN_LIMIT) {
      return this.fail('cards_full', `At most ${CARD_OPEN_LIMIT} open cards are allowed per task. Clear an existing card first.`, current);
    }
    const now = new Date().toISOString();
    const pr = deriveCardPr(definition.kind, payload);
    const updated = existingIndex >= 0;
    const rawCard: SupervisorCard = updated
      ? (() => {
          const { context: _oldContext, pr: _oldPr, ...base } = cards[existingIndex]!;
          return {
            ...base,
            kind: definition.kind,
            authority: definition.authority,
            blocking,
            notify,
            title: request.title,
            ...(request.context !== undefined ? { context: request.context } : {}),
            payload,
            ...(pr ? { pr } : {}),
            updatedAt: now,
          };
        })()
      : {
          id: randomUUID(),
          ...(request.key !== undefined ? { key: request.key } : {}),
          kind: definition.kind,
          authority: definition.authority,
          blocking,
          notify,
          phase: 'open',
          title: request.title,
          ...(request.context !== undefined ? { context: request.context } : {}),
          payload,
          ...(pr ? { pr } : {}),
          createdAt: now,
          updatedAt: now,
          createdByRunId: current.id,
        };
    const card = this.redactCard(rawCard);
    const nextCards = retainCards(updated ? cards.map((entry, idx) => (idx === existingIndex ? card : entry)) : [...cards, card]);
    this.context.store.updateRun(current.id, { cards: nextCards });
    const summary = toSupervisorCardSummary(card)!;
    this.context.store.eventLog.appendEvent(current.id, {
      type: updated ? 'card.updated' : 'card.created',
      cardId: card.id,
      kind: card.kind,
      title: card.title,
      ...(card.key ? { key: card.key } : {}),
      card,
    });
    if (!updated) this.deliverWorkerCreatedNotice(current, card);
    return {
      ok: true,
      action: 'set',
      card: summary,
      updated,
      open_cards: projectOpenCards(nextCards) ?? [],
    };
  }

  private handleClear(runId: string, request: Extract<SquawkActionRequest, { action: 'clear' }>): SquawkActionAnswer {
    const current = this.context.store.getRun(runId)!;
    const cards = current.cards ?? [];
    const index = cards.findIndex((entry) =>
      isCardOpen(entry)
      && (request.cardId === undefined || entry.id === request.cardId)
      && (request.key === undefined || entry.key === request.key));
    if (index < 0) {
      return this.fail('not_found', 'No matching open card found to clear.', current);
    }
    const target = cards[index]!;
    if (target.phase === 'submitting') {
      return this.fail('card_submitting', 'Cannot clear a card while submission is in progress.', current);
    }
    const now = new Date().toISOString();
    const cleared = this.redactCard({
      ...target,
      phase: 'cleared',
      resolvedAt: now,
      resolvedBy: 'agent',
      updatedAt: now,
    });
    const nextCards = retainCards(cards.map((entry, idx) => (idx === index ? cleared : entry)));
    this.context.store.updateRun(runId, { cards: nextCards });
    this.context.store.eventLog.appendEvent(runId, {
      type: 'card.cleared',
      cardId: cleared.id,
      kind: cleared.kind,
      title: cleared.title,
      resolvedBy: 'agent',
      card: cleared,
    });
    return {
      ok: true,
      action: 'clear',
      card_id: cleared.id,
      open_cards: projectOpenCards(nextCards) ?? [],
    };
  }

  private claimFamilyRefusal(run: RunRecord): string | undefined {
    const refusal = this.context.store.claims.writeRefusal(run.id);
    if (refusal) return refusal;
    const family = familyOf(run);
    if (!this.context.store.claims.claimFamilies([family]).has(family)) {
      return 'Task family is owned by another process';
    }
    return undefined;
  }

  private fail(code: SquawkActionErrorCode, message: string, run: RunRecord | undefined): SquawkActionAnswer {
    const open = run ? (projectOpenCards(run.cards) ?? []) : undefined;
    return {
      ok: false,
      code,
      message: message.slice(0, CARD_LIMITS.message),
      ...(open !== undefined ? { open_cards: open } : {}),
    };
  }
}
