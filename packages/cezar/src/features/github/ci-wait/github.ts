import { productEnv } from '../../../core/product-env.ts';
import { spawn } from 'node:child_process';
import { ForgeRateLimitedError, z } from '@hearsay-tools/squawk/plugin';
import { matchesGithubPullRequest, mergedPullRequestObservations } from '../merge-observations.ts';
import { checkVerdict, type CheckVerdict } from '../github-check-verdict.ts';
import { parseSupersededRuns, replaceSupersededRuns, supersededChecksArgs, type CheckRun } from '../github-superseded-checks.ts';
import { mergeProgressArgs, mergeProgressResponseSchema, mergeRequestObservation, type GithubMergeRequest } from './merge-progress.ts';
import {
  MAX_THREAD_PAGES,
  buildFeedbackDelta,
  buildFeedbackFingerprint,
  chunkIds,
  deltaNodeIds,
  feedbackLevel1Args,
  feedbackLevel1ResponseSchema,
  feedbackLevel2Args,
  feedbackLevel2ResponseSchema,
  feedbackThreadsPageArgs,
  level1ThreadsPageSchema,
  lifecycleFromPr,
  lifecycleQueryArgs,
  lifecycleResponseSchema,
  toThreadFingerprints,
  type ParsedLevel1Pr,
  type ParsedLevel2Response,
} from './feedback.ts';
import { ghCommand, githubCallLogin, GITHUB_REQUEST_LIMIT, GithubLoginChangedError, GithubLoginUnusableError, HOST_LOGIN, isGithubRateLimit, runGithubRequest, type GithubAdmission, type GithubCallLogin, type GithubRequestGate } from '../../../core/github-request-gate.ts';
import type { ForgeProjectLogin } from '@hearsay-tools/squawk/plugin';
import { ciPrIdentitySchema, ciWaitRequestSchema, type CiPrIdentity, type CiWaitErrorCode } from '@hearsay-tools/squawk/plugin/contract/ci-wait';
import {
  PrWaitError,
  type ForgeCheck,
  type ForgeFeedbackReadOptions,
  type ForgePrFeedbackObservation,
  type ForgePrLifecycle,
  type ForgePrWaitMethods,
  type ForgeReviewThreadFingerprint,
  type ForgeRunFailure,
  type ForgeWorkflowRuns,
} from '../../../core/forge-pr-wait.ts';
import type { PrWaitPort } from '../../../core/forge-pr-wait.ts';

export const CI_QUERY_TIMEOUT_MS = 10_000;
/** `gh pr checks --watch --interval`, in seconds. Not the query timeout. */
export const CI_WATCH_INTERVAL_SECONDS = 30;
export const CI_QUERY_LIMIT = GITHUB_REQUEST_LIMIT;
export const CI_OUTPUT_LIMIT = 64 * 1024;
export const CI_TERMINATE_MS = 2_000;

/** A GitHub PR wait failure. */
export class CiGithubError extends PrWaitError {
  constructor(code: CiWaitErrorCode, message: string, transient = false, retryAfterMs?: number) { super(code, message, transient, retryAfterMs); }
}

// The helper owns gh's process group and observes the controller-owned stdin pipe.
// EOF (including controller SIGKILL) initiates termination without trusting persisted PIDs.
// Keep this inline so the installed JS artifact carries the helper without another asset.
export const CI_PROCESS_WRAPPER = String.raw`
const { spawn } = require('node:child_process');
const command = JSON.parse(process.argv[1]);
const child = spawn(command.file, command.args, { detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let stopping = false, escalation, spawnFailed = false;
function kill(force) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const args = ['/PID', String(child.pid), '/T']; if (force) args.push('/F');
    spawn('taskkill', args, {stdio:'ignore',windowsHide:true}).on('error',()=>{});
  } else { try { process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM'); } catch {} }
}
function stop() {
 if (stopping) return; stopping = true; kill(false);
 escalation = setTimeout(() => kill(true), ${CI_TERMINATE_MS});
}
process.stdin.resume(); process.stdin.on('end', stop); process.on('SIGTERM', stop); process.on('SIGINT', stop);
process.stdout.on('error', stop); process.stderr.on('error', stop);
child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
child.on('error', () => { spawnFailed = true; });
// A grandchild can retain the leader's stdout after exit; close alone would wait forever.
child.on('exit', () => kill(true));
child.on('close', code => { clearTimeout(escalation); process.exit(spawnFailed ? 127 : code === null ? 143 : code); });
`;
const dryRunCommand = String.raw`
const args = process.argv.slice(1);
if (args[1] === 'view') {
 const url = args[2].startsWith('https:') ? args[2] : 'https://' + args[args.indexOf('--repo')+1] + '/pull/' + args[2];
 console.log(JSON.stringify({url, number:Number(url.split('/').pop()), headRefOid:'a'.repeat(40),mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',state:'MERGED',mergedAt:'2026-01-01T00:00:00Z',mergeCommit:{oid:'b'.repeat(40)}}));
} else if (args[0] === 'api' && args[1] === 'graphql') console.log(JSON.stringify({head:'a'.repeat(40),mergeable:'MERGEABLE',mergeStateStatus:'CLEAN',contexts:[['c',1,'Dry-run checks','CI','COMPLETED','SUCCESS','2026-01-01T00:00:00Z','',false,'pull_request']]}));
else if (args[0] === 'api') console.log(JSON.stringify({total_count:0,workflow_runs:[]}));
else if (!args.includes('--watch')) console.log(JSON.stringify([{name:'Dry-run checks',state:'SUCCESS',bucket:'pass',link:''}]));
`;
export type CiCommandResult = { code: number; stdout: string; stderr: string };
export type CiCommandOptions = { file: string; args: string[] };

