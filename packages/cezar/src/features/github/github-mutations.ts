import {
  ForgeRateLimitedError,
  z,
  type ForgeEnableAutoMergeInput,
  type ForgeEnableAutoMergeResult,
  type ForgeEnqueueInput,
  type ForgeEnqueueResult,
  type ForgeMergeInput,
  type ForgeMergeMethod,
  type ForgeMergeResult,
  type ForgePrMergeState,
  type ForgePrMergeStateResult,
} from '@hearsay-tools/squawk/plugin';
import type { ArchivePullRequestIdentity, MergedPullRequest } from '@hearsay-tools/squawk/plugin/contract/runs';
import { activeWorkflowRunsArgs, parseActiveWorkflowRuns } from './ci-wait/github.ts';
import { productEnv } from '../../core/product-env.ts';
import { matchesGithubPullRequest, mergedPullRequestObservations } from './merge-observations.ts';
import { pullRequestHost, pullRequestKey } from '../../runs/pull-requests.ts';
import { DEFAULT_PULL_REQUEST_HOST } from '@hearsay-tools/squawk/plugin/contract/pull-request-urls';
import { gh, ghRepository, githubContext, type GithubContext, type GithubProject } from './github-cli.ts';
import { evictGithubChecksCaches } from './github-checks.ts';
import { evictGithubCommentCaches } from './github-comments.ts';
import { evictGithubListCaches } from './github-list.ts';
import { evictGithubPrDiffCaches } from './github-pr-diff.ts';
import { evictGithubRefStatusCaches } from './github-ref-status.ts';
import { fetchGithubMergeRequirements } from './github-merge-requirements.ts';
import { mergePrSchema, normalizeMergeState, rollupCancelledNames } from './github-merge-state.ts';
import { parseSupersededRuns, supersededChecksArgs, type CheckRun } from './github-superseded-checks.ts';
import { mergedPullRequestChunk } from './github-merged-pr-chunk.ts';
import { canonicalRepoRef, forgetRepoHandle } from './github-repo-handle.ts';
import { checkedCallLogin, githubCallLogin, GithubLoginUnusableError, isGithubRateLimit, runGithubRequest, type GithubRequestGate } from '../../core/github-request-gate.ts';
import {
  assertInteractiveGithubGateReady,
  firstLine,
  ghGraphqlArgs,
  ghMergeResultSchema,
  runInteractiveGh,
  type GithubRepoRef,
  type GraphqlRunner,
} from './github-shared.ts';
import { SingleflightGroup } from './singleflight.ts';

const mergeStateFlights = new SingleflightGroup<ForgePrMergeStateResult>();
const prNodeIdCache = new Map<string, string>();
const mergeInflight = new Set<string>();
const PR_NODE_ID_CACHE_MAX = 500;
const SHA_RE = /^[0-9a-f]{40}$/i;

/** Names the repository that is read: `origin` can change after a client was made for the old one. */
function mergeKey(context: GithubContext, repoRef: GithubRepoRef, number: number): string {
  return `${context.key}\0${`${repoRef.owner}/${repoRef.repo}`.toLowerCase()}#${number}`;
}

function storePrNodeId(key: string, id: string): void {
  prNodeIdCache.delete(key);
  prNodeIdCache.set(key, id);
  while (prNodeIdCache.size > PR_NODE_ID_CACHE_MAX) {
    const oldest = prNodeIdCache.keys().next().value;
    if (oldest === undefined) break;
    prNodeIdCache.delete(oldest);
  }
}

/** Test-only: detach in-flight merge-state reads and clear memoized PR node IDs. */
export function __clearMergeStateCacheForTests(): void {
  mergeStateFlights.clear();
  prNodeIdCache.clear();
}
const GRAPHQL_MERGE_METHOD: Record<ForgeMergeMethod, 'MERGE' | 'SQUASH' | 'REBASE'> = {
  merge: 'MERGE',
  squash: 'SQUASH',
  rebase: 'REBASE',
};

/**
 * The head's runs of each cancelled rollup check, read only when the rollup holds a cancelled run
 * (hearsay-tools/squawk#5425). The rollup omits `pull_request_review_comment` runs, which can replace
 * a cancelled one. A failed or malformed read gives no runs: a cancellation is never hidden on a guess.
 */
async function fetchSupersedingRuns(
  repoRoot: string,
  repoRef: GithubRepoRef,
  pr: z.infer<typeof mergePrSchema>,
  context: GithubContext,
): Promise<CheckRun[]> {
  const args = supersededChecksArgs(
    { repository: `${repoRef.owner}/${repoRef.repo}`, headSha: pr.headRefOid },
    rollupCancelledNames(pr.statusCheckRollup),
  );
  if (!args) return [];
  try {
    return parseSupersededRuns(await runInteractiveGh('prMergeState', repoRoot, args, 15_000, undefined, context)) ?? [];
  } catch (err) {
    if (err instanceof ForgeRateLimitedError) throw err;
    return [];
  }
}

