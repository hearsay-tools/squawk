/**
 * A run's task references: the PR and issue URLs its prompt and events name, and the rules that
 * resolve the referenced PR and issue from them (spec 2026-07-16-pr-autodiscovery, spec
 * 2026-07-21-report-ref-discovery). Pure but for the record each function changes; the store and
 * the record write rules (`record-write-rules.ts`) both apply them.
 */
import { isDeepStrictEqual } from 'node:util';
import { runPullRequestSchema } from '@open-mercato/cezar-contract/runs';
import type { RunEvent, RunPullRequest } from '@open-mercato/cezar-contract';
import { mergePullRequests, parsePullRequestUrl, repositoryWebRoots } from './pull-requests.ts';
import { extractTaskRefs, isOnRepoHost, isOwnRepoUrl, isRepoScopedRef, MAX_REF, promptNamesRepo, repoScopeKey } from './task-refs.ts';
import type { RepoHandle, RunRecord } from './store.ts';

/** Finds PR URLs on any forge host in text; `parsePullRequestUrl` says what each one names. */
export const PR_URL_RE = /https:\/\/[A-Za-z0-9.-]+(?::\d+)?\/[^/\s]+\/[^/\s]+\/pulls?\/\d+/;
export const ISSUE_URL_RE = /https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/\d+/;

// The transcript auto-link is convenience only (the cockpit's own `gh pr create` path sets the
// URL authoritatively). Adopt a PR URL ONLY when the agent actually CREATED one — a task that
// reviews or merely references an existing PR must not get mislabeled with its number (#fake-pr).
const CREATED_PR_RE =
  /\b(?:gh\s+pr\s+create|pull\s*request\s+created|created\s+(?:a\s+)?(?:draft\s+)?(?:pr|pull\s*request)|opened\s+(?:a\s+)?(?:draft\s+)?pull\s*request)\b/i;

/** Referenced-tier working-set cap (spec 2026-07-16-pr-autodiscovery): past
 *  this many distinct PRs the conversation is a survey, not a subject. */
const MAX_PR_CANDIDATES = 8;

/** The scope of a store whose project remote is not read yet: no name is proven, not even the host. */
export const REPOSITORY_NOT_READ: RepoHandle = Object.freeze({ host: '', owner: '', name: '', unconfirmed: true as const });

export type ReferenceKind = 'pr' | 'issue';
type PendingReference = { url: string; seeded?: true | undefined; unread?: true | undefined };
const URL_PATTERN = { pr: PR_URL_RE, issue: ISSUE_URL_RE } as const;
const URL_FIELD = { pr: 'referencedPullRequestUrl', issue: 'referencedIssueUrl' } as const;

/** Whether `url` is a whole reference of `kind`, as the collectors read one. */
export function isReferenceUrl(kind: ReferenceKind, url: string): boolean {
  return new RegExp(`^${URL_PATTERN[kind].source}$`).test(url);
}

/**
 * What a run does with the winner of its candidates (hearsay-tools/squawk#6283). `shown`: the prompt
 * or a proven name of the project's repository names it. `pending`: it is on the project's host
 * under another name, which can be a name of the same repository that is not proven yet, or the
 * project's remote is not read yet; the record keeps it privately. `none`: it is on another host.
 * Without a scope the project has no known repository, and every winner shows, but one a known
 * repository left pending still needs proof.
 */
function placeReference(url: string, task: string, pending: PendingReference | undefined, scope: RepoHandle | null | undefined): 'shown' | 'pending' | 'none' {
  if (!scope) return url === pending?.url && !pending.unread && !promptNamesRepo(url, task) ? 'pending' : 'shown';
  if (isRepoScopedRef(url, task, scope)) return 'shown';
  return scope === REPOSITORY_NOT_READ || isOnRepoHost(url, scope) ? 'pending' : 'none';
}

/** The shown and the pending URL of `kind` once `winner` is its resolution. */
function placedReference(run: RunRecord, kind: ReferenceKind, winner: string | undefined, scope: RepoHandle | null | undefined): { shown?: string; pending?: string } {
  if (winner === undefined) return {};
  const shown = run[URL_FIELD[kind]];
  const place = placeReference(winner, run.task, shown === winner ? undefined : run.pendingReferences?.[kind], scope);
  return place === 'none' ? {} : { [place]: winner };
}