/** Environment stays inherited, matching the existing forge gh resolver (including GH_TOKEN/GITHUB_TOKEN). */
export async function runCiCommand(command: CiCommandOptions, signal: AbortSignal, discardOutput = false, env: NodeJS.ProcessEnv = process.env, cwd?: string): Promise<CiCommandResult> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', CI_PROCESS_WRAPPER, JSON.stringify(command)], { env, cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '', stderr = '', bytes = 0;
    let failure: unknown;
    const abort = () => { failure ??= signal.reason; child.stdin.end(); };
    signal.addEventListener('abort', abort, { once: true });
    // Closing stdin asks the wrapper to terminate and await the owned process tree.
    const capture = (chunk: Buffer, error: boolean) => {
      if (!error && discardOutput) return;
      bytes += chunk.length;
      if (bytes > CI_OUTPUT_LIMIT) { failure ??= new CiGithubError('output_limit', 'GitHub output exceeded 64 KiB; narrow the PR check set and retry.'); child.stdin.end(); return; }
      if (error) stderr += chunk.toString(); else stdout += chunk.toString();
    };
    child.stdout.on('data', (chunk: Buffer) => capture(chunk, false));
    child.stderr.on('data', (chunk: Buffer) => capture(chunk, true));
    child.stdin.on('error', () => {});
    child.on('error', () => { failure = new CiGithubError('gh_missing', 'Unable to launch GitHub CLI; install gh and retry.'); });
    child.on('close', code => {
      signal.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else resolve({ code: code ?? 143, stdout, stderr });
    });
    if (signal.aborted) abort();
  });
}

const metadataSchema = z.object({
  url: z.string(), number: z.number().int().positive(), headRefOid: z.string().regex(/^[0-9a-f]{40}$/i),
  mergeable: z.string().nullish().transform(value => value === 'MERGEABLE' || value === 'CONFLICTING' ? value : 'UNKNOWN' as const),
  mergeStateStatus: z.string().nullish().transform(value => (value ?? 'UNKNOWN')
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f-\x9f]/g, '').slice(0, 64)),
});
export type GithubPrMetadata = Pick<z.infer<typeof metadataSchema>, 'mergeable' | 'mergeStateStatus'> & { headSha: string };
// hearsay-tools/cezarion#1425: what a merge wait reads. An unknown state reads as still open.
const mergeStateSchema = z.object({
  state: z.string().nullish().transform(value => value === 'MERGED' || value === 'CLOSED' ? value : 'OPEN' as const),
  mergedAt: z.iso.datetime({ offset: true }).nullish(),
  mergeCommit: z.object({ oid: z.string().regex(/^[0-9a-f]{40}$/i) }).nullish(),
});
export type GithubPrMergeState = GithubPrMetadata & { state: 'OPEN' | 'CLOSED' | 'MERGED'; mergedAt?: string; mergeCommitSha?: string };
const METADATA_FIELDS = 'url,number,headRefOid,mergeable,mergeStateStatus';
/**
 * One check of the watched commit: the newest run of its name in its workflow (hearsay-tools/squawk#3972).
 * `bucket` follows the conclusion whenever GitHub has one, so a run whose status stayed `in_progress`
 * after it concluded is settled; `stale` marks that record. `required` is GitHub's required flag for
 * this PR; a test double may leave it out.
 */
export type GithubCheck = ForgeCheck;
// [type, id, name, workflow, status, conclusion, startedAt, link, required, event]
const checkTupleSchema = z.tuple([z.enum(['c', 's']), z.number().int().nonnegative(), z.string(), z.string(), z.string(), z.string(), z.string(), z.string(), z.boolean(), z.string()]);
/** One compacted check row on the wire, as `checksQueryArgs`'s `--jq` program prints it. */
export type GithubCheckTuple = z.infer<typeof checkTupleSchema>;
/** One page of `checksQueryArgs`, compacted by its `--jq` program. */
const checksPageSchema = z.object({
  head: z.string().regex(/^[0-9a-f]{40}$/i),
  mergeable: metadataSchema.shape.mergeable,
  mergeStateStatus: metadataSchema.shape.mergeStateStatus,
  contexts: z.array(checkTupleSchema),
});
// [id, status, head matches, workflow id, conclusion, workflow name, event]
const runTupleSchema = z.tuple([z.number().int().positive(), z.string().min(1), z.boolean(), z.number().int().nonnegative(), z.string().nullable(), z.string(), z.string()]);
/** One compacted workflow run row on the wire. */
export type GithubRunTuple = z.infer<typeof runTupleSchema>;
const workflowPagesSchema = z.array(z.object({
  total_count: z.number().int().nonnegative(),
  workflow_runs: z.array(runTupleSchema),
})).min(1);
function parseJson<T>(text: string, schema: z.ZodType<T>): T {
  try { return schema.parse(JSON.parse(text)); } catch { throw new CiGithubError('malformed_data', 'GitHub returned malformed structured data; update gh and retry.'); }
}
const rateLimitedReply = (result: CiCommandResult): boolean => result.code !== 0 && isGithubRateLimit(result.stderr);
function commandError(result: CiCommandResult): CiGithubError {
  // Only classify stderr: never forward potentially credential-bearing external diagnostics.
  if (result.code === 127) return new CiGithubError('gh_missing', 'GitHub CLI is unavailable; install gh and retry.');
  if (isGithubRateLimit(result.stderr)) return new CiGithubError('command_failed', 'GitHub query was rate limited; wait and retry.', true);
  if (/401|403|auth|log.?in|token/i.test(result.stderr)) return new CiGithubError('authentication', 'GitHub authentication failed; run gh auth login with access to this repository.');
  if (/404|not found|could not resolve|no pull requests/i.test(result.stderr)) return new CiGithubError('inaccessible_pr', 'PR is inaccessible; verify its URL and repository access.');
  return new CiGithubError('command_failed', 'GitHub query failed; check connectivity and GitHub availability, then retry.', true);
}
/** A login that cannot be used ends the wait, as a refused host login does. A login that changed, a
 *  rate limit on the check, and a failure to reach GitHub for it are transient. */