export async function fetchPrMergeState(
  project: GithubProject,
  repoRef: GithubRepoRef | null,
  number: number,
  refresh = false,
): Promise<ForgePrMergeStateResult> {
  if (productEnv('DRY_RUN') === '1') {
    return {
      available: true,
      mergeState: normalizeMergeState(
        {
          number,
          title: 'Dry-run pull request',
          url: `https://github.com/mock/repo/pull/${number}`,
          state: 'OPEN',
          isDraft: false,
          headRefName: 'feat/dry-run',
          baseRefName: 'main',
          headRefOid: '0123456789abcdef0123456789abcdef01234567',
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          reviewDecision: 'APPROVED',
          statusCheckRollup: [{ name: 'test', conclusion: 'SUCCESS', detailsUrl: 'https://github.com/mock/repo/actions' }],
        },
        { allow_merge_commit: true, allow_squash_merge: true, allow_rebase_merge: true },
        { readable: true, requiredChecks: ['test'] },
      ),
    };
  }
  if (!repoRef) return { available: false, reason: 'GitHub remote could not be resolved' };
  const { repoRoot } = project;
  const context = githubContext(project);
  const key = mergeKey(context, repoRef, number);
  return mergeStateFlights.run(key, refresh, async (isCurrent) => {
    try {
      assertInteractiveGithubGateReady(context);
      const prOut = await runInteractiveGh('prMergeState', repoRoot, [
        'pr', 'view', String(number), '--repo', ghRepository(repoRef), '--json',
        'id,number,title,url,state,isDraft,headRefName,baseRefName,headRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,mergedAt,autoMergeRequest',
      ], 15_000, undefined, context);
      const parsedPr = mergePrSchema.parse(JSON.parse(prOut));
      if (!matchesGithubPullRequest({ ...repoRef, number }, parsedPr)) { forgetRepoHandle(project); return { available: false, reason: 'GitHub returned a different pull request.' }; }
      if (parsedPr.id && isCurrent()) storePrNodeId(key, parsedPr.id);
      mergedPullRequestObservations.observe(context.login.key, { ...repoRef, number }, parsedPr);
      const [policyOut, requirements, extraRuns] = await Promise.all([
        runInteractiveGh('prMergeState', repoRoot, ['api', `repos/${repoRef.owner}/${repoRef.repo}`], 15_000, undefined, context),
        fetchGithubMergeRequirements((args) => runInteractiveGh('prMergeState', repoRoot, args, 15_000, undefined, context), repoRef.owner, repoRef.repo, parsedPr.baseRefName, number),
        fetchSupersedingRuns(repoRoot, repoRef, parsedPr, context),
      ]);
      if (requirements.queueHeadSha && requirements.queueHeadSha.toLowerCase() !== parsedPr.headRefOid.toLowerCase()) {
        return { available: false, reason: 'Pull request head changed while reading merge-queue state; retry.' };
      }
      return {
        available: true,
        mergeState: normalizeMergeState(parsedPr, JSON.parse(policyOut), requirements, extraRuns),
      };
    } catch (error) {
      if (error instanceof ForgeRateLimitedError) throw error;
      return { available: false, reason: firstLine(error instanceof Error ? error.message : String(error)) };
    }
  });
}

export function evictGithubProjectCaches(project: GithubProject): void {
  const contextKey = githubContext(project).key;
  const prefix = `${contextKey}\0`;
  evictGithubListCaches(contextKey);
  evictGithubCommentCaches(contextKey);
  evictGithubChecksCaches(contextKey);
  evictGithubRefStatusCaches(contextKey);
  evictGithubPrDiffCaches(contextKey);
  mergeStateFlights.invalidateMatching((key) => key.startsWith(prefix));
  prNodeIdCache.forEach((_value, key) => {
    if (key.startsWith(prefix)) prNodeIdCache.delete(key);
  });
}

function mergeCancelledResult(): ForgeMergeResult {
  return { merged: false, status: 409, error: 'Automatic merging was cancelled.', code: 'cancelled' };
}

function mergeConflictResult(error: string, code: string, current: ForgePrMergeState): ForgeMergeResult {
  return { merged: false, status: 409, error, code, current };
}

function mergePullRequestPreflight(current: ForgePrMergeState, input: ForgeMergeInput): ForgeMergeResult | null {
  if (current.headSha !== input.expectedHeadSha) {
    return mergeConflictResult('The pull request head changed. Review the new commits before merging.', 'stale-head', current);
  }
  if (input.expectedHeadRef !== undefined && current.headRef !== input.expectedHeadRef) {
    return mergeConflictResult('The pull request branch changed.', 'stale-branch', current);
  }
  if (input.requirePassingChecks && (current.checks.length === 0 || current.checks.some(check => check.state !== 'passing'))) {
    return mergeConflictResult('Automatic merging requires at least one check and every current-head check passing.', 'checks-not-passing', current);
  }
  if (!current.methods.includes(input.method)) {
    return mergeConflictResult('That merge method is no longer enabled.', 'disabled-method', current);
  }
  const allowed = mergePreflightAllowed(current, !input.requirePassingChecks && input.overrideRules)
    || (input.requirePassingChecks === false && current.canMergeWithoutOptionalChecks === true);
  if (!allowed) {
    return mergeConflictResult(current.blockers[0]?.message ?? 'The pull request is not eligible to merge.', current.eligibility, current);
  }
  return null;
}

