/**
 * The PR wait port (spec 2026-11-28-forge-plugin-seam § PR wait cases, hearsay-tools/squawk#4474):
 * what the CI watcher reads of one PR, from the forge whose host the PR URL names. The watcher
 * keeps deadlines, the queued-check clock and progress; the forge answers the reads.
 */
import { ciPrIdentitySchema, type CiPrIdentity, type PrWaitUntil, type PrWatchTrigger } from '@hearsay-tools/squawk/plugin/contract/ci-wait';
import { pullRequestUrlParts } from '@hearsay-tools/squawk/plugin/contract/pull-request-urls';
import { forgeForPullRequest, ForgeRateLimitedError, type ForgeDefinition, type ForgeProjectLogin, type ForgePullRequest, type ProjectLogins } from '../../core/forge-registry.ts';
import { PrWaitError, PrWaitRefusal, type ForgeFeedbackReadOptions, type ForgeMergeState, type PrWaitPort, type ForgeWorkflowRuns } from '../../core/forge-pr-wait.ts';
export type { PrWaitPort } from '../../core/forge-pr-wait.ts';
import { stripTerminal } from '../../ci-wait/text.ts';

const SHA = /^[0-9a-f]{40}$/i;
const STATES: Record<ForgePullRequest['state'], ForgeMergeState['state']> = { open: 'OPEN', closed: 'CLOSED', merged: 'MERGED' };

/** A forge id as text for the agent: no terminal escapes, at most 64 characters. */
function forgeName(forge: { id: string }): string {
  return `\`${stripTerminal(forge.id).slice(0, 64)}\``;
}

/** A plain error from a forge method is a transient `command_failed` that names the forge; a `PrWaitError` keeps its code. */
function forgeFailure(forge: ForgeDefinition, error: unknown): unknown {
  if (error instanceof PrWaitError || (error instanceof Error && error.name === 'AbortError')) return error;
  const retryAfterMs = error instanceof ForgeRateLimitedError ? (error.until ?? 0) : undefined;
  return new PrWaitRefusal('command_failed', `Forge ${forgeName(forge)} could not read the pull request; retry when it is available.`, true, retryAfterMs);
}

function guarded<A extends unknown[], T>(forge: ForgeDefinition, read: (...args: A) => Promise<T>): (...args: A) => Promise<T> {
  return async (...args) => {
    try { return await read(...args); } catch (error) { throw forgeFailure(forge, error); }
  };
}

function identityOf(forge: ForgeDefinition, url: string) {
  const identity = forge.parsePullRequestUrl(url);
  if (!identity) throw new PrWaitRefusal('invalid_request', `Forge ${forgeName(forge)} does not read this pull request URL; use the URL the forge shows for the pull request.`);
  return identity;
}

function headOf(forge: ForgeDefinition, pr: ForgePullRequest): string {
  if (typeof pr.headSha !== 'string' || !SHA.test(pr.headSha)) throw new PrWaitRefusal('malformed_data', `Forge ${forgeName(forge)} returned no valid head commit for the pull request.`);
  return pr.headSha.toLowerCase();
}

/** `resolvePullRequest` without the member: the URL's identity and the head `readPullRequest` reports. */
async function resolveByRead(forge: ForgeDefinition, url: string, signal: AbortSignal, login: ForgeProjectLogin | undefined): Promise<CiPrIdentity> {
  const identity = identityOf(forge, url);
  const pr = await forge.readPullRequest(identity, signal, login);
  const parsed = ciPrIdentitySchema.safeParse({ prUrl: forge.pullRequestUrl(identity), repository: `${identity.owner}/${identity.repo}`,
    prNumber: identity.number, headSha: headOf(forge, pr) });
  if (!parsed.success) throw new PrWaitRefusal('malformed_data', `Forge ${forgeName(forge)} returned an invalid pull request URL.`);
  return parsed.data;
}

/** `readMergeState` without the member: the state `readPullRequest` reports, with no mergeability. */
async function mergeStateByRead(forge: ForgeDefinition, pr: CiPrIdentity, signal: AbortSignal, login: ForgeProjectLogin | undefined): Promise<ForgeMergeState> {
  const read = await forge.readPullRequest(identityOf(forge, pr.prUrl), signal, login);
  const mergedAt = read.mergedAt !== undefined && !Number.isNaN(Date.parse(read.mergedAt)) ? new Date(read.mergedAt).toISOString() : undefined;
  return { headSha: headOf(forge, read), state: STATES[read.state] ?? 'OPEN', ...(read.state === 'merged' && mergedAt ? { mergedAt } : {}) };
}

/** The PR wait port of one forge definition, with the login of the project that waits. */
export function prWaitPortOf(forge: ForgeDefinition, login?: ForgeProjectLogin): PrWaitPort {
  const { readFeedback } = forge;
  const passed = <R>(read: ((pr: CiPrIdentity, signal: AbortSignal, login?: ForgeProjectLogin) => Promise<R>) | undefined) =>
    read && guarded(forge, (pr: CiPrIdentity, signal: AbortSignal) => read.call(forge, pr, signal, login));
  const reads = {
    readChecks: passed(forge.readChecks), watchChecks: passed(forge.watchChecks), workflowRuns: passed(forge.workflowRuns),
    mergeProgress: passed(forge.mergeProgress), requiredContexts: passed(forge.requiredContexts), readLifecycle: passed(forge.readLifecycle),
    readFeedback: readFeedback && guarded(forge, (pr: CiPrIdentity, signal: AbortSignal, options?: ForgeFeedbackReadOptions) => readFeedback.call(forge, pr, signal, options, login)),
  };
  return {
    forge: forge.id,
    label: forge.label,
    resolve: guarded(forge, (url: string, signal: AbortSignal) => forge.resolvePullRequest?.(url, signal, login) ?? resolveByRead(forge, url, signal, login)),
    ...(login ? { login } : {}),
    readPullRequest: guarded(forge, (pr: CiPrIdentity, signal: AbortSignal) => forge.readMergeState?.(pr, signal, login) ?? mergeStateByRead(forge, pr, signal, login)),
    ...Object.fromEntries(Object.entries(reads).filter(([, read]) => read !== undefined)) as Partial<PrWaitPort>,
  };
}