function loginError(error: unknown): unknown {
  if (error instanceof ForgeRateLimitedError) return new CiGithubError('command_failed', error.message, true, error.until);
  if (!(error instanceof GithubLoginUnusableError)) return error;
  if (error instanceof GithubLoginChangedError) return new CiGithubError('command_failed', error.message, true);
  for (let cause: unknown = error.cause; cause instanceof Error; cause = cause.cause) {
    const { stderr, signal } = cause as { stderr?: unknown; signal?: unknown };
    const unreachable = typeof signal === 'string' || (typeof stderr === 'string' && commandError({ code: 1, stdout: '', stderr }).transient);
    if (unreachable) return new CiGithubError('command_failed', error.message, true);
  }
  return new CiGithubError('authentication', error.message);
}
/** A reply, and the key of the login that got it. */
type LoginReply = CiCommandResult & { loginKey: string | undefined };
/** One bounded workflow query shared by CI waits and strict completion merging. */
export function activeWorkflowRunsArgs(pr: Pick<CiPrIdentity, 'repository' | 'headSha'>): string[] {
  return ['api', '--hostname', 'github.com',
      `repos/${pr.repository}/actions/runs?head_sha=${pr.headSha}&per_page=100`, '--paginate',
      '--jq', `{total_count, workflow_runs: [.workflow_runs[] | [.id, .status, (.head_sha | if type == "string" and test("^[0-9a-fA-F]{40}$") then ascii_downcase == ${JSON.stringify(pr.headSha.toLowerCase())} else null end), .workflow_id, .conclusion, .name, .event]]} | @json`];
}

/** A workflow whose newest run on the head ended without success: no job (`startup_failure`) or `failure`. */
export type GithubRunFailure = ForgeRunFailure;
/** The workflow runs of one head: whether any still runs, and each workflow whose newest run failed. */
export type GithubWorkflowRuns = ForgeWorkflowRuns;

/** Each failed run with its web page, on the PR's host. */
function withRunUrls(runs: GithubWorkflowRuns, pr: CiPrIdentity): GithubWorkflowRuns {
  const origin = new URL(pr.prUrl).origin;
  return { ...runs, failures: runs.failures.map(run => ({ ...run, url: `${origin}/${pr.repository}/actions/runs/${run.id}` })) };
}

export function parseWorkflowRuns(text: string): GithubWorkflowRuns {
  // Compact tuples keep 1000 ordinary runs below the output cap while retaining
  // independent head matching. --jq emits one JSON line per page; --slurp cannot be combined with --jq.
  const pages = parseJson('[' + text.trim().split(/\r?\n/).filter(Boolean).join(',') + ']', workflowPagesSchema);
  const runs = pages.flatMap(page => page.workflow_runs);
  const unique = new Set(runs.map(run => run[0]));
  if (unique.size !== runs.length || unique.size < Math.max(...pages.map(page => page.total_count))) {
    throw new CiGithubError('malformed_data', 'GitHub returned an incomplete workflow run list; retry the CI wait.');
  }
  const head = runs.filter(([, , headMatches]) => headMatches);
  // A rerun keeps its run id and a newer trigger gets a higher one: the highest id is the newest run
  // of a workflow for one event. A push run and a pull_request run of one workflow both count.
  const newest = new Map<string, (typeof head)[number]>();
  for (const run of head) {
    const key = JSON.stringify([run[3], run[6]]);
    if ((newest.get(key)?.[0] ?? 0) < run[0]) newest.set(key, run);
  }
  const failures = [...newest.values()].flatMap(([id, , , , conclusion, workflow]): GithubRunFailure[] =>
    conclusion === 'startup_failure' || conclusion === 'failure' ? [{ id, workflow, conclusion }] : []);
  return { active: head.some(([, status]) => status !== 'completed'), failures };
}

export function parseActiveWorkflowRuns(text: string): boolean {
  return parseWorkflowRuns(text).active;
}