/** The caller took its permission back before the write. */
class MutationCancelledError extends Error {
  constructor() { super('The action was cancelled.'); }
}

/**
 * One `gh` call of a mutation, outside the request gate. The check of the login can take time, so
 * `canProceed` of a write is asked after it, directly before `gh` starts.
 */
async function ghOfProject(project: GithubProject, args: string[], canProceed?: () => boolean): Promise<string> {
  const context = githubContext(project);
  const login = await checkedCallLogin(context.login);
  if (canProceed?.() === false) throw new MutationCancelledError();
  return gh(project.repoRoot, args, 15_000, undefined, { ...context, login });
}

async function mergeActiveCiConflict(
  project: GithubProject,
  repoRef: GithubRepoRef | null,
  current: ForgePrMergeState,
  input: ForgeMergeInput,
): Promise<ForgeMergeResult | null> {
  if (!(input.requirePassingChecks && productEnv('DRY_RUN') !== '1')) return null;
  if (!repoRef) return { merged: false, status: 404, error: 'GitHub repository not found.' };
  const active = parseActiveWorkflowRuns(await ghOfProject(project, activeWorkflowRunsArgs({
    repository: `${repoRef.owner}/${repoRef.repo}`, headSha: current.headSha,
  })));
  if (input.canProceed?.() === false) return mergeCancelledResult();
  if (active) return mergeConflictResult('Waiting for active CI workflows on the current PR head.', 'checks-active', current);
  return null;
}

async function executeGithubMerge(
  project: GithubProject,
  repoRef: GithubRepoRef | null,
  number: number,
  input: ForgeMergeInput,
  current: ForgePrMergeState,
): Promise<ForgeMergeResult> {
  if (productEnv('DRY_RUN') === '1') {
    evictGithubProjectCaches(project);
    return { merged: true, number, url: current.url, method: input.method, mergeCommitSha: 'abcdef0123456789abcdef0123456789abcdef01' };
  }
  if (!repoRef) return { merged: false, status: 404, error: 'GitHub repository not found.' };
  const out = await ghOfProject(project, [
    'api', '--method', 'PUT', `repos/${repoRef.owner}/${repoRef.repo}/pulls/${number}/merge`,
    '-f', `merge_method=${input.method}`, '-f', `sha=${input.expectedHeadSha}`,
  ], input.canProceed);
  const result = ghMergeResultSchema.parse(JSON.parse(out));
  if (!result.merged) return mergeConflictResult(result.message ?? 'GitHub refused the merge.', 'github-blocked', current);
  evictGithubProjectCaches(project);
  return { merged: true, number, url: current.url, method: input.method, ...(result.sha ? { mergeCommitSha: result.sha } : {}) };
}

function mergePullRequestFailure(error: unknown): ForgeMergeResult {
  if (error instanceof MutationCancelledError) return mergeCancelledResult();
  if (error instanceof GithubLoginUnusableError) return { merged: false, status: 403, error: error.message };
  const message = firstLine(error instanceof Error ? error.message : String(error));
  const status = /403|permission|forbidden/i.test(message) ? 403 : /404|not found/i.test(message) ? 404 : 502;
  return { merged: false, status, error: status === 403 ? 'GitHub permission denied.' : status === 404 ? 'Pull request or repository not found.' : 'GitHub could not complete the merge.' };
}

export async function mergePullRequest(
  project: GithubProject,
  repoRef: GithubRepoRef | null,
  number: number,
  input: ForgeMergeInput,
): Promise<ForgeMergeResult> {
  const key = `${project.repoRoot}:${number}`;
  if (mergeInflight.has(key)) return { merged: false, status: 409, error: 'A merge is already in progress.', code: 'concurrent' };
  mergeInflight.add(key);
  try {
    if (input.canProceed?.() === false) return mergeCancelledResult();
    const ref = await canonicalRepoRef(project, repoRef);
    const fresh = await fetchPrMergeState(project, ref, number, true);
    if (input.canProceed?.() === false) return mergeCancelledResult();
    if (!fresh.available) return { merged: false, status: 502, error: fresh.reason };
    const current = fresh.mergeState;
    const preflight = mergePullRequestPreflight(current, input);
    if (preflight) return preflight;
    const ciConflict = await mergeActiveCiConflict(project, ref, current, input);
    if (ciConflict) return ciConflict;
    return await executeGithubMerge(project, ref, number, input, current);
  } catch (error) {
    return mergePullRequestFailure(error);
  } finally {
    mergeInflight.delete(key);
  }
}

export function mergePreflightAllowed(current: ForgePrMergeState, overrideRules = false): boolean {
  return current.canMerge || (overrideRules && current.canOverride);
}

