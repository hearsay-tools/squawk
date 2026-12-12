import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CiWait } from '@open-mercato/cezar-contract';
import { registerForge, sealForges } from '../core/forge-registry.ts';
import { ForgeRateLimitedError } from '../core/forge-registry.ts';
import { PrWaitError, PrWaitRefusal, type ForgeCheck } from '../core/forge-pr-wait.ts';
import { fakeForge, type FakeForge } from '../server/forge-fixture.testkit.ts';
import { CiWatcherSupervisor } from '../features/pull-requests/supervisor.ts';
import { prWaitCapabilityRefusal, prWaitPortOf, requireFeedbackRead, requireLifecycleRead } from '../features/pull-requests/pr-wait-port.ts';

// real-clock: a wait's deadline is an AbortSignal.timeout, which runs on the real clock.

/** PR waits through the forge a PR URL names (spec 2026-11-28-forge-plugin-seam § PR wait cases,
 *  hearsay-tools/squawk#4474). The fake forge has only the required members. */

// Vitest does not virtualize node:timers/promises; keep AbortSignal semantics on the fake clock.
vi.mock('node:timers/promises', () => ({setTimeout: (ms: number, value: unknown, options: {signal: AbortSignal}) => new Promise((resolve, reject) => {
  const signal = options.signal;
  if (signal.aborted) { reject(signal.reason); return; }
  const done = () => { signal.removeEventListener('abort', abort); resolve(value); };
  const timer = setTimeout(done, ms);
  const abort = () => { clearTimeout(timer); reject(signal.reason); };
  signal.addEventListener('abort', abort, {once: true});
})}));

const HEAD = 'c'.repeat(40);
const URL_7 = 'https://git.example.com/o/r/pulls/7';
const forge = fakeForge();
forge.pulls.set(7, { number: 7, state: 'open', headSha: HEAD.toUpperCase(), headRef: 'feature', baseRef: 'main' });
registerForge(forge);
sealForges();

const services: CiWatcherSupervisor[] = [];
const controllers: AbortController[] = [];
afterEach(() => {
  for (const s of services.splice(0)) s.close();
  for (const c of controllers.splice(0)) c.abort();
  vi.useRealTimers();
  vi.restoreAllMocks();
  forge.pulls.set(7, { number: 7, state: 'open', headSha: HEAD, headRef: 'feature', baseRef: 'main' });
});

function supervisor(port?: FakeForge): CiWatcherSupervisor {
  const service = new CiWatcherSupervisor(port ? { port: prWaitPortOf(port) } : {});
  services.push(service);
  return service;
}
function signal(): AbortSignal {
  const controller = new AbortController(); controllers.push(controller);
  return controller.signal;
}
function wait(over: Partial<CiWait> = {}): CiWait {
  return { prUrl: URL_7, repository: 'o/r', prNumber: 7, headSha: HEAD, id: crypto.randomUUID(), generation: 'g', turnId: 't',
    timeoutSeconds: 1800, until: 'merge', wakeOnConflict: true, checks: 'required', registeredAt: new Date().toISOString(),
    deadline: new Date(Date.now() + 1_800_000).toISOString(), phase: 'registered', ...over };
}
const refusalOf = (promise: Promise<unknown>) => promise.then(() => { throw new Error('resolved'); }, (error: unknown) => error);

