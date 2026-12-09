import type { ArchivePullRequestIdentity } from '@open-mercato/cezar-contract';
import type { RunRecord, RunStore } from '../runs/store.ts';
import { archivePullRequests, parsePullRequestUrl, sameRepository } from '../runs/pull-requests.ts';
import type { ArchiveProject } from './archive-on-merge.ts';
import { BoundedProjectPoller } from './bounded-project-poller.ts';
import type { ForgePrMergeState } from '../core/forge-registry.ts';
import type { ProjectForge } from './project-forge.ts';
import {
  cannotMergeReason,
  isMergeInFlight,
  mergeBlocker,
  mergeInFlightMessage,
  prOwnedByTask,
  promoteDraftPullRequest,
  resolveMergeDriverFromForge,
  selectMergeStrategy,
  type MergeDriver,
  type MergeStrategy,
} from './pr-merge-helpers.ts';

export { cannotMergeReason };

export interface CompletionActionDeps {
  projects(): Promise<readonly ArchiveProject[]>;
  withStore<T>(project: ArchiveProject, work: (store: RunStore, current: () => boolean) => Promise<T>): Promise<T | undefined>;
  /** The project's forge; null when no forge serves its remote. */
  forge(project: ArchiveProject): Promise<ProjectForge | null>;
  head(project: ArchiveProject, branch: string): Promise<string | undefined>;
}

/** Durable task intent drives bounded background work. No browser, agent, or recovery is needed. */
export class CompletionActionCoordinator extends BoundedProjectPoller<ArchiveProject> {
  private readonly retries = new Map<string, { attempts: number; nextAt: number }>();
  /** Tracks the head SHA already enqueued/armed per completion action to avoid re-enqueue loops after eviction. */
  private readonly enqueuedHeads = new Map<string, string>();

  constructor(private readonly deps: CompletionActionDeps, private readonly retryInterval = 15_000) {
    super({ interval: retryInterval, checkAdmission: false });
  }

  protected listProjects(): Promise<readonly ArchiveProject[]> { return this.deps.projects(); }

  protected async tickProject(project: ArchiveProject): Promise<void> {
    await this.deps.withStore(project, async (store, valid) => {
      await this.processProjectCompletions(project, store, valid);
    }).catch(() => undefined); // An unavailable project cannot stop the other projects.
  }

  protected override afterTick(): void {
    while (this.retries.size > 1024) this.retries.delete(this.retries.keys().next().value!);
    while (this.enqueuedHeads.size > 1024) this.enqueuedHeads.delete(this.enqueuedHeads.keys().next().value!);
  }

  private async processProjectCompletions(project: ArchiveProject, store: RunStore, valid: () => boolean): Promise<void> {
    if (!valid() || this.isStopped) return;
    const page = store.archive.listCompletionCandidates(this.cursorOf(project.id), 16);
    this.setCursor(project.id, page.length === 16 ? page.at(-1)!.seq : 0);
    let admitted = 0;
    for (const item of page) {
      if (!valid() || this.isStopped) break;
      if (!await this.processCompletionCandidate(project, store, valid, item)) continue;
      if (++admitted === 4) { this.setCursor(project.id, item.seq); break; }
    }
  }

  private async processCompletionCandidate(
    project: ArchiveProject, store: RunStore, valid: () => boolean, item: { id: string; seq: number },
  ): Promise<boolean> {
    const saved = store.getRun(item.id), run = saved ? { ...saved } : undefined, token = run?.completionAction?.id;
    if (!run || !token) return false;
    const key = `${project.id}:${run.id}:${token}`;
    if ((this.retries.get(key)?.nextAt ?? 0) > Date.now()) return false;
    const current = () => {
      if (this.isStopped || !valid()) return false;
      const latest = store.getRun(item.id);
      return store.archive.canCompleteAction(item.id, token) && latest?.branch === run.branch;
    };
    try {
      return await this.runClaimedCompletion(project, store, run, token, key, current);
    } catch {
      if (current()) {
        store.archive.completeAction(run.id, token, 'blocked', 'PR auto-merge is unavailable. Check GitHub, retry later, or turn it off.');
        this.backoff(key);
      }
      return true;
    } finally { store.runPins.unpin(run.id, 'maintenance'); }
  }