const PR_NODE_ID_QUERY = `query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){id}}}`;
const ENQUEUE_PR_MUTATION = `mutation($pullRequestId:ID!,$expectedHeadOid:GitObjectID!){enqueuePullRequest(input:{pullRequestId:$pullRequestId,expectedHeadOid:$expectedHeadOid}){mergeQueueEntry{id state}}}`;
const ENABLE_AUTO_MERGE_MUTATION = `mutation($pullRequestId:ID!,$expectedHeadOid:GitObjectID!){enablePullRequestAutoMerge(input:{pullRequestId:$pullRequestId,expectedHeadOid:$expectedHeadOid}){pullRequest{id number url isInMergeQueue autoMergeRequest{enabledAt}}}}`;
const ENABLE_AUTO_MERGE_WITH_METHOD_MUTATION = `mutation($pullRequestId:ID!,$expectedHeadOid:GitObjectID!,$mergeMethod:PullRequestMergeMethod!){enablePullRequestAutoMerge(input:{pullRequestId:$pullRequestId,expectedHeadOid:$expectedHeadOid,mergeMethod:$mergeMethod}){pullRequest{id number url isInMergeQueue autoMergeRequest{enabledAt}}}}`;

const graphqlErrorList = z.array(z.object({ message: z.string() }).passthrough()).optional();
const graphqlErrorsSchema = z.object({ errors: graphqlErrorList }).passthrough();
const graphqlEnvelope = <T extends z.ZodTypeAny>(data: T) => z.object({ data: data.optional(), errors: graphqlErrorList });
const prNodeIdResponseSchema = graphqlEnvelope(
  z.object({ repository: z.object({ pullRequest: z.object({ id: z.string().min(1) }).nullable() }).nullable() }),
);
const enqueueResponseSchema = graphqlEnvelope(
  z.object({ enqueuePullRequest: z.object({ mergeQueueEntry: z.object({ id: z.string().min(1) }).passthrough().nullable() }).nullable() }),
);
const enableAutoMergeResponseSchema = graphqlEnvelope(
  z.object({
    enablePullRequestAutoMerge: z.object({
      pullRequest: z.object({ id: z.string().min(1), isInMergeQueue: z.boolean().optional(), autoMergeRequest: z.unknown().nullish() }).passthrough().nullable(),
    }).nullable(),
  }),
);

type QueueMutationFailure = {
  status: 403 | 404 | 409 | 429 | 502;
  error: string;
  code?: string;
  current?: ForgePrMergeState;
};

function classifyGraphqlMutationMessage(message: string, gate: GithubRequestGate, current?: ForgePrMergeState): QueueMutationFailure {
  const line = firstLine(message);
  if (isGithubRateLimit(line)) {
    gate.record(true);
    return { status: 429, code: 'rate-limited', error: 'GitHub rate limit exceeded; wait and retry.' };
  }
  if (/expected.*head|head.*oid|head.*mismatch|head.*changed|head branch was modified/i.test(line)) {
    return { status: 409, code: 'stale-head', error: line, ...(current ? { current } : {}) };
  }
  if (/403|permission|forbidden|unauthorized|not authorized/i.test(line)) {
    return { status: 403, error: 'GitHub permission denied.' };
  }
  if (/404|not found|could not resolve/i.test(line)) {
    return { status: 404, error: 'Pull request or repository not found.' };
  }
  return { status: 409, code: 'github-blocked', error: line, ...(current ? { current } : {}) };
}

function parseGraphqlErrorFromStdout(stdout: unknown): string | undefined {
  if (typeof stdout !== 'string' || !stdout.trim()) return undefined;
  try {
    const parsed = graphqlErrorsSchema.safeParse(JSON.parse(stdout));
    return parsed.success && parsed.data.errors?.length ? parsed.data.errors[0]?.message : undefined;
  } catch {
    return undefined;
  }
}

function classifyQueueMutationError(error: unknown, gate: GithubRequestGate, fallbackMessage: string, current?: ForgePrMergeState): QueueMutationFailure {
  if (error instanceof MutationCancelledError) {
    return { status: 409, code: 'cancelled', error: 'Automatic merging was cancelled.' };
  }
  if (error instanceof ForgeRateLimitedError) {
    return { status: 429, code: 'rate-limited', error: error.message };
  }
  if (error instanceof GithubLoginUnusableError) return { status: 403, error: error.message };
  const stdoutMsg = parseGraphqlErrorFromStdout((error as { stdout?: unknown } | null)?.stdout);
  if (stdoutMsg) return classifyGraphqlMutationMessage(stdoutMsg, gate, current);
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  const text = typeof stderr === 'string' && stderr.trim()
    ? firstLine(stderr)
    : firstLine(error instanceof Error ? error.message : String(error));
  if (isGithubRateLimit(text)) {
    gate.record(true);
    return { status: 429, code: 'rate-limited', error: 'GitHub rate limit exceeded; wait and retry.' };
  }
  if (/expected.*head|head.*oid|head.*mismatch|head.*changed|head branch was modified/i.test(text)) {
    return { status: 409, code: 'stale-head', error: text, ...(current ? { current } : {}) };
  }
  if (/403|permission|forbidden/i.test(text)) return { status: 403, error: 'GitHub permission denied.' };
  if (/404|not found|could not resolve/i.test(text)) return { status: 404, error: 'Pull request or repository not found.' };
  return { status: 502, error: fallbackMessage };
}