const CHECKS_QUERY = `query($owner:String!,$repo:String!,$number:Int!,$sha:GitObjectID!,$endCursor:String){repository(owner:$owner,name:$repo){
pullRequest(number:$number){headRefOid mergeable mergeStateStatus}
object(oid:$sha){...on Commit{statusCheckRollup{contexts(first:100,after:$endCursor){pageInfo{hasNextPage endCursor}nodes{__typename
...on CheckRun{databaseId name status conclusion startedAt detailsUrl isRequired(pullRequestNumber:$number) checkSuite{workflowRun{event workflow{name}}}}
...on StatusContext{context state targetUrl createdAt isRequired(pullRequestNumber:$number)}}}}}}}}`;
const CHECKS_JQ = '{head: .data.repository.pullRequest.headRefOid, mergeable: .data.repository.pullRequest.mergeable, '
  + 'mergeStateStatus: .data.repository.pullRequest.mergeStateStatus, contexts: [.data.repository.object.statusCheckRollup.contexts.nodes[]? | '
  + 'if .__typename == "CheckRun" then ["c", (.databaseId // 0), .name, (.checkSuite.workflowRun.workflow.name // ""), .status, (.conclusion // ""), (.startedAt // ""), (.detailsUrl // ""), (.isRequired == true), (.checkSuite.workflowRun.event // "")] '
  + 'else ["s", 0, .context, "", .state, "", (.createdAt // ""), (.targetUrl // ""), (.isRequired == true), ""] end]} | @json';
/** The PR's head and mergeability with every check of the watched commit, in one paginated query. */
export function checksQueryArgs(pr: Pick<CiPrIdentity, 'repository' | 'prNumber' | 'headSha'>): string[] {
  const [owner, repo] = pr.repository.split('/');
  // -f keeps a value a string; gh's -F would read an all-digit owner or SHA as a number.
  return ['api', 'graphql', '--hostname', 'github.com', '--paginate', '-f', `query=${CHECKS_QUERY}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`,
    '-F', `number=${pr.prNumber}`, '-f', `sha=${pr.headSha}`, '--jq', CHECKS_JQ];
}
const REQUIRED_QUERY = `query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){baseRef{
refUpdateRule{requiredStatusCheckContexts}
rules(first:100){nodes{type parameters{...on RequiredStatusChecksParameters{requiredStatusChecks{context}}}}}}}}}`;
const REQUIRED_JQ = '[.data.repository.pullRequest.baseRef // {} | (.refUpdateRule.requiredStatusCheckContexts // [])[], '
  + '(.rules.nodes // [] | .[] | select(.type == "REQUIRED_STATUS_CHECKS") | .parameters.requiredStatusChecks // [] | .[].context)] | @json';
/**
 * The check names the PR's base branch requires (hearsay-tools/squawk#4736): its rulesets'
 * required status checks and the branch protection a reader of the repository may see. GitHub
 * names these before any check of the head exists.
 */
export function requiredContextsArgs(pr: Pick<CiPrIdentity, 'repository' | 'prNumber'>): string[] {
  const [owner, repo] = pr.repository.split('/');
  return ['api', 'graphql', '--hostname', 'github.com', '-f', `query=${REQUIRED_QUERY}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`,
    '-F', `number=${pr.prNumber}`, '--jq', REQUIRED_JQ];
}
export function parseRequiredContexts(text: string): string[] {
  return [...new Set(parseJson(text, z.array(z.string().min(1))))];
}
/** gh's buckets (pkg/cmd/pr/checks/aggregate.go). As in gh, a state it does not know stays pending, so no wait settles on it. */
const BUCKETS: Record<CheckVerdict, GithubCheck['bucket']> = {
  passed: 'pass', skipped: 'skipping', failed: 'fail', cancelled: 'cancel', pending: 'pending', unknown: 'pending',
};
function bucketOf(state: string): GithubCheck['bucket'] {
  return BUCKETS[checkVerdict(state)];
}
/** The PR as one checks query sees it: its head, mergeability and the newest run of each check. */
export type GithubChecksObservation = GithubPrMetadata & { checks: GithubCheck[] };
export function parseChecksObservation(text: string): GithubChecksObservation {
  const pages = parseJson('[' + text.trim().split(/\r?\n/).filter(Boolean).join(',') + ']', z.array(checksPageSchema).min(1));
  // Check run ids only grow, so the highest id is the newest run of a name, queued runs included.
  const newest = new Map<string, { row: GithubCheck; id: number }>();
  for (const [type, id, name, workflow, status, conclusion, startedAt, link, required, event] of pages.flatMap(page => page.contexts)) {
    const state = type === 'c' && conclusion ? conclusion : status;
    const row: GithubCheck = { name, state, link, bucket: bucketOf(state), workflow, startedAt, required,
      ...(type === 'c' && conclusion && status !== 'COMPLETED' ? { stale: true } : {}) };
    // gh's grouping (pkg/cmd/pr/checks/aggregate.go): a push run and a pull_request run stay apart.
    const key = JSON.stringify([type, workflow, event, name]);
    if ((newest.get(key)?.id ?? -1) < id) newest.set(key, { row, id });
  }
  const { head, mergeable, mergeStateStatus } = pages[0]!;
  return { headSha: head.toLowerCase(), mergeable, mergeStateStatus, checks: [...newest.values()].map(entry => entry.row) };
}

