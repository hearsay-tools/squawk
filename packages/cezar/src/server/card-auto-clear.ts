import type { ArchivePullRequestIdentity, MergedPullRequest } from '@open-mercato/cezar-contract';
import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import {
  pruneClosedCards,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import { cardKind, type CardForgeServices, type CardOpenCheck } from '../core/card-kind-registry.ts';
import { ForgeRateLimitedError } from '../core/forge-registry.ts';
import { mergedPullRequestsByHost } from '../core/merged-pull-requests.ts';
import { INBOX_LIMIT } from '../core/uuid-from.ts';
import { pullRequestKey } from '../runs/pull-requests.ts';
import type { RunRecord, RunStore } from '../runs/store.ts';
import { barrierReferencedCardIds, openCardBarrierWait } from '../workflows/run/card-barrier.ts';
import {
  canReceiveAutoClearNotice,
  cardAutoClearNoticeId,
  commitAutoClearedCards,
  extractAutoClearPr,
  findMatchedAutoClearCards,
  formatAutoClearCardNotice,
  noticeParentRunId,
  stripDeliveryPending,
  type AutoClearMatch,
} from '../workflows/run/card-helpers.ts';
import { familyOf } from '../workflows/run/run-guards.ts';
import type { ArchiveProject } from './archive-on-merge.ts';
import { BoundedProjectPoller } from './bounded-project-poller.ts';

export { extractAutoClearPr };

/**
 * Bounded PR-merge auto-clear sweep for open `merge_pr` and PR-linked `manual` Supervisor Cards
 * (`.ai/specs/2026-12-06-supervisor-cards.md` §6, Lock & Ownership Table, Slice 3).
 *
 * Runs independently of `archiveOnMerge`, never builds a `RunManager` or recovers a cold run,
 * delivers a deterministic `source: 'lifecycle'` notice only to live `running`/`waiting` runs
 * with `notify: 'while-open'`, and NEVER triggers `Continue` on settled tasks.
 *
 * It also re-runs a kind's `checkOpen` on open cards and clears a card after
 * `BLOCKED_READS_TO_CLEAR` blocked reads in a row (`.ai/specs/2026-12-12-merge-card-checks-itself.md` §4).
 */

const PAGE_LIMIT = 64;
const MAX_PRS_PER_PROJECT_TICK = 64;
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
  lookup?(identities: ArchivePullRequestIdentity[], signal: AbortSignal): Promise<MergedPullRequest[]>;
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
  readonly updatedAt: string;
}

function streakKey(target: Pick<OpenCheckTarget, 'runId' | 'card'>): string {
  return `${target.runId}:${target.card.id}`;
}

interface CandidateCollection {
  readonly runIds: readonly string[];
  readonly pullRequests: readonly ArchivePullRequestIdentity[];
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
  const clearedSet = new Set(clearedBlockingIds);
  const remaining = barrier.cardIds.filter((id) => !clearedSet.has(id));
  if (remaining.length === barrier.cardIds.length) return;
  if (remaining.length > 0 || (barrier.outcomes && barrier.outcomes.length > 0)) {
    store.commitWait(runId, { ...barrier, cardIds: remaining });
    return;
  }
  store.commitOutcome(runId, { kind: 'cancelled', waitIds: [barrier.id] });
}

function appendAutoClearEvents(store: RunStore, runId: string, matched: readonly AutoClearMatch[]): void {
  for (const { card } of matched) {
    store.eventLog.appendEvent(runId, {
      type: 'card.cleared',
      cardId: card.id,
      kind: card.kind,
      resolvedBy: 'auto-clear',
    });
  }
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
  commitAutoClearedCards(store, fresh, matched, now);

  // Reconcile blocking barriers and live notices before best-effort audit events so an event-log
  // write error can never leave a stale blocking card barrier wait or skip notice delivery.
  const clearedBlockingIds = matched.filter(({ card }) => card.blocking).map(({ card }) => card.id);
  if (clearedBlockingIds.length > 0) {
    if (manager?.reconcileAutoClearedCards) manager.reconcileAutoClearedCards(runId, clearedBlockingIds);
    else detachColdBarrierWait(store, runId, clearedBlockingIds);
  }
  deliverAutoClearNotices(store, store.getRun(runId) ?? fresh, matched, now, manager);
  appendAutoClearEvents(store, runId, matched);
  return matched.length;
}

/** Auto-clear all matching open PR-linked cards on a single run under its family claim. */
export function applyAutoClearToRun(
  store: RunStore,
  runId: string,
  mergedByKey: ReadonlyMap<string, MergedPullRequest>,
  manager?: AutoClearManagerHandle,
): number {
  return clearCardsOnRun(store, runId, (cards) => findMatchedAutoClearCards(cards, mergedByKey), manager);
}

/** Clear cards whose re-check stayed blocked; a card that left `open` or changed since its read is kept. */
export function applyBlockedClearToRun(
  store: RunStore,
  runId: string,
  blocked: readonly (OpenCheckTarget & { readonly reason: string })[],
  manager?: AutoClearManagerHandle,
): number {
  return clearCardsOnRun(store, runId, (cards) => blocked.flatMap((entry) => {
    const card = cards.find((candidate) => candidate.id === entry.card.id);
    if (card?.phase !== 'open' || card.updatedAt !== entry.card.updatedAt) return [];
    return [{ card, prKey: entry.prKey, reason: entry.reason }];
  }), manager);
}