async function runGatedGraphql(
  project: GithubProject,
  query: string,
  variables: Record<string, string | number>,
  canProceed?: () => boolean,
): Promise<string> {
  if (canProceed?.() === false) throw new MutationCancelledError();
  const context = githubContext(project);
  const args = ghGraphqlArgs(query, variables);
  return runGithubRequest(context.login, login => {
    if (canProceed?.() === false) throw new MutationCancelledError();
    return gh(project.repoRoot, args, 15_000, undefined, { ...context, login });
  }, { whenPaused: 'throw' });
}

async function resolvePullRequestNodeId(
  project: GithubProject,
  repoRef: GithubRepoRef,
  number: number,
  canProceed?: () => boolean,
): Promise<string | null> {
  const key = mergeKey(githubContext(project), repoRef, number);
  const cached = prNodeIdCache.get(key);
  if (cached) return cached;
  const out = await runGatedGraphql(project, PR_NODE_ID_QUERY, { owner: repoRef.owner, repo: repoRef.repo, number }, canProceed);
  const parsed = prNodeIdResponseSchema.parse(JSON.parse(out));
  if (parsed.errors?.length) throw new Error(parsed.errors[0]!.message);
  const id = parsed.data?.repository?.pullRequest?.id ?? null;
  if (id) storePrNodeId(key, id);
  return id;
}

function queueCommonPreflight(
  current: ForgePrMergeState,
  input: Pick<ForgeEnqueueInput, 'expectedHeadSha' | 'expectedHeadRef' | 'requirePassingChecks'>,
): QueueMutationFailure | null {
  if (current.headSha.toLowerCase() !== input.expectedHeadSha.toLowerCase()) {
    return { status: 409, code: 'stale-head', error: 'The pull request head changed. Review the new commits before merging.', current };
  }
  if (input.expectedHeadRef !== undefined && current.headRef !== input.expectedHeadRef) {
    return { status: 409, code: 'stale-branch', error: 'The pull request branch changed.', current };
  }
  if (current.state !== 'open') {
    return { status: 409, code: 'terminal', error: current.blockers[0]?.message ?? 'The pull request is no longer open.', current };
  }
  if (current.isDraft) {
    return { status: 409, code: 'draft', error: 'Mark the pull request ready for review before merging.', current };
  }
  if (input.requirePassingChecks && (current.checks.length === 0 || current.checks.some(check => check.state !== 'passing'))) {
    return { status: 409, code: 'checks-not-passing', error: 'Automatic merging requires at least one check and every current-head check passing.', current };
  }
  return null;
}

function enqueuePreflight(current: ForgePrMergeState, input: ForgeEnqueueInput): QueueMutationFailure | null {
  const common = queueCommonPreflight(current, input);
  if (common) return common;
  const canEnqueue = current.canEnqueue ?? current.canMerge;
  const canEnqueueWithoutOptional = current.canEnqueueWithoutOptionalChecks ?? current.canMergeWithoutOptionalChecks;
  const allowed = canEnqueue || (input.requirePassingChecks === false && canEnqueueWithoutOptional === true);
  if (!allowed) {
    return { status: 409, code: current.eligibility, error: current.blockers[0]?.message ?? 'The pull request is not eligible to enter the merge queue.', current };
  }
  return null;
}

function enableAutoMergePreflight(current: ForgePrMergeState, input: ForgeEnableAutoMergeInput): QueueMutationFailure | null {
  const common = queueCommonPreflight(current, input);
  if (common) return common;
  if (input.method !== undefined && !current.methods.includes(input.method)) {
    return { status: 409, code: 'disabled-method', error: 'That merge method is no longer enabled.', current };
  }
  if (current.mergeable === 'conflicting') {
    return { status: 409, code: 'blocked', error: 'Conflicts must be resolved before enabling auto-merge.', current };
  }
  if (current.reviewDecision === 'changes-requested') {
    return { status: 409, code: 'blocked', error: 'Changes were requested.', current };
  }
  const canArm = current.requiresMergeQueue ? (current.canEnqueue ?? current.canMerge) : current.canMerge;
  if (input.requirePassingChecks && !canArm) {
    return { status: 409, code: current.eligibility, error: current.blockers[0]?.message ?? 'The pull request is not eligible for auto-merge.', current };
  }
  return null;
}

async function queueActiveCiFailure(
  project: GithubProject,
  repoRef: GithubRepoRef | null,
  current: ForgePrMergeState,
  input: Pick<ForgeEnqueueInput, 'requirePassingChecks' | 'canProceed'>,
): Promise<QueueMutationFailure | null> {
  if (!(input.requirePassingChecks && productEnv('DRY_RUN') !== '1')) return null;
  if (!repoRef) return { status: 404, error: 'GitHub repository not found.' };
  const active = parseActiveWorkflowRuns(await ghOfProject(project, activeWorkflowRunsArgs({
    repository: `${repoRef.owner}/${repoRef.repo}`, headSha: current.headSha,
  })));
  if (input.canProceed?.() === false) return { status: 409, code: 'cancelled', error: 'Automatic merging was cancelled.' };
  if (active) return { status: 409, code: 'checks-active', error: 'Waiting for active CI workflows on the current PR head.', current };
  return null;
}