/** The check names whose cancelled row a later run may have replaced: runs of a workflow, not status contexts. */
export function cancelledCheckNames(checks: readonly GithubCheck[]): string[] {
  return [...new Set(checks.filter(check => check.bucket === 'cancel' && check.workflow).map(check => check.name))];
}
function rowRun(check: GithubCheck): CheckRun {
  return { name: check.name, workflow: check.workflow ?? '', startedAt: check.startedAt ?? '', cancelled: check.bucket === 'cancel',
    status: check.state, conclusion: check.state, link: check.link };
}
/** The row a replacing run shows in place of the cancelled `check`, with its required flag. */
function replacementRow(run: CheckRun, check: GithubCheck): GithubCheck {
  const state = run.conclusion || run.status;
  return { name: check.name, state, link: run.link, bucket: bucketOf(state), workflow: run.workflow, startedAt: run.startedAt,
    ...(check.required !== undefined ? { required: check.required } : {}),
    ...(run.conclusion && run.status !== 'COMPLETED' ? { stale: true } : {}) };
}
/** The rows with each cancelled row that a later row or `extra` run replaced dropped or shown as that run. */
export function replaceSupersededChecks(checks: GithubCheck[], extra: readonly CheckRun[]): GithubCheck[] {
  return replaceSupersededRuns(checks, extra, rowRun, replacementRow);
}