describe('registration', () => {
  it('resolves a /pulls/N URL on a host forge to its identity and lower-case head', async () => {
    await expect(supervisor().resolve(URL_7, signal(), 'merge'))
      .resolves.toEqual({ prUrl: URL_7, repository: 'o/r', prNumber: 7, headSha: HEAD });
  });

  it('refuses a checks wait on a forge without readChecks, naming the forge and checks', async () => {
    const error = await refusalOf(supervisor().resolve(URL_7, signal(), 'checks'));
    expect(error).toBeInstanceOf(PrWaitRefusal);
    expect(error).toMatchObject({ code: 'unsupported_host' });
    expect((error as Error).message).toMatch(/^Forge `fake` cannot report checks/);
  });

  it('refuses standing PR watch on a forge without readLifecycle/readFeedback, naming the forge', async () => {
    const lifecycleError = await refusalOf(supervisor().resolveStanding(URL_7, ['merge_blocked'], signal()));
    expect(lifecycleError).toBeInstanceOf(PrWaitRefusal);
    expect(lifecycleError).toMatchObject({ code: 'unsupported_host' });
    expect((lifecycleError as Error).message).toMatch(/^Forge `fake` cannot report pull request lifecycle state/);
    const feedbackError = await refusalOf(supervisor().resolveStanding(URL_7, ['feedback'], signal()));
    expect(feedbackError).toBeInstanceOf(PrWaitRefusal);
    expect(feedbackError).toMatchObject({ code: 'unsupported_host' });
    expect((feedbackError as Error).message).toMatch(/^Forge `fake` cannot report pull request feedback/);
  });

  it('refuses a PR URL on a host that no forge matches', async () => {
    const error = await refusalOf(supervisor().resolve('https://other.example.com/o/r/pulls/7', signal(), 'merge'));
    expect(error).toBeInstanceOf(PrWaitError);
    expect(error).not.toBeInstanceOf(PrWaitRefusal);
    expect(error).toMatchObject({ code: 'unsupported_host' });
  });

  it('refuses a plain read error with command_failed naming the forge', async () => {
    vi.spyOn(forge, 'readPullRequest').mockRejectedValue(new Error('connection reset'));
    const error = await refusalOf(supervisor().resolve(URL_7, signal(), 'merge'));
    // The registration answer quotes a refusal's message (wait-registration-tool.test.ts).
    expect(error).toBeInstanceOf(PrWaitRefusal);
    expect(error).toMatchObject({ code: 'command_failed', transient: true });
    expect((error as Error).message).toMatch(/Forge `fake` could not read the pull request/);
  });

  it('keeps the code of a PrWaitError the forge throws', async () => {
    vi.spyOn(forge, 'readPullRequest').mockRejectedValue(new PrWaitError('inaccessible_pr', 'no access'));
    await expect(refusalOf(supervisor().resolve(URL_7, signal(), 'merge'))).resolves.toMatchObject({ code: 'inaccessible_pr', message: 'no access' });
  });
});