async function executeEnqueueGraphql(
  project: GithubProject,
  repoRef: GithubRepoRef,
  number: number,
  expectedSha: string,
  current: ForgePrMergeState,
  canProceed?: () => boolean,
): Promise<ForgeEnqueueResult> {
  const pullRequestId = await resolvePullRequestNodeId(project, repoRef, number, canProceed);
  if (canProceed?.() === false) return { queued: false, status: 409, code: 'cancelled', error: 'Automatic merging was cancelled.' };
  if (!pullRequestId) return { queued: false, status: 404, error: 'Pull request not found.' };
  const out = await runGatedGraphql(project, ENQUEUE_PR_MUTATION, { pullRequestId, expectedHeadOid: expectedSha }, canProceed);
  const parsed = enqueueResponseSchema.parse(JSON.parse(out));
  if (parsed.errors?.length) {
    return { queued: false, ...classifyGraphqlMutationMessage(parsed.errors[0]!.message, githubCallLogin(project.login).gate, current) };
  }
  const entry = parsed.data?.enqueuePullRequest?.mergeQueueEntry;
  if (!entry) {
    return { queued: false, status: 409, code: 'github-blocked', error: 'GitHub refused to enqueue the pull request.', current };
  }
  evictGithubProjectCaches(project);
  return { queued: true, number, url: current.url, queueEntryId: entry.id };
}

export async function enqueuePullRequest(
  project: GithubProject,
  repoRef: GithubRepoRef | null,
  number: number,
  input: ForgeEnqueueInput,
): Promise<ForgeEnqueueResult> {
  if (!Number.isSafeInteger(number) || number < 1 || !SHA_RE.test(input.expectedHeadSha)) {
    return { queued: false, status: 409, code: 'invalid-input', error: 'A valid pull request number and 40-character expected head SHA are required.' };
  }
  const key = `${project.repoRoot}:${number}`;
  if (mergeInflight.has(key)) return { queued: false, status: 409, code: 'concurrent', error: 'A merge is already in progress.' };
  mergeInflight.add(key);
  let current: ForgePrMergeState | undefined;
  try {
    if (input.canProceed?.() === false) return { queued: false, status: 409, code: 'cancelled', error: 'Automatic merging was cancelled.' };
    const ref = await canonicalRepoRef(project, repoRef);
    const fresh = await fetchPrMergeState(project, ref, number, true);
    if (input.canProceed?.() === false) return { queued: false, status: 409, code: 'cancelled', error: 'Automatic merging was cancelled.' };
    if (!fresh.available) return { queued: false, status: 502, error: fresh.reason };
    current = fresh.mergeState;
    const preflight = enqueuePreflight(current, input);
    if (preflight) return { queued: false, ...preflight };
    const ciConflict = await queueActiveCiFailure(project, ref, current, input);
    if (ciConflict) return { queued: false, ...ciConflict };
    if (productEnv('DRY_RUN') === '1') {
      evictGithubProjectCaches(project);
      return { queued: true, number, url: current.url, queueEntryId: 'MQE_dryrun' };
    }
    if (!ref) return { queued: false, status: 404, error: 'GitHub repository not found.' };
    if (input.canProceed?.() === false) return { queued: false, status: 409, code: 'cancelled', error: 'Automatic merging was cancelled.' };
    return await executeEnqueueGraphql(project, ref, number, input.expectedHeadSha.toLowerCase(), current, input.canProceed);
  } catch (error) {
    return { queued: false, ...classifyQueueMutationError(error, githubCallLogin(project.login).gate, 'GitHub could not enqueue the pull request.', current) };
  } finally {
    mergeInflight.delete(key);
  }
}

async function executeEnableAutoMergeGraphql(
  project: GithubProject,
  repoRef: GithubRepoRef,
  number: number,
  expectedSha: string,
  method: ForgeMergeMethod | undefined,
  current: ForgePrMergeState,
  canProceed?: () => boolean,
): Promise<ForgeEnableAutoMergeResult> {
  const pullRequestId = await resolvePullRequestNodeId(project, repoRef, number, canProceed);
  if (canProceed?.() === false) return { enabled: false, status: 409, code: 'cancelled', error: 'Automatic merging was cancelled.' };
  if (!pullRequestId) return { enabled: false, status: 404, error: 'Pull request not found.' };
  const query = method ? ENABLE_AUTO_MERGE_WITH_METHOD_MUTATION : ENABLE_AUTO_MERGE_MUTATION;
  const variables: Record<string, string | number> = method
    ? { pullRequestId, expectedHeadOid: expectedSha, mergeMethod: GRAPHQL_MERGE_METHOD[method] }
    : { pullRequestId, expectedHeadOid: expectedSha };
  const out = await runGatedGraphql(project, query, variables, canProceed);
  const parsed = enableAutoMergeResponseSchema.parse(JSON.parse(out));
  if (parsed.errors?.length) {
    return { enabled: false, ...classifyGraphqlMutationMessage(parsed.errors[0]!.message, githubCallLogin(project.login).gate, current) };
  }
  const pr = parsed.data?.enablePullRequestAutoMerge?.pullRequest;
  if (!pr || (pr.autoMergeRequest == null && pr.isInMergeQueue !== true)) {
    return { enabled: false, status: 409, code: 'github-blocked', error: 'GitHub refused to enable auto-merge on the pull request.', current };
  }
  evictGithubProjectCaches(project);
  return { enabled: true, number, url: current.url, ...(method ? { method } : {}) };
}