/** The GitHub PR wait reads (hearsay-tools/squawk#4474). A test passes the client as the watcher's port. */
export class GithubCiClient implements PrWaitPort {
  readonly forge = 'github';
  readonly label = 'GitHub';
  private readonly gate: GithubRequestGate | undefined;
  readonly login: ForgeProjectLogin;
  /** What runs in place of `gh`. */
  private readonly command: CiCommandOptions | undefined;
  private readonly env: NodeJS.ProcessEnv;
  private readonly cwd?: string | undefined;
  /** `login` is the login of the project that waits. `gate` replaces the gate of that login. */
  constructor(options: { command?: CiCommandOptions; env?: NodeJS.ProcessEnv; cwd?: string | undefined; gate?: GithubRequestGate; login?: ForgeProjectLogin | undefined } = {}) {
    this.gate = options.gate;
    this.login = options.login ?? HOST_LOGIN;
    this.env = options.env ?? process.env;
    this.command = options.command ?? (productEnv('DRY_RUN', this.env) === '1' ? { file: process.execPath, args: ['-e', dryRunCommand] } : undefined);
    this.cwd = options.cwd;
  }
  /** The login of one request. The reason of a login that cannot be used reaches the agent. */
  private callLogin(): GithubCallLogin {
    const login = githubCallLogin(this.login);
    return { ...login, gate: this.gate ?? login.gate };
  }
  private async request(login: GithubCallLogin, run: (checked: GithubCallLogin) => Promise<CiCommandResult>, options: GithubAdmission): Promise<CiCommandResult> {
    try { return await runGithubRequest(login, run, { ...options, rateLimited: rateLimitedReply }); }
    catch (error) { throw loginError(error); }
  }
  /**
   * One bounded gh query through the GitHub request gate, holding one of its permits. A rate-limit
   * pause is waited out before the ten-second bound starts.
   */
  private async query(args: string[], signal: AbortSignal): Promise<LoginReply> {
    const login = this.callLogin();
    (await login.gate.admit({ signal, permit: false }))();
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(CI_QUERY_TIMEOUT_MS)]);
    try {
      const reply = await this.request(login, checked => this.runCommand(args, bounded, checked), { signal: bounded, permit: true });
      return { ...reply, loginKey: login.key }; }
    catch (error) { if (!signal.aborted && bounded.aborted) throw new CiGithubError('query_timeout', 'GitHub query exceeded ten seconds; check connectivity and retry.', true); throw error; }
  }
  /** Run one gh command under a held query permit. */
  protected runCommand(args: string[], signal: AbortSignal, login: GithubCallLogin): Promise<CiCommandResult> {
    return this.runLoginCommand(args, signal, login, false);
  }
  private async runLoginCommand(args: string[], signal: AbortSignal, login: GithubCallLogin, discardOutput: boolean): Promise<CiCommandResult> {
    const { file, env } = await ghCommand(login, this.env);
    const command = this.command ?? { file, args: [] };
    return runCiCommand({ file: command.file, args: [...command.args, ...args] }, signal, discardOutput, env, this.cwd);
  }
  private async readMetadata(prUrl: string, signal: AbortSignal, merge = false): Promise<CiPrIdentity & GithubPrMetadata & Pick<LoginReply, 'loginKey'> & { raw: unknown }> {
    if (!ciWaitRequestSchema.safeParse({pr: prUrl}).success) throw new CiGithubError('invalid_request', 'Provide an HTTPS GitHub pull request URL.');
    const supplied = new URL(prUrl);
    if (supplied.hostname !== 'github.com') throw new CiGithubError('unsupported_host', 'This GitHub Enterprise host is not recognized by the forge configuration; use github.com or configure supported forge authentication.');
    const response = await this.query(['pr', 'view', prUrl, '--json', merge ? `${METADATA_FIELDS},state,mergedAt,mergeCommit` : METADATA_FIELDS], signal);
    if (response.code !== 0) throw commandError(response);
    const metadata = parseJson(response.stdout, metadataSchema);
    const raw: unknown = merge ? JSON.parse(response.stdout) : undefined;
    const validUrl = ciWaitRequestSchema.safeParse({pr:metadata.url});
    if (!validUrl.success) throw new CiGithubError('malformed_data', 'GitHub returned an invalid canonical PR URL.');
    const url = new URL(metadata.url);
    const parts = url.pathname.split('/');
    const suppliedParts = supplied.pathname.split('/');
    if (!matchesGithubPullRequest({ owner: suppliedParts[1]!, repo: suppliedParts[2]!, number: Number(suppliedParts[4]) }, metadata)) throw new CiGithubError('malformed_data', 'GitHub returned inconsistent PR identity.');
    return { ...ciPrIdentitySchema.parse({ prUrl: metadata.url, repository: `${parts[1]}/${parts[2]}`, prNumber: metadata.number, headSha: metadata.headRefOid }),
      mergeable: metadata.mergeable, mergeStateStatus: metadata.mergeStateStatus, loginKey: response.loginKey, raw };
  }
  async resolve(pr: string, signal: AbortSignal): Promise<CiPrIdentity> {
    const { prUrl, repository, prNumber, headSha } = await this.readMetadata(pr, signal);
    return { prUrl, repository, prNumber, headSha };
  }
  /** The PR's state for a merge wait, in one bounded query with its head and mergeability. */
  async mergeState(pr: CiPrIdentity, signal: AbortSignal): Promise<GithubPrMergeState> {
    const { headSha, mergeable, mergeStateStatus, repository, prNumber, loginKey, raw } = await this.readMetadata(pr.prUrl, signal, true);
    const parsed = mergeStateSchema.safeParse(raw);
    if (!parsed.success) throw new CiGithubError('malformed_data', 'GitHub returned malformed structured data; update gh and retry.');
    const { state, mergedAt, mergeCommit } = parsed.data;
    const [owner, repo] = repository.split('/');
    if (productEnv('DRY_RUN', this.env) !== '1') mergedPullRequestObservations.observe(loginKey, { owner: owner!, repo: repo!, number: prNumber }, raw);
    return { headSha, mergeable, mergeStateStatus, state, ...(mergedAt ? { mergedAt } : {}), ...(mergeCommit ? { mergeCommitSha: mergeCommit.oid.toLowerCase() } : {}) };
  }
  /** Opt-in merge supervision: current pending state and its last lifecycle event, one bounded read. */
  async mergeProgress(pr: CiPrIdentity, signal: AbortSignal): Promise<GithubPrMergeState & { mergeRequest: GithubMergeRequest }> {
    const parsedUrl = ciWaitRequestSchema.safeParse({ pr: pr.prUrl });
    if (!parsedUrl.success) throw new CiGithubError('invalid_request', 'Provide an HTTPS GitHub pull request URL.');
    if (new URL(pr.prUrl).hostname !== 'github.com') throw new CiGithubError('unsupported_host', 'Merge supervision supports github.com.');
    if (productEnv('DRY_RUN', this.env) === '1') return { ...await this.mergeState(pr, signal), mergeRequest: { isInMergeQueue: false, autoMergeEnabled: false } };
    const response = await this.query(mergeProgressArgs(pr), signal);
    if (response.code !== 0) throw commandError(response);
    const raw = parseJson(response.stdout, mergeProgressResponseSchema).data.repository.pullRequest;
    const metadata = metadataSchema.safeParse(raw);
    const merge = mergeStateSchema.safeParse(raw);
    const [owner, repo] = pr.repository.split('/');
    if (!metadata.success || !merge.success || !matchesGithubPullRequest({ owner: owner!, repo: repo!, number: pr.prNumber }, raw)) {
      throw new CiGithubError('malformed_data', 'GitHub returned inconsistent merge progress; inspect the PR and retry.');
    }
    mergedPullRequestObservations.observe(response.loginKey, { owner: owner!, repo: repo!, number: pr.prNumber }, raw);
    return { headSha: metadata.data.headRefOid, mergeable: metadata.data.mergeable, mergeStateStatus: metadata.data.mergeStateStatus,
      state: merge.data.state, ...(merge.data.mergedAt ? { mergedAt: merge.data.mergedAt } : {}),
      ...(merge.data.mergeCommit ? { mergeCommitSha: merge.data.mergeCommit.oid.toLowerCase() } : {}), mergeRequest: mergeRequestObservation(raw) };
  }
  /** Non-PR Actions reads share the same gate, output cap and abortable command as PR checks. */
  async readActions(path: string, fields: string, signal: AbortSignal, paginate = false): Promise<string> {
    const args = ['api', '--hostname', 'github.com', path, ...(paginate ? ['--paginate'] : []), '--jq', `${fields} | @json`];
    const result = await this.query(args, signal);
    if (result.code !== 0) throw commandError(result);
    return result.stdout;
  }
  async workflowRuns(pr: CiPrIdentity, signal: AbortSignal): Promise<GithubWorkflowRuns> {
    const result = await this.query(activeWorkflowRunsArgs(pr), signal);
    if (result.code !== 0) throw commandError(result);
    return withRunUrls(parseWorkflowRuns(result.stdout), pr);
  }
  /** The check names the PR's base branch requires; none in a dry run. */
  async requiredContexts(pr: CiPrIdentity, signal: AbortSignal): Promise<string[]> {
    if (productEnv('DRY_RUN', this.env) === '1') return [];
    const result = await this.query(requiredContextsArgs(pr), signal);
    if (result.code !== 0) throw commandError(result);
    return parseRequiredContexts(result.stdout);
  }
  /** The PR's head and mergeability, and the checks of the watched commit, in one query. */
  async observe(pr: CiPrIdentity, signal: AbortSignal): Promise<GithubChecksObservation> {
    const result = await this.query(checksQueryArgs(pr), signal);
    if (result.code !== 0) throw commandError(result);
    const observed = parseChecksObservation(result.stdout);
    return { ...observed, checks: await this.withoutSupersededCancels(pr, observed.checks, signal) };
  }
  /**
   * The rollup leaves out `pull_request_review_comment` runs (hearsay-tools/squawk#5425), so a cancelled
   * row is checked against every run of its name on the head. A failed or malformed read keeps the rows:
   * a cancellation is never hidden on a guess.
   */
  private async withoutSupersededCancels(pr: CiPrIdentity, checks: GithubCheck[], signal: AbortSignal): Promise<GithubCheck[]> {
    const args = productEnv('DRY_RUN', this.env) === '1' ? undefined : supersededChecksArgs(pr, cancelledCheckNames(checks));
    if (!args) return checks;
    try {
      const result = await this.query(args, signal);
      const extra = result.code === 0 ? parseSupersededRuns(result.stdout) : undefined;
      return extra ? replaceSupersededChecks(checks, extra) : checks;
    } catch (error) {
      if (signal.aborted) throw error;
      return checks;
    }
  }
  private validateGithubPrUrl(prUrl: string, hostMessage: string): void {
    const parsedUrl = ciWaitRequestSchema.safeParse({ pr: prUrl });
    if (!parsedUrl.success) throw new CiGithubError('invalid_request', 'Provide an HTTPS GitHub pull request URL.');
    if (new URL(prUrl).hostname !== 'github.com') throw new CiGithubError('unsupported_host', hostMessage);
  }
  private async paginateReviewThreads(pr: CiPrIdentity, initial: ParsedLevel1Pr['reviewThreads'], signal: AbortSignal): Promise<ForgeReviewThreadFingerprint[]> {
    const threads = toThreadFingerprints(initial.nodes);
    if (initial.totalCount <= 100 || !initial.pageInfo.hasNextPage) return threads;
    let cursor = initial.pageInfo.endCursor;
    const seen = new Set<string>();
    for (let page = 0; page < MAX_THREAD_PAGES; page++) {
      if (!cursor || seen.has(cursor)) throw new CiGithubError('malformed_data', 'GitHub returned incomplete review thread pagination; retry the PR read.');
      seen.add(cursor);
      const response = await this.query(feedbackThreadsPageArgs(pr, cursor), signal);
      if (response.code !== 0) throw commandError(response);
      const next = parseJson(response.stdout, level1ThreadsPageSchema).data.repository.pullRequest.reviewThreads;
      threads.push(...toThreadFingerprints(next.nodes));
      if (!next.pageInfo.hasNextPage) return threads;
      cursor = next.pageInfo.endCursor;
    }
    throw new CiGithubError('malformed_data', 'GitHub review thread pagination exceeded the safety cap; inspect the PR and retry.');
  }
  private async readFeedbackDelta(ids: readonly string[], signal: AbortSignal): Promise<ParsedLevel2Response[]> {
    const responses: ParsedLevel2Response[] = [];
    for (const batch of chunkIds(ids)) {
      const response = await this.query(feedbackLevel2Args(batch), signal);
      if (response.code !== 0) throw commandError(response);
      responses.push(parseJson(response.stdout, feedbackLevel2ResponseSchema));
    }
    return responses;
  }
  /** Full PR lifecycle state in one bounded GraphQL query through GithubRequestGate. */
  async readLifecycle(pr: CiPrIdentity, signal: AbortSignal): Promise<ForgePrLifecycle> {
    this.validateGithubPrUrl(pr.prUrl, 'PR lifecycle supervision supports github.com.');
    if (productEnv('DRY_RUN', this.env) === '1') {
      return { ...await this.mergeState(pr, signal), mergeRequest: { isInMergeQueue: false, autoMergeEnabled: false }, isDraft: false, baseRefName: 'main', reviewDecision: 'NONE' };
    }
    const response = await this.query(lifecycleQueryArgs(pr), signal);
    if (response.code !== 0) throw commandError(response);
    const raw = parseJson(response.stdout, lifecycleResponseSchema).data.repository.pullRequest;
    const [owner, repo] = pr.repository.split('/');
    if (!matchesGithubPullRequest({ owner: owner!, repo: repo!, number: pr.prNumber }, raw)) {
      throw new CiGithubError('malformed_data', 'GitHub returned inconsistent PR lifecycle state; inspect the PR and retry.');
    }
    mergedPullRequestObservations.observe(response.loginKey, { owner: owner!, repo: repo!, number: pr.prNumber }, raw);
    return lifecycleFromPr(raw);
  }
  /** Two-level PR feedback read: cheap Level 1 fingerprint tick, plus Level 2 ID/author delta only on fingerprint change. */
  async readFeedback(pr: CiPrIdentity, signal: AbortSignal, options?: ForgeFeedbackReadOptions): Promise<ForgePrFeedbackObservation> {
    this.validateGithubPrUrl(pr.prUrl, 'PR feedback supervision supports github.com.');
    if (productEnv('DRY_RUN', this.env) === '1') {
      const lifecycle = await this.readLifecycle(pr, signal);
      const fingerprint = buildFeedbackFingerprint(
        {
          url: pr.prUrl, number: pr.prNumber, headRefOid: lifecycle.headSha, baseRefName: lifecycle.baseRefName,
          headRefName: lifecycle.headRefName, isCrossRepository: lifecycle.isCrossRepository,
          isDraft: lifecycle.isDraft, state: lifecycle.state, mergeable: lifecycle.mergeable ?? 'UNKNOWN',
          mergeStateStatus: lifecycle.mergeStateStatus ?? 'UNKNOWN', mergedAt: lifecycle.mergedAt ?? null,
          mergeCommit: lifecycle.mergeCommitSha ? { oid: lifecycle.mergeCommitSha } : null,
          reviewDecision: lifecycle.reviewDecision, isInMergeQueue: false, autoMergeRequest: null,
          timelineItems: { nodes: [] },
          reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          reviews: { nodes: [] },
          comments: { totalCount: 0, nodes: [] },
        },
        [],
      );
      const changed = options?.previous?.digest !== fingerprint.digest;
      return { lifecycle, fingerprint, changed, ...(changed ? { delta: { reviews: [], reviewThreads: [], comments: [] } } : {}) };
    }
    const response = await this.query(feedbackLevel1Args(pr), signal);
    if (response.code !== 0) throw commandError(response);
    const raw = parseJson(response.stdout, feedbackLevel1ResponseSchema).data.repository.pullRequest;
    const [owner, repo] = pr.repository.split('/');
    if (!matchesGithubPullRequest({ owner: owner!, repo: repo!, number: pr.prNumber }, raw)) {
      throw new CiGithubError('malformed_data', 'GitHub returned inconsistent PR feedback state; inspect the PR and retry.');
    }
    mergedPullRequestObservations.observe(response.loginKey, { owner: owner!, repo: repo!, number: pr.prNumber }, raw);
    const lifecycle = lifecycleFromPr(raw);
    const threads = await this.paginateReviewThreads(pr, raw.reviewThreads, signal);
    const fingerprint = buildFeedbackFingerprint(raw, threads);
    if (options?.previous?.digest === fingerprint.digest) {
      return { lifecycle, fingerprint, changed: false };
    }
    const ids = deltaNodeIds(fingerprint, options?.previous);
    if (ids.length === 0) {
      return { lifecycle, fingerprint, changed: true, delta: { reviews: [], reviewThreads: [], comments: [] } };
    }
    const delta = buildFeedbackDelta(await this.readFeedbackDelta(ids, signal));
    return { lifecycle, fingerprint, changed: true, delta };
  }
  /** The merge wait read of the port. */
  readPullRequest(pr: CiPrIdentity, signal: AbortSignal): Promise<GithubPrMergeState> { return this.mergeState(pr, signal); }
  /** The checks read of the port. */
  readChecks(pr: CiPrIdentity, signal: AbortSignal): Promise<GithubChecksObservation> { return this.observe(pr, signal); }
  /** The checks watch of the port. */
  watchChecks(pr: CiPrIdentity, signal: AbortSignal): Promise<void> { return this.watch(pr, signal); }
  /** The long `--watch` passes the gate's pause but holds no permit: four watches must not starve every query. */
  async watch(pr: CiPrIdentity, signal: AbortSignal): Promise<void> {
    const args = ['pr', 'checks', String(pr.prNumber), '--repo', `github.com/${pr.repository}`, '--watch', '--interval', String(CI_WATCH_INTERVAL_SECONDS)];
    const result = await this.request(this.callLogin(), checked => this.runLoginCommand(args, signal, checked, true), { signal, permit: false });
    if (![0,1,8].includes(result.code) || result.stderr.trim()) throw commandError(result);
  }
}

/**
 * The GitHub forge definition's PR wait members, each on a client that `client` builds per call,
 * so the client reads `HSQ_DRY_RUN` when the wait reads.
 */
export function githubPrWaitMethods(client: (login: ForgeProjectLogin | undefined) => GithubCiClient): Required<ForgePrWaitMethods> {
  return {
    resolvePullRequest: (url, signal, login) => client(login).resolve(url, signal),
    readMergeState: (pr, signal, login) => client(login).mergeState(pr, signal),
    readChecks: (pr, signal, login) => client(login).observe(pr, signal),
    watchChecks: (pr, signal, login) => client(login).watch(pr, signal),
    workflowRuns: (pr, signal, login) => client(login).workflowRuns(pr, signal),
    mergeProgress: (pr, signal, login) => client(login).mergeProgress(pr, signal),
    requiredContexts: (pr, signal, login) => client(login).requiredContexts(pr, signal),
    readLifecycle: (pr, signal, login) => client(login).readLifecycle(pr, signal),
    readFeedback: (pr, signal, options, login) => client(login).readFeedback(pr, signal, options),
  };
}