/**
 * The port of the forge that serves a PR URL's host (spec decision 1 applied to the URL). Throws
 * `unsupported_host` when no forge matches, also for a stored wait whose forge plugin is gone.
 */
export function forgePrWaitPort(url: string, logins?: ProjectLogins): PrWaitPort {
  const parts = pullRequestUrlParts(url);
  if (!parts) throw new PrWaitError('invalid_request', 'Provide an HTTPS pull request URL.');
  const forge = forgeForPullRequest(parts);
  if (!forge) throw new PrWaitError('unsupported_host', 'No forge serves the host of this pull request URL.');
  return prWaitPortOf(forge, logins?.(forge));
}

/**
 * The reads of a checks wait, with the defaults of the members a forge leaves out: without
 * `watchChecks` the watch resolves only when its signal aborts, so the wait reads every probe
 * interval; without `workflowRuns` none runs and none failed; without `requiredContexts` the base
 * branch requires no check.
 */
export type PrChecksReads = Required<Pick<PrWaitPort, 'readChecks' | 'watchChecks' | 'workflowRuns' | 'requiredContexts'>>;

function idleWatch(_pr: CiPrIdentity, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) resolve();
    else signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

const noRuns = async (): Promise<ForgeWorkflowRuns> => ({ active: false, failures: [] });
const noneRequired = async (): Promise<string[]> => [];

/** The reads of a checks wait on `port`; undefined for a merge wait or a port without `readChecks`. */
export function checksReads(port: PrWaitPort, until: PrWaitUntil): PrChecksReads | undefined {
  const { readChecks, watchChecks, workflowRuns, requiredContexts } = port;
  if (until !== 'checks' || !readChecks) return undefined;
  return { readChecks: readChecks.bind(port), watchChecks: watchChecks?.bind(port) ?? idleWatch, workflowRuns: workflowRuns?.bind(port) ?? noRuns,
    requiredContexts: requiredContexts?.bind(port) ?? noneRequired };
}

/** The port that serves a stored wait, or the failure that ends it: no forge, or the method is gone. */
export function armedPort(portFor: (url: string) => PrWaitPort, url: string, until: PrWaitUntil): { port: PrWaitPort } | { failure: unknown } {
  try {
    const port = portFor(url);
    const refusal = prWaitRefusal(port, until);
    return refusal ? { failure: refusal } : { port };
  } catch (error) {
    return { failure: error };
  }
}

/** Decision 4: the wait mode the port cannot serve, as the refusal that names the forge. */
export function prWaitRefusal(port: PrWaitPort, until: PrWaitUntil): PrWaitRefusal | undefined {
  const name = forgeName({ id: port.forge });
  if (until === 'checks' && !port.readChecks) {
    return new PrWaitRefusal('unsupported_host', `Forge ${name} cannot report checks, so a wait with until "checks" is not possible on this pull request. Use until "merge" to wait for its merge.`);
  }
  return undefined;
}

/** Check forge capabilities required by a Standing PR Watch's `wakeOn` trigger list. */
export function standingWatchRefusal(port: PrWaitPort, wakeOn: readonly PrWatchTrigger[]): PrWaitRefusal | undefined {
  if (wakeOn.includes('feedback')) {
    const feedback = prWaitCapabilityRefusal(port, 'feedback');
    if (feedback) return feedback;
  } else {
    const lifecycle = prWaitCapabilityRefusal(port, 'lifecycle');
    if (lifecycle) return lifecycle;
  }
  if (wakeOn.includes('checks_settled') || wakeOn.includes('check_failed')) {
    const checks = prWaitRefusal(port, 'checks');
    if (checks) return checks;
  }
  return undefined;
}

/** Clean `unsupported_host` refusal when a forge omits optional `readLifecycle` or `readFeedback`. */
export function prWaitCapabilityRefusal(port: PrWaitPort, capability: 'lifecycle' | 'feedback'): PrWaitRefusal | undefined {
  const name = forgeName({ id: port.forge });
  if (capability === 'lifecycle' && !port.readLifecycle) {
    return new PrWaitRefusal('unsupported_host', `Forge ${name} cannot report pull request lifecycle state, so standing PR watch is not possible on this pull request. Use until "merge" to wait for its merge.`);
  }
  if (capability === 'feedback' && !port.readFeedback) {
    return new PrWaitRefusal('unsupported_host', `Forge ${name} cannot report pull request feedback, so feedback watching is not possible on this pull request.`);
  }
  return undefined;
}

/** Return the port's `readLifecycle` method or throw a clean `unsupported_host` refusal naming the forge. */
export function requireLifecycleRead(port: PrWaitPort): NonNullable<PrWaitPort['readLifecycle']> {
  const refusal = prWaitCapabilityRefusal(port, 'lifecycle');
  if (refusal) throw refusal;
  return port.readLifecycle!.bind(port);
}

/** Return the port's `readFeedback` method or throw a clean `unsupported_host` refusal naming the forge. */
export function requireFeedbackRead(port: PrWaitPort): NonNullable<PrWaitPort['readFeedback']> {
  const refusal = prWaitCapabilityRefusal(port, 'feedback');
  if (refusal) throw refusal;
  return port.readFeedback!.bind(port);
}
