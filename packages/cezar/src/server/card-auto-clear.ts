import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import {
  cardNeedsAttention,
  pruneClosedCards,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import { cardKind, cardSweeps, type CardSweep, type CardSweepBatch, type CardForgeServices, type CardOpenCheck } from '../core/card-kind-registry.ts';
import { ForgeRateLimitedError } from '../core/forge-registry.ts';
import { INBOX_LIMIT } from '../core/uuid-from.ts';
import { stripDeliveryPending } from '../runs/card-exits.ts';
import type { RunRecord, RunStore } from '../runs/store.ts';
import { barrierReferencedCardIds, barrierWithoutCards, openCardBarrierWait } from '../workflows/run/card-barrier.ts';
import {
  canReceiveAutoClearNotice,
  cardAutoClearNoticeId,
  commitAutoClearedCards,
  formatAutoClearCardNotice,
  noticeParentRunId,
  laterTimestamp,
  type AutoClearMatch,
} from '../workflows/run/card-helpers.ts';
import { familyOf } from '../workflows/run/run-guards.ts';
import type { ArchiveOnMergeDeps, ArchiveProject } from './archive-on-merge.ts';
import { BoundedProjectPoller } from './bounded-project-poller.ts';

/**
 * Bounded auto-clear loop for registered Supervisor Card sweeps
 * (`.ai/specs/2026-12-06-supervisor-cards.md` §6, Lock & Ownership Table, Slice 3).
 *
 * Runs independently of `archiveOnMerge`, never builds a `RunManager` or recovers a cold run,
 * delivers a deterministic `source: 'lifecycle'` notice only to live `running`/`waiting` runs
 * with `notify: 'while-open'`, and NEVER triggers `Continue` on settled tasks.
 *
 * It also re-runs a kind's `checkOpen` on open cards and clears a card after
 * one confirmed blocked read for deferred alerts, otherwise `BLOCKED_READS_TO_CLEAR` in a row (`.ai/specs/2026-12-12-merge-card-checks-itself.md` §4).
 */

const PAGE_LIMIT = 64;
const BLOCKED_READS_TO_CLEAR = 2;
/** Each re-check is a refreshed merge-state read (several GitHub calls), so a round reads at most this many cards. */
const MAX_OPEN_CHECKS_PER_TICK = 8;
/** State of a card not read for this long belongs to a card that left the sweep. */
const CARD_STATE_TTL_MS = 24 * 60 * 60_000;

export interface AutoClearManagerHandle {
  deliverConversationInput(runId: string): void;
  reconcileAutoClearedCards?(runId: string, clearedBlockingIds: readonly string[]): void;
}

export interface CardAutoClearDeps {
  projects(): Promise<readonly ArchiveProject[]>;
  withStore<T>(
    project: ArchiveProject,
    work: (store: RunStore, valid: () => boolean) => Promise<T>,
  ): Promise<T | undefined>;
  lookup: ArchiveOnMergeDeps['lookup'];
  /** Optional peek of an already-loaded RunManager (must never build a cold manager). */
  activeManager?(project: ArchiveProject): AutoClearManagerHandle | undefined;
  /** Forge access for `checkOpen` re-checks; absent means no re-check. */
  forge?(project: ArchiveProject): CardForgeServices | undefined;
}

interface OpenCheckTarget {
  readonly runId: string;
  readonly card: SupervisorCard;
  readonly prKey: string;
}

interface BlockedStreak {
  readonly projectId: string;
  readonly count: number;
  readonly writing: string;
}

/** Which writing of an open card a pull request read saw: `touchedAt` moves without new content. */
function cardWriting(card: SupervisorCard): string {
  return `${card.updatedAt} ${card.touchedAt ?? ''}`;
}

function streakKey(target: Pick<OpenCheckTarget, 'runId' | 'card'>): string {
  return `${target.runId}:${target.card.id}`;
}

interface CandidateCollection {
  readonly runIds: readonly string[];
  readonly batch: CardSweepBatch;
  readonly nextCursor: number;
}

function clearPendingAutoClearDelivery(store: RunStore, runId: string, deliveredCardIds: ReadonlySet<string>): void {
  if (deliveredCardIds.size === 0) return;
  const run = store.getRun(runId);
  if (!run?.cards?.length) return;
  let changed = false;
  const next = run.cards.map((card) => {
    if (!deliveredCardIds.has(card.id) || card.deliveryPending === undefined) return card;
    changed = true;
    return stripDeliveryPending(card);
  });
  if (!changed) return;
  store.updateRun(runId, { cards: pruneClosedCards(next, barrierReferencedCardIds(run)) });
}

function deliverAutoClearNotices(
  store: RunStore,
  run: RunRecord,
  clearedCards: readonly AutoClearMatch[],
  now: string,
  manager?: AutoClearManagerHandle,
): void {
  const eligible = clearedCards.filter(({ card }) => canReceiveAutoClearNotice(run, card));
  if (eligible.length === 0) return;

  const existing = store.getRun(run.id)?.agentInputs ?? run.agentInputs ?? [];
  const nextInputs = [...existing];
  let undelivered = existing.filter((input) => !input.deliveredAt).length;
  const deliveredCardIds = new Set<string>();
  let added = false;

  for (const { card, prKey, reason } of eligible) {
    const noticeId = cardAutoClearNoticeId(run.id, card.id);
    if (nextInputs.some((input) => input.id === noticeId)) {
      deliveredCardIds.add(card.id);
      continue;
    }
    if (undelivered >= INBOX_LIMIT) break;
    const notice: AgentInput = {
      id: noticeId,
      source: 'lifecycle',
      parentRunId: noticeParentRunId(run),
      text: store.redaction.redactText(formatAutoClearCardNotice(card, prKey, reason)),
      createdAt: now,
    };
    nextInputs.push(notice);
    deliveredCardIds.add(card.id);
    undelivered++;
    added = true;
  }
  if (added) {
    try {
      store.commitAgentInputs(run.id, nextInputs);
    } catch {
      // Leave deliveryPending: 'notify' intact so run.updated / recovery retries once inbox drains.
      return;
    }
  }
  clearPendingAutoClearDelivery(store, run.id, deliveredCardIds);
  if (added || deliveredCardIds.size > 0) manager?.deliverConversationInput(run.id);
}

function detachColdBarrierWait(store: RunStore, runId: string, clearedBlockingIds: readonly string[]): void {
  const run = store.getRun(runId);
  const barrier = openCardBarrierWait(run);
  if (!barrier) return;
  const detached = barrierWithoutCards(barrier, clearedBlockingIds);
  if (!detached) return;
  // No wait engine runs here: a barrier left with outcomes alone stays open, and recovery resolves it.
  if (detached.next === 'cancel') store.commitOutcome(runId, { kind: 'cancelled', waitIds: [barrier.id] });
  else store.commitWait(runId, detached.wait);
}

/** Clear the open cards `select` picks on a single run under its family claim. */
function clearCardsOnRun(
  store: RunStore,
  runId: string,
  select: (cards: readonly SupervisorCard[]) => AutoClearMatch[],
  manager?: AutoClearManagerHandle,
): number {
  const initial = store.getRun(runId);
  if (!initial || initial.archived || !initial.cards?.length || store.claims.writeRefusal(runId)) return 0;
  const family = familyOf(initial);
  if (!store.claims.claimFamilies([family]).has(family)) return 0;

  const fresh = store.getRun(runId);
  if (!fresh || fresh.archived || !fresh.cards?.length) return 0;

  // Skip cards whose PR is owned by Pending Finish: `succeed-merged` clears them silently without waking the task.
  const matched = select(fresh.cards).filter(({ prKey }) => prKey !== fresh.pendingFinish?.prKey);
  if (matched.length === 0) return 0;

  const now = new Date().toISOString();
  const events = commitAutoClearedCards(store, fresh, matched, now);

  // Reconcile blocking barriers and live notices before best-effort audit events so an event-log
  // write error can never leave a stale blocking card barrier wait or skip notice delivery.
  const clearedBlockingIds = matched.filter(({ card }) => card.blocking).map(({ card }) => card.id);
  if (clearedBlockingIds.length > 0) {
    if (manager?.reconcileAutoClearedCards) manager.reconcileAutoClearedCards(runId, clearedBlockingIds);
    else detachColdBarrierWait(store, runId, clearedBlockingIds);
  }
  deliverAutoClearNotices(store, store.getRun(runId) ?? fresh, matched, now, manager);
  for (const event of events) store.eventLog.appendEvent(runId, event);
  return matched.length;
}

/** Auto-clear all matching open PR-linked cards on a single run under its family claim. */
export function applyAutoClearToRun(
  store: RunStore,
  runId: string,
  sweep: CardSweep,
  keys: ReadonlySet<string>,
  manager?: AutoClearManagerHandle,
): number {
  return clearCardsOnRun(store, runId, cards => cards.flatMap(card => {
    const prKey = card.phase === 'open' ? sweep.key(card) : undefined;
    return prKey && keys.has(prKey) ? [{ card, prKey }] : [];
  }), manager);
}

/** Clear cards whose re-check stayed blocked; a card that left `open` or was written since its read is kept. */
export function applyBlockedClearToRun(
  store: RunStore,
  runId: string,
  blocked: readonly (OpenCheckTarget & { readonly reason: string })[],
  manager?: AutoClearManagerHandle,
): number {
  return clearCardsOnRun(store, runId, (cards) => blocked.flatMap((entry) => {
    const card = cards.find((candidate) => candidate.id === entry.card.id);
    if (card?.phase !== 'open' || cardWriting(card) !== cardWriting(entry.card)) return [];
    return [{ card, prKey: entry.prKey, reason: entry.reason }];
  }), manager);
}

/** Publish the alert transition to connected clients. Never apply an old read to a new decision. */
function refreshOpenCard(store: RunStore, target: OpenCheckTarget, head?: string): void {
  const { runId, card } = target;
  const run = store.getRun(runId);
  if (!run || store.claims.writeRefusal(runId)) return;
  const family = familyOf(run);
  if (!store.claims.claimFamilies([family]).has(family)) return;
  const fresh = store.getRun(runId);
  if (!fresh?.cards || fresh.archived || fresh.pendingFinish?.prKey === target.prKey) return;
  const current = fresh.cards.find(entry => entry.id === card.id);
  if (current?.phase !== 'open' || cardWriting(current) !== cardWriting(card)) return;
  const { attentionAfter: _after, ...visible } = current;
  // A head change invalidates every choice on the card. Alert-only changes keep the same content version.
  const next = head
    ? { ...visible, payload: { ...visible.payload, expectedHeadSha: head }, updatedAt: laterTimestamp(visible.updatedAt) }
    : { ...visible, touchedAt: laterTimestamp(visible.touchedAt) };
  store.updateRun(runId, { cards: fresh.cards.map(entry => entry.id === card.id ? next : entry) });
}

/** Open cards on `runIds` whose kind re-checks them; never a `submitting` card or the Pending Finish PR. */
function openCheckTargets(store: RunStore, runIds: readonly string[], sweep: CardSweep): OpenCheckTarget[] {
  const targets: OpenCheckTarget[] = [];
  for (const runId of runIds) {
    const run = store.getRun(runId);
    if (!run || run.archived) continue;
    for (const card of run.cards ?? []) {
      const prKey = card.phase === 'open' ? sweep.key(card) : undefined;
      if (!prKey || !cardKind(card.kind)?.checkOpen) continue;
      if (prKey !== run.pendingFinish?.prKey) targets.push({ runId, card, prKey });
    }
  }
  return targets;
}

export class CardAutoClearCoordinator extends BoundedProjectPoller<ArchiveProject> {
  constructor(private readonly deps: CardAutoClearDeps, interval = 60_000) {
    super({ interval, tickTimeoutMs: 30_000 });
  }

  protected listProjects(): Promise<readonly ArchiveProject[]> { return this.deps.projects(); }

  protected async tickProject(project: ArchiveProject, signal: AbortSignal, current: () => boolean): Promise<void> {
    if (this.isBackedOff(project.id) || !current()) return;
    for (const sweep of cardSweeps()) {
      if (!current()) return;
      await this.sweepProject(sweep, project, signal, current);
    }
  }

  private async sweepProject(sweep: CardSweep, project: ArchiveProject, signal: AbortSignal, current: () => boolean): Promise<void> {
    let collected: CandidateCollection | undefined;
    try {
      collected = await this.collectCandidates(project, current, sweep.batch());
      if (!collected || !current()) return;
      if (collected.runIds.length === 0) {
        this.setCursor(project.id, collected.nextCursor);
        return;
      }
      const observed = await collected.batch.lookup(signal, (identities, lookupSignal) => this.deps.lookup(project.root, identities, lookupSignal));
      if (!current()) return;
      this.clearFailure(project.id);
      this.setCursor(project.id, collected.nextCursor);
      if (observed.size > 0) await this.clearMatched(project, collected.runIds, sweep, observed, current);
      await this.recheckOpenCards(project, collected.runIds, sweep, current);
    } catch (error) {
      // A failed lookup or store error breaks consecutive blocked reads.
      this.breakStreaks(project.id);
      if (!(error instanceof ForgeRateLimitedError)) this.recordFailure(project.id);
      // Do not let a failed merge lookup or its backoff hide a decision on an open thread.
      if (collected && current()) await this.releaseUnread(project, collected.runIds, sweep, current);
    }
  }

  private async releaseUnread(project: ArchiveProject, runIds: readonly string[], sweep: CardSweep, current: () => boolean): Promise<void> {
    await this.deps.withStore(project, async (store, valid) => {
      if (!current() || !valid()) return;
      for (const target of openCheckTargets(store, runIds, sweep)) {
        if (target.card.attentionAfter) refreshOpenCard(store, target);
      }
    });
  }

  private readonly streaks = new Map<string, BlockedStreak>();
  /** When each re-checked card was last read: `order` (a counter, no ties) picks the oldest first; `at` ages state out. */
  private readonly lastReads = new Map<string, { projectId: string; order: number; at: number }>();
  private readOrder = 0;

  private async clearMatched(
    project: ArchiveProject,
    runIds: readonly string[],
    sweep: CardSweep,
    observed: ReadonlySet<string>,
    current: () => boolean,
  ): Promise<void> {
    await this.deps.withStore(project, async (store, valid) => {
      if (!current() || !valid()) return;
      const manager = this.deps.activeManager?.(project);
      for (const runId of runIds) {
        if (!current() || !valid()) break;
        applyAutoClearToRun(store, runId, sweep, observed, manager);
      }
    });
  }

  /**
   * Cards one blocked read from a clear first, then the least recently read; at most
   * `MAX_OPEN_CHECKS_PER_TICK`. A card whose clear write was refused (count already at the
   * threshold) gets no priority, so such cards cannot take every slot.
   */
  private pickTargets(targets: readonly OpenCheckTarget[]): OpenCheckTarget[] {
    const rank = (target: OpenCheckTarget): [number, number] => {
      const key = streakKey(target);
      const count = this.streaks.get(key)?.count ?? 0;
      return [count > 0 && count < BLOCKED_READS_TO_CLEAR ? 0 : 1, this.lastReads.get(key)?.order ?? 0];
    };
    return [...targets]
      .sort((a, b) => {
        const [ra, rb] = [rank(a), rank(b)];
        return ra[0] - rb[0] || ra[1] - rb[1];
      })
      .slice(0, MAX_OPEN_CHECKS_PER_TICK);
  }

  /**
   * Read open cards' `checkOpen`; clear a card at once when it has `BLOCKED_READS_TO_CLEAR` blocked
   * reads in a row (one for a deferred alert). A stale tick stops reading; only the card whose read outlasted it resets.
   */
  private async recheckOpenCards(project: ArchiveProject, runIds: readonly string[], sweep: CardSweep, current: () => boolean): Promise<void> {
    const forge = this.deps.forge?.(project);
    if (!forge || runIds.length === 0) return;
    const targets = await this.deps.withStore(project, async (store, valid) =>
      (current() && valid() ? openCheckTargets(store, runIds, sweep) : undefined));
    if (!targets) return;
    this.forgetMissing(project.id, runIds, targets);
    for (const target of this.pickTargets(targets)) {
      if (!current()) return;
      // Recorded before the read, so a read that outlasts the tick still rotates the card back.
      this.lastReads.set(streakKey(target), { projectId: project.id, order: ++this.readOrder, at: Date.now() });
      const check = await cardKind(target.card.kind)!.checkOpen!(target.card, { forge })
        .catch((): CardOpenCheck => ({ state: 'unknown' }));
      if (!current()) {
        // A read that outlasts the tick counts as unknown: the card loses its priority and rotates.
        this.streaks.delete(streakKey(target));
        return;
      }
      if (check.state !== 'blocked') {
        this.streaks.delete(streakKey(target));
        const head = check.state === 'ok' ? check.refreshHeadSha : undefined;
        if (head || (target.card.attentionAfter && (check.state === 'unknown' || check.alert || cardNeedsAttention(target.card)))) {
          await this.deps.withStore(project, async (store, valid) => {
            if (current() && valid()) refreshOpenCard(store, target, head);
          });
        }
        continue;
      }
      if (target.card.attentionAfter || this.countBlocked(project.id, target)) await this.clearBlocked(project, { ...target, reason: check.reason }, current);
    }
  }

  private async clearBlocked(
    project: ArchiveProject,
    entry: OpenCheckTarget & { readonly reason: string },
    current: () => boolean,
  ): Promise<void> {
    const cleared = await this.deps.withStore(project, async (store, valid) =>
      (current() && valid() ? applyBlockedClearToRun(store, entry.runId, [entry], this.deps.activeManager?.(project)) : 0));
    // A refused write (foreign claim, stale tick) keeps the streak, so the next blocked read retries.
    if (cleared) this.streaks.delete(streakKey(entry));
  }

  /** Count one blocked read; true when the card reached the clear threshold. A card written again restarts. */
  private countBlocked(projectId: string, target: OpenCheckTarget): boolean {
    const key = streakKey(target);
    const previous = this.streaks.get(key);
    const writing = cardWriting(target.card);
    const count = previous?.writing === writing ? previous.count + 1 : 1;
    this.streaks.set(key, { projectId, count, writing });
    return count >= BLOCKED_READS_TO_CLEAR;
  }

  private breakStreaks(projectId: string): void {
    for (const [key, streak] of this.streaks) {
      if (streak.projectId === projectId) this.streaks.delete(key);
    }
  }

  /**
   * Drop the state of cards that are no longer re-checked: on visited runs at once (closed,
   * submitting, gone), and on runs that left the sweep once not read for `CARD_STATE_TTL_MS`.
   */
  private forgetMissing(projectId: string, runIds: readonly string[], targets: readonly OpenCheckTarget[]): void {
    const visited = new Set(runIds);
    const live = new Set(targets.map(streakKey));
    const expired = Date.now() - CARD_STATE_TTL_MS;
    for (const [key, read] of this.lastReads) {
      if (read.projectId !== projectId || live.has(key)) continue;
      if (visited.has(key.slice(0, key.indexOf(':'))) || read.at < expired) {
        this.lastReads.delete(key);
        this.streaks.delete(key);
      }
    }
  }

  private async collectCandidates(
    project: ArchiveProject,
    current: () => boolean,
    batch: CardSweepBatch,
  ): Promise<CandidateCollection | undefined> {
    return this.deps.withStore(project, async (store, valid) => {
      const cursor = this.cursorOf(project.id);
      if (!current() || !valid()) return { runIds: [], batch, nextCursor: cursor };
      const { items: page, nextCursor: pageCursor } = store.queries.listOpenCardAutoClearCandidates(cursor, PAGE_LIMIT);
      const runIds: string[] = [];
      let nextCursor = pageCursor;

      for (const candidate of page) {
        if (!current() || !valid()) break;
        const run = store.getRun(candidate.id);
        if (!run || run.archived || !run.cards?.length) continue;
        const result = batch.add(run.cards, run.pendingFinish?.prKey);
        if (result === 'skip') continue;
        if (result === 'defer') {
          nextCursor = candidate.seq > 0 ? candidate.seq - 1 : 0;
          break;
        }
        runIds.push(run.id);
        if (result === 'full') {
          nextCursor = candidate.seq;
          break;
        }
      }
      return { runIds, batch, nextCursor };
    });
  }
}