/** Replaced, never changed in place: a snapshot of the record shares the old object. */
function setPendingReference(run: RunRecord, kind: ReferenceKind, value: PendingReference | undefined): void {
  const next: NonNullable<RunRecord['pendingReferences']> = { ...run.pendingReferences };
  if (value) next[kind] = value;
  else delete next[kind];
  if (next.pr || next.issue) run.pendingReferences = next;
  else delete run.pendingReferences;
}

/** The issue number has another owner now, so a confirmed link must not write it. */
export function disownPendingIssueNumber(run: RunRecord): void {
  const pending = run.pendingReferences?.issue;
  if (!pending?.seeded) return;
  const { seeded: _disowned, ...rest } = pending;
  setPendingReference(run, 'issue', rest);
}

/** Take back the issue number reference discovery seeded. A pending link keeps the right to it. */
export function withdrawSeededIssueNumber(run: RunRecord): boolean {
  if (!run.referencedIssueNumberSeeded) return false;
  delete run.issueNumber;
  delete run.referencedIssueNumberSeeded;
  const pending = run.pendingReferences?.issue;
  if (pending) setPendingReference(run, 'issue', { ...pending, seeded: true });
  return true;
}

export function seedIssueNumber(run: RunRecord): boolean {
  const number = refUrlNumber(run.referencedIssueUrl);
  if (number === undefined || run.issueNumber !== undefined || run.markerRefs?.issue !== undefined) return false;
  run.issueNumber = number;
  run.referencedIssueNumberSeeded = true;
  return true;
}

/**
 * Write the resolution of one kind: the shown URL, or the pending one. The issue number moves only
 * with the URL that seeded it. Reports whether the record changed.
 */
export function applyReference(run: RunRecord, kind: ReferenceKind, winner: string | undefined, scope: RepoHandle | null | undefined): boolean {
  const field = URL_FIELD[kind];
  const shown = run[field];
  const pending: PendingReference | undefined = run.pendingReferences?.[kind];
  const next = placedReference(run, kind, winner, scope);
  if (shown === undefined) delete run[field];
  const unread = scope === REPOSITORY_NOT_READ || undefined;
  if (shown === next.shown && pending?.url === next.pending && (!pending?.unread || unread)) return false;
  if (next.shown === undefined) delete run[field];
  else run[field] = next.shown;
  setPendingReference(run, kind, next.pending === undefined ? undefined : {
    ...(pending?.url === next.pending && pending.seeded ? { seeded: true } : {}), url: next.pending, ...(unread ? { unread } : {}),
  });
  if (kind === 'issue') moveSeededNumber(run, { shown, pending }, next, scope);
  return true;
}

/** Move the issue number with the link that seeded it. A prompt that names the repository shows a
 *  link; only a name of the project's own seeds its number. */
function moveSeededNumber(
  run: RunRecord, before: { shown: string | undefined; pending: PendingReference | undefined }, next: { shown?: string; pending?: string }, scope: RepoHandle | null | undefined,
): void {
  const { shown, pending } = before;
  if (pending?.seeded && next.shown === pending.url && (scope ? isOwnRepoUrl(pending.url, scope) : pending.unread)) seedIssueNumber(run);
  else if (shown !== undefined && next.pending === shown) withdrawSeededIssueNumber(run);
}

/** The PR this task is about, before the repository veto. */
export function resolvePrCandidate(run: RunRecord, declared = referencedPrDeclaration(run)): string | undefined {
  return resolveCandidate(run.referencedPrCandidates ?? [], run.task, declared);
}

/**
 * Resolve declarations and prompt-supported candidates without guessing through ambiguity. The
 * repository veto applies to the winner only (`applyReference`); filtering candidates first could
 * promote an otherwise ambiguous reference.
 */
function resolveCandidate(candidates: string[], task: string, declared?: number): string | undefined {
  if (declared !== undefined) return candidates.find((url) => url.endsWith(`/${declared}`));
  if (candidates.length === 1) return candidates[0];
  // Repository-qualified prompt URLs distinguish equal numbers in different repositories.
  // Extract whole references with the collectors' grammar so /42 cannot match /420.
  const promptUrls = new Set([
    ...task.matchAll(new RegExp(PR_URL_RE.source, 'g')),
    ...task.matchAll(new RegExp(ISSUE_URL_RE.source, 'g')),
  ].map((match) => match[0]));
  const exact = candidates.filter((url) => promptUrls.has(url));
  if (exact.length > 0) return exact.length === 1 ? exact[0] : undefined;
  const named = candidates.filter((url) => {
    const num = url.split('/').pop() ?? '';
    // `\d` boundaries only: they reject `170` inside `4170` yet still match a
    // number written as `#4170`, ` 4170`, or inside a pasted `…/pull/4170`.
    return num !== '' && new RegExp(`(?<!\\d)#?${num}(?!\\d)`).test(task);
  });
  return named.length === 1 ? named[0] : undefined;
}