export async function enablePullRequestAutoMerge(
  project: GithubProject,
  repoRef: GithubRepoRef | null,
  number: number,
  input: ForgeEnableAutoMergeInput,
): Promise<ForgeEnableAutoMergeResult> {
  if (!Number.isSafeInteger(number) || number < 1 || !SHA_RE.test(input.expectedHeadSha)) {
    return { enabled: false, status: 409, code: 'invalid-input', error: 'A valid pull request number and 40-character expected head SHA are required.' };
  }
  const key = `${project.repoRoot}:${number}`;
  if (mergeInflight.has(key)) return { enabled: false, status: 409, code: 'concurrent', error: 'A merge is already in progress.' };
  mergeInflight.add(key);
  let current: ForgePrMergeState | undefined;
  try {
    if (input.canProceed?.() === false) return { enabled: false, status: 409, code: 'cancelled', error: 'Automatic merging was cancelled.' };
    const ref = await canonicalRepoRef(project, repoRef);
    const fresh = await fetchPrMergeState(project, ref, number, true);
    if (input.canProceed?.() === false) return { enabled: false, status: 409, code: 'cancelled', error: 'Automatic merging was cancelled.' };
    if (!fresh.available) return { enabled: false, status: 502, error: fresh.reason };
    current = fresh.mergeState;
    const preflight = enableAutoMergePreflight(current, input);
    if (preflight) return { enabled: false, ...preflight };
    const ciConflict = await queueActiveCiFailure(project, ref, current, input);
    if (ciConflict) return { enabled: false, ...ciConflict };
    if (productEnv('DRY_RUN') === '1') {
      evictGithubProjectCaches(project);
      return { enabled: true, number, url: current.url, ...(input.method ? { method: input.method } : {}) };
    }
    if (!ref) return { enabled: false, status: 404, error: 'GitHub repository not found.' };
    if (input.canProceed?.() === false) return { enabled: false, status: 409, code: 'cancelled', error: 'Automatic merging was cancelled.' };
    return await executeEnableAutoMergeGraphql(project, ref, number, input.expectedHeadSha.toLowerCase(), input.method, current, input.canProceed);
  } catch (error) {
    return { enabled: false, ...classifyQueueMutationError(error, githubCallLogin(project.login).gate, 'GitHub could not enable auto-merge on the pull request.', current) };
  } finally {
    mergeInflight.delete(key);
  }
}

type ReadyPullRequestInput = { expectedHeadSha: string; expectedHeadRef: string; canProceed?: () => boolean };

function readyCancelledResult(): ForgePrMergeStateResult {
  return { available: false, reason: 'Marking the pull request ready was cancelled.' };
}

function readyPullRequestInputInvalid(number: number, input: ReadyPullRequestInput): boolean {
  return !Number.isSafeInteger(number) || number < 1 || !/^[0-9a-f]{40}$/.test(input.expectedHeadSha) || !input.expectedHeadRef;
}

function readyPullRequestIdentityConflict(
  pr: { number: number; url: string; state: string; isDraft: boolean; headRefName: string; headRefOid: string },
  repoRef: GithubRepoRef,
  number: number,
  input: ReadyPullRequestInput,
): ForgePrMergeStateResult | null {
  if (!matchesGithubPullRequest({ ...repoRef, number }, pr)) return { available: false, reason: 'GitHub returned a different pull request.' };
  if (pr.headRefOid !== input.expectedHeadSha) return { available: false, reason: 'The pull request head changed.' };
  if (pr.headRefName !== input.expectedHeadRef) return { available: false, reason: 'The pull request branch changed.' };
  if (pr.state !== 'OPEN') return { available: false, reason: 'The pull request is no longer open.' };
  return null;
}

async function markDraftPullRequestReady(
  project: GithubProject,
  repoRef: GithubRepoRef,
  number: number,
  input: ReadyPullRequestInput,
): Promise<ForgePrMergeStateResult | null> {
  await ghOfProject(project, ['pr', 'ready', String(number), '--repo', ghRepository(repoRef)], input.canProceed);
  evictGithubProjectCaches(project);
  if (input.canProceed?.() === false) return readyCancelledResult();
  return null;
}

async function readyPullRequestOwnership(
  project: GithubProject,
  repoRef: GithubRepoRef | null,
  number: number,
  input: ReadyPullRequestInput,
): Promise<ForgePrMergeStateResult | null> {
  if (!repoRef) return { available: false, reason: 'GitHub remote could not be resolved' };
  const pr = mergePrSchema.pick({ number: true, url: true, state: true, isDraft: true, headRefName: true, headRefOid: true }).parse(JSON.parse(await ghOfProject(project, [
    'pr', 'view', String(number), '--repo', ghRepository(repoRef), '--json', 'number,url,state,isDraft,headRefName,headRefOid',
  ])));
  if (input.canProceed?.() === false) return readyCancelledResult();
  const identity = readyPullRequestIdentityConflict(pr, repoRef, number, input);
  if (identity) return identity;
  if (!pr.isDraft) return null;
  return markDraftPullRequestReady(project, repoRef, number, input);
}

