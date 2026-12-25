import type { ArchivePullRequestIdentity } from '@hearsay-tools/squawk/plugin/contract';
import { DEFAULT_PULL_REQUEST_HOST } from '@hearsay-tools/squawk/plugin/contract/pull-request-urls';
import type { PrWaitEntry } from '@hearsay-tools/squawk/plugin/contract/waits';
import { doneErrorMessage } from '../../ci-wait/errors.ts';
import type { CompletionObligationDefinition } from '../../core/completion-obligation-registry.ts';
import { parsePullRequestUrl, pullRequestHost, pullRequestKey } from '../../runs/pull-requests.ts';
import type { RunRecord } from '../../runs/store.ts';
import { isPrWait } from '../../runs/wait-helpers.ts';
import { githubCallLogin, HOST_LOGIN } from './github-cli.ts';
import { githubForge } from './github-forge.ts';
import { mergedPullRequestObservations } from './merge-observations.ts';

/**
 * Synchronous GitHub completion obligation (`pr_unwatched_open`) registered by the GitHub feature
 * plugin so core never imports `features/github/merge-observations.ts` (spec §6, Correction 7).
 *
 * Refuses `squawk_done` at most once per completion cycle (`oncePerCycle: true`) when the task
 * created a GitHub PR with no open PR wait and no cached merge observation. Bypassed on human
 * Finish (`bypassOnHumanFinish: true`) and skipped on non-final workflow steps (`stepScoped: true`).
 * Makes ZERO network calls. Because `mergedPullRequestObservations` is per-process, after a server
 * restart the gate refuses once more until repeated or observed merged.
 */

function createdGithubPullRequests(run: Pick<RunRecord, 'pullRequests' | 'pullRequestUrl'>): ArchivePullRequestIdentity[] {
  const seen = new Map<string, ArchivePullRequestIdentity>();
  const addUrl = (url: string | undefined) => {
    if (!url) return;
    const parsed = parsePullRequestUrl(url);
    if (!parsed || pullRequestHost(parsed) !== DEFAULT_PULL_REQUEST_HOST) return;
    seen.set(pullRequestKey(parsed), parsed);
  };
  if (run.pullRequests !== undefined) {
    for (const entry of run.pullRequests) {
      if (entry.source === 'created') addUrl(entry.url);
    }
  } else {
    addUrl(run.pullRequestUrl);
  }
  return [...seen.values()];
}

function prKeyOfWait(wait: PrWaitEntry): string {
  const parsed = parsePullRequestUrl(wait.prUrl);
  return parsed ? pullRequestKey(parsed) : `${wait.repository.toLowerCase()}#${wait.prNumber}`;
}

function settledTerminalPrKeys(run: Pick<RunRecord, 'lastWaits'>): Set<string> {
  const keys = new Set<string>();
  for (const wait of run.lastWaits ?? []) {
    if (!isPrWait(wait) || (wait.result?.outcome !== 'merged' && wait.result?.outcome !== 'closed')) continue;
    keys.add(prKeyOfWait(wait));
  }
  return keys;
}

function openPrWaitKeys(run: Pick<RunRecord, 'waits'>): Set<string> {
  const keys = new Set<string>();
  for (const wait of run.waits ?? []) {
    if (wait.phase === 'open' && isPrWait(wait)) keys.add(prKeyOfWait(wait));
  }
  return keys;
}

export const githubUnwatchedPrObligation: CompletionObligationDefinition = {
  id: 'github:unwatched-pr',
  bypassOnHumanFinish: true,
  requiresSessionCredential: false,
  evaluate({ run, stepScoped, incomingRefused, refusedOnceCodes, logins }) {
    if (stepScoped) return undefined;
    const alreadyRefused = refusedOnceCodes ? refusedOnceCodes.has('pr_unwatched_open') : incomingRefused;
    if (alreadyRefused) return undefined;
    const created = createdGithubPullRequests(run);
    if (created.length === 0) return undefined;
    const openWatched = openPrWaitKeys(run);
    const terminal = settledTerminalPrKeys(run);
    // With a login that cannot be read, no observation counts.
    const loginKey = githubCallLogin(logins?.(githubForge) ?? HOST_LOGIN).key;
    const unwatched = created.some((pr) => {
      const key = pullRequestKey(pr);
      return !openWatched.has(key) && !terminal.has(key) && !mergedPullRequestObservations.get(loginKey, pr);
    });
    if (!unwatched) return undefined;
    return {
      code: 'pr_unwatched_open',
      message: doneErrorMessage('pr_unwatched_open'),
      oncePerCycle: true,
    };
  },
};