/** Open cards on `runIds` whose kind re-checks them; never a `submitting` card or the Pending Finish PR. */
function openCheckTargets(store: RunStore, runIds: readonly string[]): OpenCheckTarget[] {
  const targets: OpenCheckTarget[] = [];
  for (const runId of runIds) {
    const run = store.getRun(runId);
    if (!run || run.archived) continue;
    for (const card of run.cards ?? []) {
      const pr = extractAutoClearPr(card);
      if (!pr || !cardKind(card.kind)?.checkOpen) continue;
      const prKey = pullRequestKey(pr);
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
    try {
      const collected = await this.collectCandidates(project, current);
      if (!collected || !current()) return;
      if (collected.pullRequests.length === 0) {
        this.setCursor(project.id, collected.nextCursor);
        return;
      }
      const lookup = this.deps.lookup ?? ((identities, sig) => mergedPullRequestsByHost(identities, sig));
      const observed = await lookup([...collected.pullRequests], signal);
      if (!current()) return;
      this.clearFailure(project.id);
      this.setCursor(project.id, collected.nextCursor);
      if (observed.length > 0) await this.clearMerged(project, collected.runIds, observed, current);
      await this.recheckOpenCards(project, collected.runIds, current);
    } catch (error) {
      // A failed or rate-limited merged-PR lookup (a GitHub outage), or a store error in this
      // round: no count spans it.
      this.breakStreaks(project.id);
      if (error instanceof ForgeRateLimitedError) return;
      this.recordFailure(project.id);
    }
  }

  private readonly streaks = new Map<string, BlockedStreak>();
  /** When each re-checked card was last read: `order` (a counter, no ties) picks the oldest first; `at` ages state out. */
  private readonly lastReads = new Map<string, { projectId: string; order: number; at: number }>();
  private readOrder = 0;

  private async clearMerged(
    project: ArchiveProject,
    runIds: readonly string[],
    observed: readonly MergedPullRequest[],
    current: () => boolean,
  ): Promise<void> {
    const mergedByKey = new Map(observed.map((pr) => [pullRequestKey(pr), pr]));
    await this.deps.withStore(project, async (store, valid) => {
      if (!current() || !valid()) return;
      const manager = this.deps.activeManager?.(project);
      for (const runId of runIds) {
        if (!current() || !valid()) break;
        applyAutoClearToRun(store, runId, mergedByKey, manager);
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
   * reads in a row. A stale tick stops reading; only the card whose read outlasted it resets.
   */
  private async recheckOpenCards(project: ArchiveProject, runIds: readonly string[], current: () => boolean): Promise<void> {
    const forge = this.deps.forge?.(project);
    if (!forge || runIds.length === 0) return;
    const targets = await this.deps.withStore(project, async (store, valid) =>
      (current() && valid() ? openCheckTargets(store, runIds) : undefined));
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
        continue;
      }
      if (this.countBlocked(project.id, target)) await this.clearBlocked(project, { ...target, reason: check.reason }, current);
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

  /** Count one blocked read; true when the card reached the clear threshold. An updated card restarts. */
  private countBlocked(projectId: string, target: OpenCheckTarget): boolean {
    const key = streakKey(target);
    const previous = this.streaks.get(key);
    const count = previous && previous.updatedAt === target.card.updatedAt ? previous.count + 1 : 1;
    this.streaks.set(key, { projectId, count, updatedAt: target.card.updatedAt });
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
  ): Promise<CandidateCollection | undefined> {
    return this.deps.withStore(project, async (store, valid) => {
      const cursor = this.cursorOf(project.id);
      if (!current() || !valid()) return { runIds: [], pullRequests: [], nextCursor: cursor };
      const { items: page, nextCursor: pageCursor } = store.queries.listOpenCardAutoClearCandidates(cursor, PAGE_LIMIT);
      const runIds: string[] = [];
      const uniquePrs = new Map<string, ArchivePullRequestIdentity>();
      let nextCursor = pageCursor;

      for (const candidate of page) {
        if (!current() || !valid()) break;
        const run = store.getRun(candidate.id);
        if (!run || run.archived || !run.cards?.length) continue;
        const runPrs = run.cards
          .map(extractAutoClearPr)
          .filter((pr): pr is ArchivePullRequestIdentity => pr !== undefined && pullRequestKey(pr) !== run.pendingFinish?.prKey);
        if (runPrs.length === 0) continue;
        const additions = runPrs.filter((pr) => !uniquePrs.has(pullRequestKey(pr)));
        if (uniquePrs.size > 0 && uniquePrs.size + additions.length > MAX_PRS_PER_PROJECT_TICK) {
          nextCursor = candidate.seq > 0 ? candidate.seq - 1 : 0;
          break;
        }
        runIds.push(run.id);
        for (const pr of runPrs) uniquePrs.set(pullRequestKey(pr), pr);
        if (uniquePrs.size >= MAX_PRS_PER_PROJECT_TICK) {
          nextCursor = candidate.seq;
          break;
        }
      }
      return { runIds, pullRequests: [...uniquePrs.values()], nextCursor };
    });
  }
}