  private async runClaimedCompletion(
    project: ArchiveProject, store: RunStore, run: RunRecord, token: string, key: string, current: () => boolean,
  ): Promise<boolean> {
    if (!current()) return false;
    store.runPins.pin(run.id, 'maintenance');
    if (!store.archive.claimCompletionAction(run.id, token)) return false;
    await store.archive.prepareArchiveOnMerge(run.id);
    if (!current()) return false;
    const result = await this.process(project, run, current);
    if (result === undefined || !current()) return false;
    store.archive.completeAction(run.id, token, result ? 'blocked' : 'complete', result);
    if (result) this.backoff(key); else this.retries.delete(key);
    return true;
  }

  private backoff(key: string): void {
    const attempts = Math.min(6, (this.retries.get(key)?.attempts ?? 0) + 1);
    this.retries.delete(key);
    this.retries.set(key, { attempts, nextAt: Date.now() + Math.min(300_000, this.retryInterval * 2 ** (attempts - 1)) });
  }

  /** undefined means intent changed; empty string means all verified work is complete. */
  private async process(project: ArchiveProject, run: RunRecord, current: () => boolean): Promise<string | undefined> {
    if (!run.autoMergePr) return '';
    const created = createdPullRequests(run);
    const early = createdPullRequestsReady(run, created);
    if (early !== undefined) return early;
    const branch = run.branch;
    if (!branch) return 'The task has no owned branch. Merge its PR manually or turn off Auto-merge PR.';
    const resolved = await this.resolveMergeDriver(project, current);
    if (!resolved.ok) return resolved.result;
    const local = localCreatedIdentities(created, resolved.repository);
    if (typeof local === 'string') return local;
    const head = await this.deps.head(project, branch);
    if (!current()) return;
    if (!head) return 'The task branch is unavailable. Restore it or merge the PR manually.';
    for (const identity of local) {
      const enqueueKey = `${project.id}:${run.id}:${run.completionAction?.id ?? ''}:${identity.number}`;
      const result = await this.mergeCreatedPullRequest(project, branch, identity, resolved, head, enqueueKey, current);
      if (result !== true) return result;
    }
    return '';
  }

  private async resolveMergeDriver(
    project: ArchiveProject, current: () => boolean,
  ): Promise<{ ok: true; driver: MergeDriver; forgeId: string; repository: string } | { ok: false; result?: string }> {
    const resolved = await this.deps.forge(project);
    if (!current()) return { ok: false };
    const driver = resolveMergeDriverFromForge(
      resolved,
      'PR auto-merge is unavailable for this repository. Merge manually or turn it off.',
    );
    if (!driver.ok) return { ok: false, result: driver.reason };
    return driver;
  }

  private async mergeCreatedPullRequest(
    project: ArchiveProject, branch: string, identity: ArchivePullRequestIdentity,
    resolved: { driver: MergeDriver; forgeId: string; repository: string }, head: string,
    enqueueKey: string, current: () => boolean,
  ): Promise<string | undefined | true> {
    const { driver, forgeId, repository } = resolved;
    let result = await driver.prMergeState(identity.number, { refresh: true });
    if (!current()) return;
    if (!result.available) return result.reason;
    let state = result.mergeState;
    const ownership = () => prOwnedByTask(state, branch, head, identity, repository);
    if (!ownership()) return 'The PR branch or head differs from this task. Review and push the task branch before retrying.';
    if (state.state === 'merged') { this.enqueuedHeads.delete(enqueueKey); return true; } // Reconcile a successful mutation whose response was lost.
    if (state.state !== 'open') { this.enqueuedHeads.delete(enqueueKey); return 'The task PR is closed without a merge. Reopen it or turn off Auto-merge PR.'; }
    if (isMergeInFlight(state)) { this.enqueuedHeads.set(enqueueKey, head); return mergeInFlightMessage(state); } // Reconcile queued/auto-merge without repeating mutation or archiving early.
    const queueGuard = this.mergeQueuePreSubmitBlocker(state, enqueueKey, head);
    if (queueGuard) return queueGuard;
    if (state.isDraft) {
      const ready = await promoteDraftPullRequest(driver, forgeId, identity.number, {
        expectedHeadSha: head,
        expectedHeadRef: branch,
        canProceed: current,
      });
      if (!ready || typeof ready === 'string') return ready;
      result = ready;
      state = result.mergeState;
      if (!ownership()) return 'The PR changed while it was marked ready. Review its branch and head.';
      if (isMergeInFlight(state)) { this.enqueuedHeads.set(enqueueKey, head); return mergeInFlightMessage(state); }
      const postReadyGuard = this.mergeQueuePreSubmitBlocker(state, enqueueKey, head);
      if (postReadyGuard) return postReadyGuard;
    }
    const selection = selectMergeStrategy(driver, state, { requirePassingChecks: true });
    if (!selection.ok) return selection.reason;
    const blocker = mergeBlocker(state, { requirePassingChecks: true, strategy: selection.strategy });
    if (blocker) return blocker;
    return this.commitPullRequestMerge(project, driver, identity.number, branch, head, state, selection.strategy, enqueueKey, current);
  }