describe('merge waits', () => {
  it('resolves merged when the forge reports the merge', async () => {
    vi.useFakeTimers();
    const service = supervisor();
    const result = service.watch(wait(), signal());
    await vi.advanceTimersByTimeAsync(30_000);
    forge.pulls.set(7, { number: 7, state: 'merged', headSha: HEAD, headRef: 'feature', baseRef: 'main', mergedAt: '2026-11-29T10:00:00Z' });
    await vi.advanceTimersByTimeAsync(30_000);
    const observed = await result;
    expect(observed).toMatchObject({ outcome: 'merged', headSha: HEAD, mergedAt: '2026-11-29T10:00:00.000Z', checks: [], totalChecks: 0 });
    expect(observed).not.toHaveProperty('mergeable');
  });

  it('resolves closed when the forge reports the PR closed', async () => {
    forge.pulls.set(7, { number: 7, state: 'closed', headSha: HEAD, headRef: 'feature', baseRef: 'main' });
    await expect(supervisor().watch(wait(), signal())).resolves.toMatchObject({ outcome: 'closed' });
  });

  it('retries a plain read error and a rate limit inside the deadline', async () => {
    vi.useFakeTimers();
    const read = vi.spyOn(forge, 'readPullRequest')
      .mockRejectedValueOnce(new Error('connection reset'))
      .mockRejectedValueOnce(new ForgeRateLimitedError('slow down'))
      .mockResolvedValue({ state: 'merged', headSha: HEAD, headRef: 'feature', baseRef: 'main' });
    const result = supervisor().watch(wait(), signal());
    await vi.advanceTimersByTimeAsync(6_000);
    await expect(result).resolves.toMatchObject({ outcome: 'merged' });
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('names the last failure and the forge when the deadline ends the retries', async () => {
    // The deadline is an AbortSignal.timeout on the real clock: 1.5 s ends the 5 s retry delay.
    vi.spyOn(forge, 'readPullRequest').mockRejectedValue(new Error('connection reset'));
    const result = supervisor().watch(wait({ deadline: new Date(Date.now() + 1_500).toISOString() }), signal());
    await expect(result).resolves.toMatchObject({ outcome: 'deadline',
      diagnostic: 'command_failed: Forge `fake` could not read the pull request; retry when it is available.' });
  });
});

describe('stored waits', () => {
  it('ends a stored wait whose host no forge serves any more with unsupported_host', async () => {
    const stored = wait({ prUrl: 'https://gone.example.com/o/r/pulls/7' });
    await expect(supervisor().watch(stored, signal())).resolves.toMatchObject({ outcome: 'error', diagnostic: expect.stringMatching(/^unsupported_host: /) });
  });

  it('ends a stored checks wait whose forge has no readChecks with unsupported_host', async () => {
    await expect(supervisor().watch(wait({ until: 'checks' }), signal())).resolves.toMatchObject({ outcome: 'error',
      diagnostic: expect.stringMatching(/^unsupported_host: Forge `fake` cannot report checks/) });
  });
});

describe('a host forge with readChecks only', () => {
  it('settles a checks wait by reading the checks every probe interval, with no watch and no workflow runs', async () => {
    vi.useFakeTimers();
    const rows: ForgeCheck[] = [{ name: 'build', state: 'PENDING', link: '', bucket: 'pending' }];
    const readChecks = vi.fn(async () => ({ headSha: HEAD, checks: rows.map(row => ({ ...row })) }));
    const checksForge = Object.assign(Object.create(forge) as FakeForge, { readChecks });
    const result = supervisor(checksForge).watch(wait({ until: 'checks' }), signal());
    await vi.advanceTimersByTimeAsync(1);
    expect(readChecks).toHaveBeenCalledTimes(1);
    rows[0] = { name: 'build', state: 'SUCCESS', link: '', bucket: 'pass' };
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(result).resolves.toMatchObject({ outcome: 'passed', totalChecks: 1 });
  });

  it('preserves ForgeRunFailure.url through prWaitPortOf on startup_failure', async () => {
    const runUrl = 'https://git.example.com/o/r/actions/runs/777';
    const workflowRuns = vi.fn(async () => ({
      active: false,
      failures: [{ id: 777, workflow: 'CI', conclusion: 'startup_failure' as const, url: runUrl }],
    }));
    const readChecks = vi.fn(async () => ({ headSha: HEAD, checks: [] as ForgeCheck[] }));
    const runsForge = Object.assign(Object.create(forge) as FakeForge, { readChecks, workflowRuns });
    const port = prWaitPortOf(runsForge);
    await expect(port.workflowRuns!(wait(), signal())).resolves.toEqual({
      active: false,
      failures: [{ id: 777, workflow: 'CI', conclusion: 'startup_failure', url: runUrl }],
    });
    const observed = await supervisor(runsForge).watch(wait({ until: 'checks' }), signal());
    expect(observed).toMatchObject({ outcome: 'startup_failure' });
    expect(observed.diagnostic).toContain(runUrl);
  });
});

describe('optional readLifecycle and readFeedback on ForgePrWaitMethods / PrWaitPort', () => {
  it('refuses cleanly with unsupported_host when a forge omits readLifecycle or readFeedback', () => {
    const port = prWaitPortOf(forge);
    expect(port.readLifecycle).toBeUndefined();
    expect(port.readFeedback).toBeUndefined();

    const lifecycleRefusal = prWaitCapabilityRefusal(port, 'lifecycle');
    expect(lifecycleRefusal).toBeInstanceOf(PrWaitRefusal);
    expect(lifecycleRefusal).toMatchObject({ code: 'unsupported_host' });
    expect(lifecycleRefusal?.message).toMatch(/^Forge `fake` cannot report pull request lifecycle state/);
    expect(() => requireLifecycleRead(port)).toThrow(PrWaitRefusal);

    const feedbackRefusal = prWaitCapabilityRefusal(port, 'feedback');
    expect(feedbackRefusal).toBeInstanceOf(PrWaitRefusal);
    expect(feedbackRefusal).toMatchObject({ code: 'unsupported_host' });
    expect(feedbackRefusal?.message).toMatch(/^Forge `fake` cannot report pull request feedback/);
    expect(() => requireFeedbackRead(port)).toThrow(PrWaitRefusal);
  });

  it('passes readLifecycle and readFeedback through guarded when the forge implements them', async () => {
    const readLifecycle = vi.fn(async () => ({
      headSha: HEAD,
      state: 'OPEN' as const,
      isDraft: false,
      baseRefName: 'main',
      reviewDecision: 'APPROVED' as const,
      mergeRequest: { isInMergeQueue: false, autoMergeEnabled: false },
    }));
    const readFeedback = vi.fn(async () => { throw new Error('network reset'); });
    const fullForge = Object.assign(Object.create(forge) as FakeForge, { readLifecycle, readFeedback });
    const port = prWaitPortOf(fullForge);

    expect(prWaitCapabilityRefusal(port, 'lifecycle')).toBeUndefined();
    expect(prWaitCapabilityRefusal(port, 'feedback')).toBeUndefined();
    await expect(requireLifecycleRead(port)(wait(), signal())).resolves.toMatchObject({ baseRefName: 'main', reviewDecision: 'APPROVED' });
    await expect(requireFeedbackRead(port)(wait(), signal())).rejects.toMatchObject({ code: 'command_failed', transient: true });
  });
});