/** The number a forge URL's last segment names (`…/pull/402` → 402), or undefined. */
export function refUrlNumber(url: string | undefined): number | undefined {
  if (!url) return undefined;
  const n = Number(url.split('/').pop());
  return Number.isInteger(n) && n > 0 && n < MAX_REF ? n : undefined;
}

/**
 * Ignore a created-PR declaration when resolving the referenced subject, so a task can retain
 * both its original subject and its new PR.
 */
export function referencedPrDeclaration(run: RunRecord): number | undefined {
  const declared = run.markerRefs?.pr;
  if (declared === undefined) return undefined;
  return declared === refUrlNumber(run.pullRequestUrl) ? undefined : declared;
}

const POLITENESS_PREFIX_RE = /^(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+|i\s+(?:want|would\s+like)\s+you\s+to\s+)/i;
const SUBJECT_ACTION_RE = /^(?:please\s+)?(?:fix|resolve|address|implement|investigate|review|work(?:\s+on)?|handle|triage|repair|plan|refine|reproduce|debug|diagnose|check|process|follow\s+up(?:\s+on)?)\s+/i;
const ISSUE_SUBJECT_REF_RE = /(https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+|(?:[\w.-]+\/[\w.-]+)?#\d+|\d+)\b/i;
const ACTION_SUBJECT_RE = new RegExp(`^((?:[a-z][a-z-]*\\s+){0,5}|(?:[a-z][a-z-]*\\s+){0,4}issue)${ISSUE_SUBJECT_REF_RE.source}`, 'i');
const DIRECT_SUBJECT_RE = new RegExp(`^((?:the\\s+)?(?:(?:github|fork|upstream)\\s+)?issue\\s*|(?:fork|upstream)\\s+)?${ISSUE_SUBJECT_REF_RE.source}`, 'i');
const NON_SUBJECT_WORDS = new Set([
  'pr', 'pull', 'pull-request', 'against', 'like', 'unlike', 'versus', 'vs', 'instead',
  'see', 'from', 'after', 'before', 'while', 'for', 'with', 'without', 'about', 'into',
  'onto', 'over', 'under', 'between', 'than', 'that', 'which', 'why', 'how', 'when',
  'where', 'if', 'whether', 'and', 'or', 'but', 'not', 'no', 'related', 'similar',
  'based', 'mentioned', 'referenced', 'linked', 'per',
]);

/** Extract the leading subject issue ref from a prompt, rejecting PR prompts and background mentions. */
function promptSubjectIssue(task: string): { ref: string; explicitIssue: boolean } | undefined {
  const stripped = task.trimStart().replace(POLITENESS_PREFIX_RE, '');
  const action = SUBJECT_ACTION_RE.exec(stripped);
  const match = action ? ACTION_SUBJECT_RE.exec(stripped.slice(action[0].length)) : DIRECT_SUBJECT_RE.exec(stripped);
  if (!match) return undefined;
  const words = (match[1] ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (action && words.some((word) => NON_SUBJECT_WORDS.has(word))) return undefined;
  const ref = match[2]!;
  const explicitIssue = words.at(-1) === 'issue';
  // Bare unhashed digits ("Fix 2 bugs", "438 things") are only an issue ref after the word "issue"
  // or when the entire prompt is a bare numeric skill input ("438").
  if (/^\d+$/.test(ref) && !explicitIssue && stripped.trim() !== ref) return undefined;
  return { ref, explicitIssue };
}

/** Prompt attribution survives declarations of follow-up issues. An issue automation's own
 * subject URL or an issue-led prompt stays primary; bare hashes become issues only after an
 * issue signal, and explicit PR prompts or background mentions never lock in. */
export function originatingIssue(run: RunRecord): number | undefined {
  if (run.automation?.event.startsWith('issue.')) {
    const automated = extractTaskRefs(run.automation.githubUrl).issueNumber;
    if (automated !== undefined) return automated;
  }
  const subject = promptSubjectIssue(run.task);
  if (!subject) return undefined;
  const refs = extractTaskRefs(subject.explicitIssue ? `issue ${subject.ref}` : subject.ref);
  if (subject.explicitIssue) return refs.issueNumber ?? refs.ambiguousNumber;
  return refs.issueNumber ?? ((run.issueNumber !== undefined || run.markerRefs?.issue !== undefined)
    ? refs.ambiguousNumber : undefined);
}

function referencedIssueDeclaration(run: RunRecord): number | undefined {
  return run.markerRefs?.issue === undefined ? undefined : originatingIssue(run) ?? run.markerRefs.issue;
}

/** The issue this task is about, before the repository veto. */
export function resolveIssueCandidate(run: RunRecord): string | undefined {
  const declared = referencedIssueDeclaration(run);
  const candidates = run.referencedIssueCandidates ?? [];
  // Prompt URLs remain evidence even in legacy records without a candidate working set.
  const promptUrls = [...new Set([...run.task.matchAll(new RegExp(ISSUE_URL_RE.source, 'g'))]
    .map(match => match[0]).filter(url => refUrlNumber(url) === declared))];
  if (promptUrls.length > 1) return undefined;
  if (promptUrls.length === 1) return resolveCandidate(promptUrls, run.task, declared);
  // A number cannot choose between two repositories' issues with that same number.
  if (declared !== undefined && new Set(candidates.filter(url => refUrlNumber(url) === declared)).size > 1) {
    return undefined;
  }
  return resolveCandidate(candidates, run.task, declared);
}

/** Check only the fields restoration writes, without copying or walking the run record. */
export function isOriginatingIssueCurrent(run: RunRecord, handle?: RepoHandle | null): boolean {
  const origin = originatingIssue(run);
  if (origin === undefined || run.markerRefs?.issue === undefined) return true;
  if (run.issueNumber !== origin || Object.hasOwn(run, 'referencedIssueNumberSeeded')) return false;
  if (run.referencedIssueCandidates === undefined && refUrlNumber(savedIssueUrl(run)) === origin) return true;
  const next = placedReference(run, 'issue', resolveIssueCandidate(run), handle);
  return run.pendingReferences?.issue?.url === next.pending &&
    (next.shown === undefined ? !Object.hasOwn(run, 'referencedIssueUrl') : run.referencedIssueUrl === next.shown);
}

/** The issue URL a record holds, shown or pending. */
function savedIssueUrl(run: RunRecord): string | undefined {
  return run.referencedIssueUrl ?? run.pendingReferences?.issue?.url;
}

export function restoreOriginatingIssue(run: RunRecord, handle?: RepoHandle | null): void {
  const origin = originatingIssue(run);
  if (origin === undefined || run.markerRefs?.issue === undefined) return;
  run.issueNumber = origin;
  delete run.referencedIssueNumberSeeded;
  if (run.referencedIssueCandidates !== undefined || refUrlNumber(savedIssueUrl(run)) !== origin) {
    applyReference(run, 'issue', resolveIssueCandidate(run), handle);
  }
}

/** Whether `restoreLostReferencedPullRequest` would leave `run` unchanged (for `handle`). */
export function isPrReferenceCurrent(run: RunRecord, handle?: RepoHandle | null): boolean {
  if (!lostPrReference(run)) return true;
  const { shown, pending } = placedReference(run, 'pr', resolvePrCandidate(run), handle);
  return shown === undefined && pending === undefined;
}

/** Whether a created-PR declaration of an older Squawk may have erased the PR this task is about. */
export function lostPrReference(run: RunRecord): boolean {
  return run.referencedPullRequestUrl === undefined && run.pendingReferences?.pr === undefined &&
    run.markerRefs?.pr !== undefined && referencedPrDeclaration(run) === undefined;
}

/** Whether `handle` revokes the URL of a declared PR. That loses the URL, and the remote's name
 *  alone disproves only another host. */
function revokesDeclaredUrl(url: string, handle: RepoHandle): boolean {
  return !isOwnRepoUrl(url, handle) && (!handle.unconfirmed || !isOnRepoHost(url, handle));
}

/** Whether a stored summary names a referenced PR or issue, or a declared PR, that `handle` does not
 *  prove: a row `rescopeRun` may change (`mayRescopeRow`). */
export function namesForeignReference(summary: Pick<RunRecord, 'referencedPullRequestUrl' | 'referencedIssueUrl' | 'pullRequests'>, handle: RepoHandle): boolean {
  return [summary.referencedPullRequestUrl, summary.referencedIssueUrl].some((url) => url !== undefined && !isOwnRepoUrl(url, handle)) ||
    (handle === REPOSITORY_NOT_READ ? [] : summary.pullRequests ?? []).some(({ source, url }) => source === 'declared' && url !== undefined && revokesDeclaredUrl(url, handle));
}

/** The pending links a stored summary carries (`encodeRunRow`). Every parse of a summary drops them. */
export function storedPendingReferences(summary: string): RunRecord['pendingReferences'] {
  if (!summary.includes('"pendingReferences"')) return undefined;
  try {
    const stored = (JSON.parse(summary) as { pendingReferences?: unknown } | null)?.pendingReferences;
    return stored && typeof stored === 'object' ? stored : undefined;
  } catch {
    return undefined;
  }
}

/** What a reader outside the store can see of a record's references. A pending link counts, because
 *  the candidate lists leave it out. */
export function visibleReferences(run: RunRecord): unknown {
  return [run.referencedPullRequestUrl, run.referencedIssueUrl, run.issueNumber, run.pullRequests, run.pendingReferences?.pr?.url, run.pendingReferences?.issue?.url];
}

/** The scope a row was verified for. The names of the repository and the row revision all invalidate
 *  it. `v2` marks host-aware corroboration (hearsay-tools/squawk#4472): a stamp written under the
 *  older rule no longer matches, so each such row is verified once again. */
export function repoScopeStamp(handle: RepoHandle, revision: number): string {
  return `v2 ${repoScopeKey(handle)}@${revision}`;
}

/** Each start checks a row for the remote's name and then for the confirmed one: two stamps. */
export function repoScopeMetaKey(handle: RepoHandle, id: string): string {
  return `${handle.unconfirmed ? 'remote-scope' : 'repo-scope'}:${id}`;
}

/** Whether `rescopeRun` may change a stored row: a pending link only waited for the remote, which is
 *  read now; `handle` proves a pending link; or it does not prove a shown one, and no stamp says that
 *  was checked. */
export function mayRescopeRow(
  row: { summary: string; revision: number }, summary: Parameters<typeof namesForeignReference>[0], handle: RepoHandle | null, stamp: () => string | undefined,
): boolean {
  const { pr, issue } = storedPendingReferences(row.summary) ?? {};
  const pending = [pr, issue].filter((link) => link !== undefined && typeof link.url === 'string') as PendingReference[];
  if (handle !== REPOSITORY_NOT_READ && pending.some(({ unread }) => unread)) return true;
  if (!handle) return false;
  return pending.some(({ url }) => isOwnRepoUrl(url, handle)) ||
    (namesForeignReference(summary, handle) && stamp() !== repoScopeStamp(handle, row.revision));
}

/** A marker that names another number than the pending link superseded it. */
function supersededByMarker(run: RunRecord, kind: ReferenceKind, url: string): boolean {
  const declared = { pr: referencedPrDeclaration, issue: referencedIssueDeclaration }[kind](run);
  return declared !== undefined && declared !== refUrlNumber(url);
}

/**
 * Apply the project's repository to a record's references (#945): show what the scope proves, keep
 * an unproven link of the same host as pending, and drop one of another host, unless the prompt
 * corroborates it. Only the saved links move; no other candidate takes their place. Returns
 * whether anything changed.
 */
export function rescopeRun(run: RunRecord, handle?: RepoHandle | null): boolean {
  let changed = false;
  if (handle && handle !== REPOSITORY_NOT_READ && run.pullRequests) {
    const entries = run.pullRequests.map(entry => {
      if (entry.source !== 'declared' || !entry.url || !revokesDeclaredUrl(entry.url, handle) || promptNamesRepo(entry.url, run.task)) return entry;
      // Revoke an uncorroborated URL, preserving the accepted declaration and its order.
      return { number: entry.number, source: entry.source };
    });
    const next = mergePullRequests(undefined, entries, repositoryWebRoots(handle));
    if (!isDeepStrictEqual(next, run.pullRequests)) { run.pullRequests = next; changed = true; }
  }
  for (const kind of ['pr', 'issue'] as const) {
    const shown = run[URL_FIELD[kind]];
    const pending = run.pendingReferences?.[kind]?.url;
    const saved = shown ?? (pending !== undefined && !supersededByMarker(run, kind, pending) ? pending : undefined);
    if (saved === undefined && pending === undefined) continue;
    if (!applyReference(run, kind, saved, handle)) continue;
    changed = true;
    // Take back the number seeded from a dropped URL. A `prNumber`-style number the prompt, namer
    // or a marker owns is NOT ours to touch, which is what `referencedIssueNumberSeeded` records.
    if (kind === 'issue' && run.referencedIssueUrl === undefined) withdrawSeededIssueNumber(run);
  }
  return changed;
}

/**
 * Fold every PR URL in `haystack` into the run's referenced-tier working
 * set and re-resolve `referencedPullRequestUrl` (spec
 * 2026-07-16-pr-autodiscovery). Mutates the record in place — the caller
 * owns persistence/fan-out — and reports whether anything changed.
 */
export function trackReferencedPrs(run: RunRecord, haystack: string, handle?: RepoHandle | null): boolean {
  const seen = new Set(run.referencedPrCandidates ?? []);
  const before = seen.size;
  for (const match of haystack.matchAll(new RegExp(PR_URL_RE.source, 'g'))) {
    if (seen.size >= MAX_PR_CANDIDATES) break;
    if (parsePullRequestUrl(match[0])) seen.add(match[0]);
  }
  if (seen.size === before) return false;
  run.referencedPrCandidates = [...seen];
  applyReference(run, 'pr', resolvePrCandidate(run), handle);
  return true;
}

/**
 * The issue-side mirror of `trackReferencedPrs` (spec
 * 2026-07-21-report-ref-discovery): fold every issue URL in `haystack` into
 * the working set and re-resolve `referencedIssueUrl`. An unambiguous
 * resolution also seeds `issueNumber` when nothing owns that field yet —
 * marker and namer both outrank this janitor and overwrite it freely.
 */
export function trackReferencedIssues(
  run: RunRecord,
  haystack: string,
  handle?: RepoHandle | null,
  seedHaystack = haystack,
): boolean {
  const seen = new Set(run.referencedIssueCandidates ?? []);
  const before = seen.size;
  for (const match of haystack.matchAll(new RegExp(ISSUE_URL_RE.source, 'g'))) {
    if (seen.size >= MAX_PR_CANDIDATES) break;
    seen.add(match[0]);
  }
  const candidatesChanged = seen.size !== before;
  if (candidatesChanged) run.referencedIssueCandidates = [...seen];
  const prev = run.referencedIssueUrl;
  const moved = applyReference(run, 'issue', resolveIssueCandidate(run), handle);
  let numberChanged = false;
  if (run.markerRefs?.issue === undefined && ISSUE_URL_RE.test(seedHaystack)) {
    const pending = run.pendingReferences?.issue;
    if (run.referencedIssueUrl) numberChanged = seedIssueNumber(run);
    // Ambiguity revoked the resolution — take back the number this janitor
    // seeded from it. No chip beats a wrong chip.
    else if (prev) numberChanged = withdrawSeededIssueNumber(run);
    // The number waits with its link: a confirmed name may seed it, as this event would have.
    else if (pending && !pending.seeded && run.issueNumber === undefined) {
      setPendingReference(run, 'issue', { ...pending, seeded: true });
      numberChanged = true;
    }
  }
  return candidatesChanged || moved || numberChanged;
}

/**
 * Every scannable string of one persisted event: the v1 top-level fields plus
 * the protocol-v2 `item.*` content (nested — the reason v2 streams were
 * invisible to the janitor, #407). Reasoning items are skipped: thinking text
 * speculates about PRs the task never touches.
 */
function eventTextFragments(event: Record<string, unknown>): string[] {
  const fragments: string[] = [];
  for (const key of ['text', 'result', 'message'] as const) {
    const value = event[key];
    if (typeof value === 'string') fragments.push(value);
  }
  const item = event.item;
  if (item && typeof item === 'object' && (item as Record<string, unknown>).kind !== 'reasoning') {
    const it = item as Record<string, unknown>;
    for (const key of ['text', 'title', 'output'] as const) {
      const value = it[key];
      if (typeof value === 'string') fragments.push(value);
    }
    if (typeof it.input === 'string') {
      fragments.push(it.input);
    } else if (it.input !== undefined) {
      try {
        fragments.push(JSON.stringify(it.input));
      } catch {
        // circular input — skip it
      }
    }
  }
  return fragments;
}

/**
 * Creation claims come from agent prose or cezar-rendered tool titles, never arbitrary tool
 * output/input. The claimed URL may still come from the event’s command result.
 */
function eventCreationClaimFragments(event: Record<string, unknown>): string[] {
  const fragments: string[] = [];
  const nested = event.item;
  if (event.parentItemId !== undefined || (nested && typeof nested === 'object' &&
    (nested as Record<string, unknown>).parentItemId !== undefined)) return fragments;
  // A `tool-result` event's `result` IS raw command output; on every other event the top-level
  // text is the agent's own.
  if (event.type !== 'tool-result') {
    for (const key of ['text', 'result', 'message'] as const) {
      const value = event[key];
      if (typeof value === 'string') fragments.push(value);
    }
  }
  pushAssistantMessageFragment(event, fragments);
  const item = event.item;
  if (item && typeof item === 'object') {
    const it = item as Record<string, unknown>;
    if (it.kind === 'tool' && typeof it.title === 'string') fragments.push(it.title);
  }
  return fragments;
}

/** Agent-authored event text, matching the trust boundary used by task markers.
 * Tool titles, inputs, and outputs remain visible to the referenced-URL tier,
 * but must never promote an issue into the shared `issueNumber` field (#538). */
function eventAgentTextFragments(event: Record<string, unknown>): string[] {
  const fragments: string[] = [];
  for (const key of ['text', 'result'] as const) {
    const value = event[key];
    if (typeof value === 'string') fragments.push(value);
  }
  pushAssistantMessageFragment(event, fragments);
  return fragments;
}

/** The assistant's own message text in a v2 `item.*` payload, if any — the one
 * fragment shape both the creation-claim and agent-text readers accept. */
function pushAssistantMessageFragment(event: Record<string, unknown>, fragments: string[]): void {
  const item = event.item;
  if (item && typeof item === 'object') {
    const it = item as Record<string, unknown>;
    if (it.kind === 'message' && it.role === 'assistant' && typeof it.text === 'string') {
      fragments.push(it.text);
    }
  }
}

/**
 * The PR URL a creation phrase *introduces*, or undefined. The created URL is
 * the first one at or after the `CREATED_PR_RE` phrase — a PR the same event
 * merely referenced *earlier* (e.g. the issue's own linked `…/pull/1`) must not
 * be mistaken for the one just created (#495). Falls back to the last URL
 * *before* the phrase for `gh` orderings that print the URL first. Selection
 * only — the caller decides whether creation phrasing is present.
 */
function createdPrUrl(haystack: string): string | undefined {
  const phrase = CREATED_PR_RE.exec(haystack);
  if (!phrase) return undefined;
  const after = PR_URL_RE.exec(haystack.slice(phrase.index));
  if (after) return after[0];
  let before: string | undefined;
  for (const m of haystack.slice(0, phrase.index).matchAll(new RegExp(PR_URL_RE.source, 'g'))) {
    before = m[0];
  }
  return before;
}

/** Associate one URL per claim; command outputs remain separate from authored claims. */
function createdPrUrls(claim: string, haystack: string, toolOutput?: string): string[] {
  const phrases = [...claim.matchAll(new RegExp(CREATED_PR_RE.source, 'gi'))];
  if (!phrases.length) return [];
  const urls = phrases.flatMap((phrase, index) => {
    const preceding = claim.slice(index ? phrases[index - 1]!.index! + phrases[index - 1]![0].length : 0, phrase.index);
    const before = [...preceding.matchAll(new RegExp(PR_URL_RE.source, 'g'))].at(-1);
    // URL-first reports put only punctuation/whitespace between the URL and its claim.
    // An earlier URL followed by unrelated prose is still context, not a created resource.
    if (before && /^[\s:—–-]*(?:draft\s+)?$/i.test(preceding.slice(before.index! + before[0].length))) return [before[0]];
    const after = PR_URL_RE.exec(claim.slice(phrase.index, phrases[index + 1]?.index))?.[0];
    return after ? [after] : [];
  });
  if (!urls.length && toolOutput !== undefined) {
    // gh prints one URL per successful command. Never promote more output links than commands.
    const outputs = [...toolOutput.matchAll(new RegExp(PR_URL_RE.source, 'g'))];
    urls.push(...outputs.slice(0, phrases.length).map(match => match[0]));
  }
  if (!urls.length && phrases.length === 1) {
    const url = createdPrUrl(`${claim} ${haystack}`);
    if (url) urls.push(url);
  }
  return [...new Set(urls)];
}

/**
 * One associated URL per trusted creation claim; replayed v1/v2 reports merge by identity.
 * Stages each parsed URL through the store's staging callback and gives the first one the
 * run's `pullRequestUrl`. Reports whether anything changed.
 */
function claimCreatedPullRequests(
  run: RunRecord,
  created: readonly string[],
  accumulatePullRequests: (run: RunRecord, entries: readonly RunPullRequest[]) => boolean,
): boolean {
  let changed = false;
  for (const url of created) {
    const number = refUrlNumber(url);
    const parsed = runPullRequestSchema.safeParse({ number, url, source: 'created' });
    if (!parsed.success) continue;
    changed = accumulatePullRequests(run, [parsed.data]) || changed;
    if (!run.pullRequestUrl) { run.pullRequestUrl = url; changed = true; }
  }
  return changed;
}

/**
 * The janitor trick: agents print the PR URL after `gh pr create` — the
 * first one spotted in the transcript becomes the run's PR link. Scans v1
 * fields AND nested v2 `item.*` content (#407). A URL without the created
 * phrasing still feeds the referenced tier (the PR the task is about) —
 * and the phrasing itself is only believed from a source that can speak
 * FOR this run (`eventCreationClaimFragments`), never from quoted output.
 *
 * Runs after the event is appended, indexed and emitted: discovery reads the
 * event text and may still update and touch the run.
 * `accumulatePullRequests` is the store's staging callback
 * (`stagePullRequests` with the store's repo handle); `touch` is the
 * store's dirty/save/fan-out signal.
 */
export function scanEventReferences(
  run: RunRecord,
  event: RunEvent,
  repoHandle: RepoHandle | null | undefined,
  accumulatePullRequests: (run: RunRecord, entries: readonly RunPullRequest[]) => boolean,
  touch: (run: RunRecord) => void,
): void {
  const fragments = eventTextFragments(event);
  // Both URL collectors require this literal prefix. Avoid joining large event fragments or
  // collecting narrower claim/agent views when no collector can match. JSON.stringify(input) can
  // yield undefined at runtime (for example, a toJSON method may return it); Array#join tolerated
  // that legacy shape, so keep the gate type-safe as well.
  if (!fragments.some(fragment => typeof fragment === 'string' && fragment.includes('https://'))) return;
  const haystack = fragments.join(' ');
  const agentHaystack = eventAgentTextFragments(event).join(' ');
  // The creation CLAIM is read from a narrower source than the URL is
  // (`eventCreationClaimFragments`), which is why the two are searched
  // together rather than the haystack alone: the phrase must land in the
  // trusted prefix, and the link may come from anywhere after it.
  const claim = eventCreationClaimFragments(event).join(' ');
  if (haystack.length > 0) {
    const item = event.item as Record<string, unknown> | undefined;
    const toolOutput = item?.kind === 'tool' && typeof item.output === 'string' ? item.output : undefined;
    const created = createdPrUrls(claim, haystack, toolOutput);
    let changed = claimCreatedPullRequests(run, created, accumulatePullRequests);
    if (created.length > 0) {
      changed = applyReference(run, 'pr', resolvePrCandidate(run), repoHandle) || changed;
    } else if (!run.pullRequestUrl && PR_URL_RE.test(haystack) && trackReferencedPrs(run, haystack, repoHandle)) {
      changed = true;
    }
    // Issue links feed their own referenced tier regardless of PR state —
    // a task that created a PR can still be ABOUT an issue
    // (spec 2026-07-21-report-ref-discovery).
    if (
      ISSUE_URL_RE.test(haystack) &&
      trackReferencedIssues(run, haystack, repoHandle, agentHaystack)
    ) {
      changed = true;
    }
    if (changed) touch(run);
  }
}