  private mergeQueuePreSubmitBlocker(state: ForgePrMergeState, enqueueKey: string, head: string): string | undefined {
    if (!state.requiresMergeQueue) return undefined;
    if (state.queueStateUnknown) return 'Could not confirm merge-queue state; retrying before automatic submission.';
    if (state.mergeQueueEvicted || this.enqueuedHeads.get(enqueueKey) === head) {
      return 'The PR was removed from the merge queue or had auto-merge disabled for this head. Push a fix or enqueue manually.';
    }
    return undefined;
  }

  private async commitPullRequestMerge(
    project: ArchiveProject, driver: MergeDriver, number: number, branch: string, head: string,
    state: ForgePrMergeState, strategy: MergeStrategy, enqueueKey: string, current: () => boolean,
  ): Promise<string | undefined | true> {
    // Re-read local branch before the mutation; the forge re-reads remote state and intent.
    if (await this.deps.head(project, branch) !== head || !current()) return current() ? 'The task branch changed. Wait for CI on the new head.' : undefined;
    if (strategy === 'enqueue') {
      const queued = await driver.enqueuePR!(number, {
        expectedHeadSha: head, expectedHeadRef: branch, requirePassingChecks: true, canProceed: current,
      });
      if (!current()) return;
      if (!queued.queued) return queued.error;
      this.enqueuedHeads.set(enqueueKey, head);
      return 'PR is in the merge queue; waiting for merge to complete.';
    }
    if (strategy === 'auto-merge') {
      const armed = await driver.enableAutoMerge!(number, {
        ...(state.defaultMethod ? { method: state.defaultMethod } : {}),
        expectedHeadSha: head, expectedHeadRef: branch, requirePassingChecks: true, canProceed: current,
      });
      if (!current()) return;
      if (!armed.enabled) return armed.error;
      this.enqueuedHeads.set(enqueueKey, head);
      return 'Auto-merge is enabled on the PR; waiting for merge to complete.';
    }
    const merged = await driver.mergePR!(number, { method: state.defaultMethod!, expectedHeadSha: head,
      expectedHeadRef: branch, requirePassingChecks: true, canProceed: current });
    if (!current()) return;
    if (!merged.merged) return merged.error;
    return true;
  }
}

function createdPullRequests(run: RunRecord): NonNullable<RunRecord['pullRequests']> {
  const created = run.pullRequests?.filter(pr => pr.source === 'created') ?? [];
  if (run.pullRequestUrl && !created.some(pr => pr.url === run.pullRequestUrl)) {
    const number = parsePullRequestUrl(run.pullRequestUrl)?.number;
    if (number) created.push({ number, url: run.pullRequestUrl, source: 'created' });
  }
  return created;
}

function createdPullRequestsReady(run: RunRecord, created: NonNullable<RunRecord['pullRequests']>): string | undefined {
  if (!created.length) {
    if (run.pullRequests?.length || run.referencedPullRequestUrl || run.prNumber || run.markerRefs?.pr)
      return 'No PR is verified as created by this task. Check its PR association, merge manually, or turn off Auto-merge PR.';
    return '';
  }
  if (!run.branch || (!run.worktreePath && run.delegation?.role !== 'worker'))
    return 'The task has no owned branch. Merge its PR manually or turn off Auto-merge PR.';
  if (created.length > 16) return 'Too many created PRs to merge automatically. Review and merge them manually.';
  return undefined;
}

function localCreatedIdentities(
  created: NonNullable<RunRecord['pullRequests']>, repository: string,
): ArchivePullRequestIdentity[] | string {
  const local = archivePullRequests([{ pullRequests: created.map(pr => ({ ...pr, url: pr.url ?? '' })) }], repository);
  const own = archivePullRequests([{ pullRequestUrl: `${repository}/pull/1` }], repository)?.[0];
  if (!local || !own || local.some(pr => !sameRepository(pr, own)))
    return 'A created PR has an unknown or different repository. Check its association or merge manually.';
  return local;
}
