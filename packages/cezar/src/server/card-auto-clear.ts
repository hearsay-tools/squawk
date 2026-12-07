import type { ArchivePullRequestIdentity, MergedPullRequest } from '@open-mercato/cezar-contract';
import type { AgentInput } from '@open-mercato/cezar-contract/agent-input';
import {
  cardPullRequestFromRecord,
  pruneClosedCards,
  supervisorCardSchema,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import { ForgeRateLimitedError } from '../core/forge-registry.ts';
import { mergedPullRequestsByHost } from '../core/merged-pull-requests.ts';
import { INBOX_LIMIT } from '../core/uuid-from.ts';
import { pullRequestKey } from '../runs/pull-requests.ts';
import type { RunRecord, RunStore } from '../runs/store.ts';
import { barrierReferencedCardIds, openCardBarrierWait } from '../workflows/run/card-barrier.ts';
import {
  cardAutoClearNoticeId,
  formatAutoClearCardNotice,
  noticeParentRunId,
  stripDeliveryPending,
  stripSubmitScratch,
} from '../workflows/run/card-helpers.ts';
import { familyOf } from '../workflows/run/run-guards.ts';
import type { ArchiveProject } from './archive-on-merge.ts';
import { BoundedProjectPoller } from './bounded-project-poller.ts';

/**
 * Bounded PR-merge auto-clear sweep for open `merge_pr` and PR-linked `manual` Supervisor Cards
 * (`.ai/specs/2026-12-06-supervisor-cards.md` §6, Lock & Ownership Table, Slice 3).
 *
 * Runs independently of `archiveOnMerge`, never builds a `RunManager` or recovers a cold run,
 * delivers a deterministic `source: 'lifecycle'` notice only to live `running`/`waiting` runs
 * with `notify: 'while-open'`, and NEVER triggers `Continue` on settled tasks.
 */

const AUTO_CLEAR_KINDS = new Set(['merge_pr', 'manual']);
const LIVE_NOTICE_STATUSES = new Set<RunRecord['status']>(['running', 'waiting']);
const PAGE_LIMIT = 64;
const MAX_PRS_PER_PROJECT_TICK = 64;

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
}

interface CandidateCollection {
  readonly runIds: readonly string[];
  readonly pullRequests: readonly ArchivePullRequestIdentity[];
  readonly nextCursor: number;
}

/** Extract the PR identity from an open `merge_pr` or PR-linked `manual` card (`submitting` is never touched). */
export function extractAutoClearPr(card: SupervisorCard): ArchivePullRequestIdentity | undefined {
  if (card.phase !== 'open' || !AUTO_CLEAR_KINDS.has(card.kind)) return undefined;
  return card.pr
    ?? cardPullRequestFromRecord(card.effectiveTarget)
    ?? cardPullRequestFromRecord(card.payload);
}

function canReceiveAutoClearNotice(run: RunRecord, card: Pick<SupervisorCard, 'notify'>): boolean {
  if (card.notify !== 'while-open') return false;
  if (!LIVE_NOTICE_STATUSES.has(run.status) || run.stopping) return false;
  return !(run.delegation?.role === 'worker' && run.delegation.destroy);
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
  clearedCards: readonly { card: SupervisorCard; prKey: string }[],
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

  for (const { card, prKey } of eligible) {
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
      text: store.redaction.redactText(formatAutoClearCardNotice(card, prKey)),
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

function findMatchedAutoClearCards(
  cards: readonly SupervisorCard[],
  mergedByKey: ReadonlyMap<string, MergedPullRequest>,
): Array<{ card: SupervisorCard; prKey: string }> {
  const matched: Array<{ card: SupervisorCard; prKey: string }> = [];
  for (const card of cards) {
    const pr = extractAutoClearPr(card);
    if (!pr) continue;
    const key = pullRequestKey(pr);
    if (mergedByKey.has(key)) matched.push({ card, prKey: key });
  }
  return matched;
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

function commitAutoClearedCards(
  store: RunStore,
  run: RunRecord,
  matched: readonly { card: SupervisorCard; prKey: string }[],
  now: string,
): void {
  const matchedIds = new Set(matched.map((entry) => entry.card.id));
  const updatedCards = pruneClosedCards(
    (run.cards ?? []).map((card) => {
      if (!matchedIds.has(card.id)) return card;
      const deliveryPending = canReceiveAutoClearNotice(run, card) ? ('notify' as const) : undefined;
      return supervisorCardSchema.parse({
        ...stripSubmitScratch(card),
        phase: 'cleared',
        resolvedAt: now,
        resolvedBy: 'auto-clear',
        ...(deliveryPending ? { deliveryPending } : {}),
        updatedAt: now,
      });
    }),
    barrierReferencedCardIds(run),
  );
  store.updateRun(run.id, { cards: updatedCards.length > 0 ? updatedCards : undefined });
}

function appendAutoClearEvents(store: RunStore, runId: string, matched: readonly { card: SupervisorCard; prKey: string }[]): void {
  for (const { card } of matched) {
    store.eventLog.appendEvent(runId, {
      type: 'card.cleared',
      cardId: card.id,
      kind: card.kind,
      resolvedBy: 'auto-clear',
    });
  }
}

/** Auto-clear all matching open PR-linked cards on a single run under its family claim. */
export function applyAutoClearToRun(
  store: RunStore,
  runId: string,
  mergedByKey: ReadonlyMap<string, MergedPullRequest>,
  manager?: AutoClearManagerHandle,
): number {
  const initial = store.getRun(runId);
  if (!initial || initial.archived || !initial.cards?.length || store.claims.writeRefusal(runId)) return 0;
  const family = familyOf(initial);
  if (!store.claims.claimFamilies([family]).has(family)) return 0;

  const fresh = store.getRun(runId);
  if (!fresh || fresh.archived || !fresh.cards?.length) return 0;

  const matched = findMatchedAutoClearCards(fresh.cards, mergedByKey);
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
      if (observed.length === 0) return;
      const mergedByKey = new Map(observed.map((pr) => [pullRequestKey(pr), pr]));
      await this.deps.withStore(project, async (store, valid) => {
        if (!current() || !valid()) return;
        const manager = this.deps.activeManager?.(project);
        for (const runId of collected.runIds) {
          if (!current() || !valid()) break;
          applyAutoClearToRun(store, runId, mergedByKey, manager);
        }
      });
    } catch (error) {
      if (error instanceof ForgeRateLimitedError) return;
      this.recordFailure(project.id);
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
          .filter((pr): pr is ArchivePullRequestIdentity => pr !== undefined);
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