async function refreshReadyPullRequestState(
  project: GithubProject,
  repoRef: GithubRepoRef | null,
  number: number,
  input: ReadyPullRequestInput,
): Promise<ForgePrMergeStateResult> {
  const fresh = await fetchPrMergeState(project, repoRef, number, true);
  if (input.canProceed?.() === false) return readyCancelledResult();
  if (fresh.available && fresh.mergeState.headSha !== input.expectedHeadSha) return { available: false, reason: 'The pull request head changed.' };
  if (fresh.available && fresh.mergeState.headRef !== input.expectedHeadRef) return { available: false, reason: 'The pull request branch changed.' };
  return fresh;
}

/** gh has no compare-and-swap ready operation. Check ownership immediately before marking ready,
 * then refresh again; the later merge has its own head guard and GitHub's atomic SHA check. */
export async function readyPullRequest(
  project: GithubProject,
  repoRef: GithubRepoRef | null,
  number: number,
  input: ReadyPullRequestInput,
): Promise<ForgePrMergeStateResult> {
  if (readyPullRequestInputInvalid(number, input)) {
    return { available: false, reason: 'A valid pull request, head SHA and task branch are required.' };
  }
  const key = `${project.repoRoot}:${number}`;
  if (mergeInflight.has(key)) return { available: false, reason: 'A pull request mutation is already in progress.' };
  mergeInflight.add(key);
  try {
    if (input.canProceed?.() === false) return readyCancelledResult();
    const ref = await canonicalRepoRef(project, repoRef);
    if (productEnv('DRY_RUN') !== '1') {
      const ownership = await readyPullRequestOwnership(project, ref, number, input);
      if (ownership) return ownership;
    }
    return await refreshReadyPullRequestState(project, ref, number, input);
  } catch (error) {
    if (error instanceof MutationCancelledError) return readyCancelledResult();
    return { available: false, reason: error instanceof GithubLoginUnusableError ? error.message : 'GitHub could not mark the pull request ready for review.' };
  } finally {
    mergeInflight.delete(key);
  }
}

/** Strict archive authority: no partial GraphQL success, redirects, guessed identity or date. */
export async function fetchMergedPullRequests(runGraphql: GraphqlRunner, identities: readonly ArchivePullRequestIdentity[], loginKey: string | undefined): Promise<MergedPullRequest[]> {
  const repositories = new Map<string, ArchivePullRequestIdentity[]>();
  // GitHub answers for github.com only; a PR of another host is never sent to it.
  for (const identity of new Map(identities.filter(pr => pullRequestHost(pr) === DEFAULT_PULL_REQUEST_HOST).map(pr => [pullRequestKey(pr), pr])).values()) {
    const key = `${identity.owner}/${identity.repo}`;
    repositories.set(key, [...(repositories.get(key) ?? []), identity]);
  }
  const merged: MergedPullRequest[] = [];
  for (const [repository, prs] of repositories) {
    for (let offset = 0; offset < prs.length; offset += 25) {
      const chunk = prs.slice(offset, offset + 25);
      const response = await mergedPullRequestChunk(runGraphql, chunk);
      const parsed = z.object({ errors: z.array(z.unknown()).optional(), data: z.object({ repository: z.object({ nameWithOwner: z.string() }).passthrough().nullable() }) }).safeParse(response);
      if (!parsed.success || parsed.data.errors?.length || parsed.data.data.repository?.nameWithOwner.toLowerCase() !== repository.toLowerCase()) continue;
      for (const pr of chunk) {
        const fact = mergedPullRequestObservations.observe(loginKey, pr, parsed.data.data.repository[`pr${pr.number}`]);
        if (fact) merged.push(fact);
      }
    }
  }
  return merged;
}

export async function lookupMergedPullRequests(project: GithubProject, identities: ArchivePullRequestIdentity[], signal: AbortSignal): Promise<MergedPullRequest[]> {
  signal.throwIfAborted();
  if (productEnv('DRY_RUN') === '1') return [];
  const unique = [...new Map(identities.map(pr => [pullRequestKey(pr), pr])).values()];
  const context = githubContext(project);
  const known = unique.flatMap(pr => mergedPullRequestObservations.get(context.login.key, pr) ?? []);
  const missing = unique.filter(pr => !mergedPullRequestObservations.get(context.login.key, pr));
  if (missing.length === 0) return known;
  const fetched = await fetchMergedPullRequests(async (query, variables) => {
    const args = ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${query}`];
    for (const [key, value] of Object.entries(variables)) args.push('-f', `${key}=${value}`);
    return runGithubRequest(context.login, login => gh(project.repoRoot, args, 15_000, signal, { ...context, login }), { signal, whenPaused: 'throw' });
  }, missing, context.login.key);
  return [...known, ...fetched];
}
