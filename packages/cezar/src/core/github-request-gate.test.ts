import '../features/github/built-in-forges.testkit.ts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ScriptedGithubCiClient } from '../features/github/ci-wait/github-client.testkit.ts';
import { runsPage } from '../features/github/ci-wait/github-wire.testkit.ts';
import { GithubPoller } from '../features/automations/github-poller.ts';
import { lookupMergedPullRequests } from '../features/github/github.ts';
import { githubRepository } from '../features/automations/github-repository.ts';
import {
  GITHUB_PAUSE_MAX_MS, GITHUB_PAUSE_MIN_MS, GITHUB_REQUEST_LIMIT, GithubRateLimitedError, GithubRequestGate,
  ghCommand, githubCallLogin, type GithubCallLogin, GithubLoginChangedError, githubRequestGate, githubRequestGateFor, isGithubRateLimit, runGithubRequest, withGithubDispatchCheck, RequestPermits, type GithubRequestPriority,
} from './github-request-gate.ts';
import { hostProject } from '../features/github/github-project.testkit.ts';

const gh = vi.hoisted(() => ({ calls: [] as string[][], reply: (_args: string[]): Promise<string> => Promise.resolve('') }));
vi.mock('../features/github/github-cli.ts', async original => ({
  ...await original<typeof import('../features/github/github-cli.ts')>(),
  gh: (_root: string, args: string[]) => { gh.calls.push(args); return gh.reply(args); },
}));

/** Let queued promise work settle. */
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const rateLimit = () => Object.assign(new Error('Command failed: gh api graphql'), { stderr: 'HTTP 403: API rate limit exceeded for user ID 1.' });

/** The PR wait's client on the shared gate; gh replies are held until the test releases them. */
class HeldCi extends ScriptedGithubCiClient {
  readonly held: Array<() => void>;
  private readonly count: { calls: number };
  constructor() {
    const count = { calls: 0 };
    const held: Array<() => void> = [];
    super({ gate: githubRequestGate, reply: () => {
      count.calls++;
      return new Promise(resolve => held.push(() => resolve({ code: 0, stdout: JSON.stringify(runsPage()), stderr: '' })));
    } });
    this.count = count;
    this.held = held;
  }
  get calls(): number { return this.count.calls; }
}
const pr = { prUrl: 'https://github.com/o/r/pull/1', repository: 'o/r', prNumber: 1, headSha: 'a'.repeat(40) };
const candidate = { eventId: 'e', event: 'issue.opened' as const, timestamp: '2026-11-18T00:00:00.000Z', tieBreaker: 'I', repo: 'o/r', nodeId: 'I', number: 7, title: 'Issue', url: 'https://github.com/o/r/issues/7', author: 'a', assignees: [], labels: [] };
const definition = { filters: {} } as never;
const signal = () => new AbortController().signal;

afterEach(() => {
  vi.useRealTimers();
  gh.calls.length = 0;
  gh.reply = async () => '';
});

describe('the three pollers share one gate', () => {
  it('queues automation and archive-on-merge requests behind PR-wait queries that hold every permit', async () => {
    const ci = new HeldCi();
    const queries = Array.from({ length: GITHUB_REQUEST_LIMIT }, () => ci.workflowRuns(pr, signal()));
    await settle();
    expect(ci.calls).toBe(GITHUB_REQUEST_LIMIT);

    let answerAutomation = () => {};
    const automation = vi.fn(() => new Promise<string>(resolve => { answerAutomation = () => resolve(JSON.stringify({ state: 'open', labels: [] })); }));
    const labels = new GithubPoller({ login: undefined, run: automation }).matchesCurrentLabels(candidate, definition);
    gh.reply = async () => JSON.stringify({ data: { repository: { nameWithOwner: 'o/r', pr101: null } } });
    const archive = lookupMergedPullRequests(hostProject('/repo'), [{ owner: 'o', repo: 'r', number: 101 }], signal());
    await settle();
    expect(automation).not.toHaveBeenCalled();
    expect(gh.calls).toHaveLength(0);

    // Permits pass in arrival order: the automation request first, then archive-on-merge.
    ci.held.shift()!();
    await settle();
    expect(automation).toHaveBeenCalledTimes(1);
    expect(gh.calls).toHaveLength(0);
    ci.held.shift()!();
    await settle();
    expect(gh.calls).toHaveLength(1);
    answerAutomation();
    await expect(labels).resolves.toBe(true);
    await expect(archive).resolves.toEqual([]);
    expect(gh.calls).toHaveLength(1);
    for (const release of ci.held.splice(0)) release();
    await Promise.all(queries);
  });

  it('pauses automations and the PR wait when archive-on-merge meets a rate limit, until the pause ends', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: 1_000_000 });
    gh.reply = async () => { throw rateLimit(); };
    const archive = lookupMergedPullRequests(hostProject('/repo'), [{ owner: 'o', repo: 'r', number: 102 }], signal());
    await expect(archive).rejects.toBeInstanceOf(GithubRateLimitedError);
    expect(githubRequestGate.pausedUntil()).toBe(Date.now() + GITHUB_PAUSE_MIN_MS);

    const automation = vi.fn(async () => JSON.stringify({ state: 'open', labels: [] }));
    await expect(new GithubPoller({ login: undefined, run: automation }).matchesCurrentLabels(candidate, definition)).rejects.toBeInstanceOf(GithubRateLimitedError);
    expect(automation).not.toHaveBeenCalled();

    const ci = new HeldCi();
    const query = ci.workflowRuns(pr, signal());
    await vi.advanceTimersByTimeAsync(GITHUB_PAUSE_MIN_MS - 1);
    expect(ci.calls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(ci.calls).toBe(1);
    ci.held.shift()!();
    await expect(query).resolves.toEqual({ active: false, failures: [] });
    expect(githubRequestGate.pausedUntil()).toBeUndefined();
  });
  it('sends automation repository-name discovery through the gate, so a pause refuses it', async () => {
    const repository = githubRepository('/automation', 'https://github.com/o/r.git', () => undefined)!;
    gh.reply = async () => 'o/renamed';
    const pause = vi.spyOn(githubRequestGate, 'pausedUntil').mockReturnValue(Date.now() + GITHUB_PAUSE_MIN_MS);
    try {
      await expect(repository.canonical!()).resolves.toEqual({ owner: 'o', repo: 'r' });
      expect(gh.calls).toHaveLength(0);
      pause.mockReturnValue(undefined);
      await expect(repository.canonical!()).resolves.toEqual({ owner: 'o', repo: 'renamed' });
      expect(gh.calls).toHaveLength(1);
    } finally {
      pause.mockRestore();
      repository.forget!();
    }
  });
});

describe('GithubRequestGate', () => {
  it.each([
    ['HTTP 403: API rate limit exceeded for user', true],
    ['HTTP 403: You have exceeded a secondary rate limit.', true],
    ['HTTP 429: Too many requests', true],
    ['HTTP 403: Resource not accessible by integration', false],
    ['HTTP 401: Bad credentials', false],
  ])('reads %j as a rate limit: %s', (text, expected) => {
    expect(isGithubRateLimit(text)).toBe(expected);
  });

  it('pauses one login and leaves the others, and a new token keeps the pause', async () => {
    vi.resetModules();
    const { githubRequestGateFor } = await import('./github-request-gate.ts');
    githubRequestGateFor('paused:token-1').record(true);
    expect(githubRequestGateFor('paused:token-2').pausedUntil()).toBeDefined();
    expect(githubRequestGateFor('other:token-1').pausedUntil()).toBeUndefined();
    expect(githubRequestGateFor(undefined).pausedUntil()).toBeUndefined();
    await expect(githubRequestGateFor('other:token-1').run(async () => 'answered', { whenPaused: 'throw' })).resolves.toBe('answered');
  });

  it('counts the parallel requests of every login under one limit', async () => {
    const releases = await Promise.all(Array.from({ length: GITHUB_REQUEST_LIMIT }, (_, index) => githubRequestGateFor(`busy-${index}:t`).admit()));
    const request = vi.fn(async () => 'answered');
    const waiting = githubRequestGateFor('late:t').run(request);
    await settle();
    expect(request).not.toHaveBeenCalled();
    releases.shift()!();
    await expect(waiting).resolves.toBe('answered');
    for (const release of releases) release();
  });

  it('starts no gh when the token changed while the request waited for its turn', async () => {
    let key = 'queued:token-1';
    const login = githubCallLogin({ key: () => key, environment: async () => ({ env: { GH_CONFIG_DIR: '/login' }, gitConfig: [] }) });
    const releases = await Promise.all(Array.from({ length: GITHUB_REQUEST_LIMIT }, (_, index) => githubRequestGateFor(`ahead-${index}:t`).admit()));
    const start = () => runGithubRequest(login, checked => ghCommand(checked, {}));
    const queued = start().catch((error: unknown) => error);
    await settle();
    key = 'queued:token-2';
    for (const release of releases) release();
    expect(await queued).toBeInstanceOf(GithubLoginChangedError);
    key = 'queued:token-1';
    await expect(start()).resolves.toEqual({ file: 'gh', env: { GH_CONFIG_DIR: '/login' } });
  });

  it.each([
    ['a request', (login: GithubCallLogin, signal: AbortSignal) => runGithubRequest(login, async () => 'answered', { signal })],
    ['a gh command', (login: GithubCallLogin, signal: AbortSignal) => ghCommand(login, {}, signal)],
  ])('ends %s that is aborted during the check of the login, and leaves the check to the other callers', async (_name, start) => {
    let pass = (): void => undefined;
    const check = new Promise<{ env: Record<string, string>; gitConfig: [] }>(resolve => { pass = () => resolve({ env: {}, gitConfig: [] }); });
    const environment = vi.fn(() => check);
    const login = githubCallLogin({ key: () => 'checked:t', environment });
    const cancelled = new AbortController();
    const ended = vi.fn();
    void start(login, cancelled.signal).catch(ended);
    const second = start(login, new AbortController().signal);
    await settle();
    cancelled.abort(new Error('caller left'));
    await settle();
    expect(ended).toHaveBeenCalledWith(new Error('caller left'));
    await expect(start(login, cancelled.signal)).rejects.toThrow('caller left');
    expect(environment).toHaveBeenCalledTimes(2);
    pass();
    await expect(second).resolves.toBeDefined();
  });

  it('keeps a shared login check usable for concurrent and later manual requests after a handoff', async () => {
    const gate = new GithubRequestGate();
    const verify = vi.fn(async () => ({ env: {}, gitConfig: [] }));
    let cached: ReturnType<typeof verify> | undefined;
    const environment = vi.fn(() => cached ??= gate.run(verify));
    const login = githubCallLogin({ key: () => 'shared:t', environment });
    const poll = vi.fn(async () => 'poll');
    const manual = () => runGithubRequest(login, async () => 'manual');
    let current = true;
    const check = () => { if (!current) throw new Error('ownership lost'); };
    // Both callers join the same promise before the identity request gets its permit.
    const stale = withGithubDispatchCheck(check, () => runGithubRequest(login, poll));
    const joined = manual();
    expect(environment).toHaveBeenCalledTimes(2);
    current = false;
    const results = await Promise.allSettled([stale, joined]);
    expect(results[1]).toEqual({ status: 'fulfilled', value: 'manual' });
    await expect(manual()).resolves.toBe('manual');
    expect(results[0]).toMatchObject({ status: 'rejected', reason: new Error('ownership lost') });
    expect(verify).toHaveBeenCalledOnce();
    expect(poll).not.toHaveBeenCalled();
  });

  it('lets shared token replacement finish but does not retry the stale request', async () => {
    let current = true;
    const check = () => { if (!current) throw new Error('ownership lost'); };
    const gate = new GithubRequestGate();
    const refresh = vi.fn(async () => true);
    const replaceRefused = () => {
      const pending = gate.run(refresh);
      current = false;
      return pending;
    };
    const environment = vi.fn(async () => ({ env: {}, gitConfig: [], usedToken: () => ({ replaceRefused }) }));
    const login = githubCallLogin({ key: () => 'refresh:t', environment });
    const request = vi.fn(async (checked: GithubCallLogin) => {
      await checked.environment();
      return { code: 1, stderr: 'HTTP 401' };
    });
    await expect(withGithubDispatchCheck(check, () => runGithubRequest(login, request))).rejects.toThrow('ownership lost');
    expect(refresh).toHaveBeenCalledOnce();
    expect(environment).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
  });

  it('doubles the pause for each further rate limit up to the maximum, and resets it after a reply', () => {
    let now = 0;
    const gate = new GithubRequestGate({ now: () => now });
    const pauses: number[] = [];
    for (let i = 0; i < 6; i++) { gate.record(true); pauses.push(gate.pausedUntil()! - now); now = gate.pausedUntil()!; }
    expect(pauses).toEqual([1, 2, 4, 8, 15, 15].map(minutes => Math.min(minutes * GITHUB_PAUSE_MIN_MS, GITHUB_PAUSE_MAX_MS)));
    gate.record(false);
    gate.record(true);
    expect(gate.pausedUntil()! - now).toBe(GITHUB_PAUSE_MIN_MS);
  });

  it('resets the escalation after a failed request that is not a rate limit', async () => {
    let now = 0;
    const gate = new GithubRequestGate({ now: () => now });
    gate.record(true);
    now = gate.pausedUntil()!;
    const denied = Object.assign(new Error('Command failed'), { stderr: 'HTTP 403: Resource not accessible by integration' });
    await expect(gate.run(async () => { throw denied; })).rejects.toBe(denied);
    gate.record(true);
    expect(gate.pausedUntil()! - now).toBe(GITHUB_PAUSE_MIN_MS);
  });

  it('does not extend a running pause for replies to requests already in flight', () => {
    let now = 0;
    const gate = new GithubRequestGate({ now: () => now });
    gate.record(true);
    now = 1_000;
    gate.record(true);
    expect(gate.pausedUntil()).toBe(GITHUB_PAUSE_MIN_MS);
  });

  it('does not read the command line in an error message as a rate limit', async () => {
    const gate = new GithubRequestGate();
    const failure = Object.assign(new Error('Command failed: gh search issues label:rate-limit'), { stderr: 'HTTP 502' });
    await expect(gate.run(async () => { throw failure; })).rejects.toBe(failure);
    expect(gate.pausedUntil()).toBeUndefined();
  });

  it('records a rate-limited reply the request returns', async () => {
    const gate = new GithubRequestGate();
    await expect(gate.run(async () => 'limited', { rateLimited: reply => reply === 'limited' })).resolves.toBe('limited');
    expect(gate.pausedUntil()).toBeDefined();
  });

  it('takes no permit for a request aborted while it waits out a pause', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: 1_000_000 });
    const gate = new GithubRequestGate({ limit: 1 });
    gate.record(true);
    const abort = new AbortController();
    const waiting = gate.admit({ signal: abort.signal });
    abort.abort(new Error('stopped'));
    await expect(waiting).rejects.toThrow('stopped');
    await vi.advanceTimersByTimeAsync(GITHUB_PAUSE_MIN_MS);
    const release = await gate.admit();
    release();
  });

  it('lets a request that takes no permit run beside requests that hold every permit', async () => {
    const gate = new GithubRequestGate({ limit: 1 });
    const held = await gate.admit();
    const free = await gate.admit({ permit: false });
    free();
    held();
  });

  it('preempts queued background callers with interactive callers while keeping FIFO order within each lane', async () => {
    const gate = new GithubRequestGate();
    const held = await Promise.all(Array.from({ length: GITHUB_REQUEST_LIMIT }, () => gate.admit()));
    const order: string[] = [];
    const started: Record<string, () => void> = {};
    const enqueue = (name: string, priority?: GithubRequestPriority) => gate.run(
      () => new Promise<string>(resolve => {
        order.push(name);
        started[name] = () => resolve(name);
      }),
      priority ? { priority } : {},
    );

    const bg1 = enqueue('bg1', 'background');
    const bg2 = enqueue('bg2');
    const int1 = enqueue('int1', 'interactive');
    const int2 = enqueue('int2', 'interactive');
    const bg3 = enqueue('bg3');
    await settle();
    expect(order).toEqual([]);

    // Releasing permits wakes interactive waiters in FIFO order ahead of all background waiters.
    held.shift()!();
    await settle();
    expect(order).toEqual(['int1']);

    held.shift()!();
    await settle();
    expect(order).toEqual(['int1', 'int2']);

    held.shift()!();
    await settle();
    expect(order).toEqual(['int1', 'int2', 'bg1']);

    held.shift()!();
    await settle();
    expect(order).toEqual(['int1', 'int2', 'bg1', 'bg2']);

    started.int1!();
    await settle();
    expect(order).toEqual(['int1', 'int2', 'bg1', 'bg2', 'bg3']);

    started.int2!();
    started.bg1!();
    started.bg2!();
    started.bg3!();
    await expect(Promise.all([int1, int2, bg1, bg2, bg3])).resolves.toEqual(['int1', 'int2', 'bg1', 'bg2', 'bg3']);
  });

  it('removes aborted waiters from both interactive and background lanes without leaking permits', async () => {
    const gate = new GithubRequestGate({ limit: 2 });
    const held1 = await gate.admit();
    const held2 = await gate.admit();

    const abortInt = new AbortController();
    const abortBg = new AbortController();
    const order: string[] = [];

    const bgAborted = gate.admit({ signal: abortBg.signal, priority: 'background' });
    const bgKept = gate.admit({ priority: 'background' }).then(release => { order.push('bgKept'); return release; });
    const intAborted = gate.admit({ signal: abortInt.signal, priority: 'interactive' });
    const intKept = gate.admit({ priority: 'interactive' }).then(release => { order.push('intKept'); return release; });
    await settle();

    const disconnect = new Error('HTTP client disconnected');
    const bgCancel = new Error('background cancelled');
    abortInt.abort(disconnect);
    abortBg.abort(bgCancel);

    await expect(intAborted).rejects.toBe(disconnect);
    await expect(bgAborted).rejects.toBe(bgCancel);
    expect(order).toEqual([]);

    held1();
    await settle();
    expect(order).toEqual(['intKept']);
    const releaseIntKept = await intKept;

    held2();
    await settle();
    expect(order).toEqual(['intKept', 'bgKept']);
    const releaseBgKept = await bgKept;

    releaseIntKept();
    releaseBgKept();

    // Full capacity (2 slots) must be available with zero leaked permits, and pre-aborted signals take no slot.
    const preAborted = new AbortController();
    const alreadyStopped = new Error('already aborted');
    preAborted.abort(alreadyStopped);
    await expect(gate.admit({ signal: preAborted.signal, priority: 'interactive' })).rejects.toBe(alreadyStopped);
    await expect(gate.admit({ signal: preAborted.signal, priority: 'background' })).rejects.toBe(alreadyStopped);

    const slot1 = await gate.admit({ priority: 'interactive' });
    const slot2 = await gate.admit({ priority: 'background' });
    slot1();
    slot2();
  });

  it('does not leak a permit when a queued waiter aborts during handoff', async () => {
    const permits = new RequestPermits(1);
    const release1 = await permits.acquire(signal(), 'background');

    const abortDuringWake = new AbortController();
    const intWaiter = permits.acquire(abortDuringWake.signal, 'interactive');
    const bgWaiter = permits.acquire(signal(), 'background');

    // Permit transfers to intWaiter, then intWaiter aborts before its microtask resumes.
    const handoffAbort = new Error('aborted during handoff');
    release1();
    abortDuringWake.abort(handoffAbort);

    await expect(intWaiter).rejects.toBe(handoffAbort);
    const releaseBg = await bgWaiter;
    releaseBg();

    // Capacity is fully restored; also verify synchronous release triggered by an earlier abort listener.
    const release2 = await permits.acquire(signal(), 'background');
    const abortWithEarlierListener = new AbortController();
    abortWithEarlierListener.signal.addEventListener('abort', () => release2());
    const intListenerWaiter = permits.acquire(abortWithEarlierListener.signal, 'interactive');
    const bgNext = permits.acquire(signal(), 'background');

    const listenerAbort = new Error('aborted while releasing');
    abortWithEarlierListener.abort(listenerAbort);

    await expect(intListenerWaiter).rejects.toBe(listenerAbort);
    const releaseBgNext = await bgNext;
    releaseBgNext();

    const finalSlot = await permits.acquire(signal(), 'interactive');
    finalSlot();
  });

  it('applies shared rate-limit pause and exponential backoff identically across interactive and background lanes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: 1_000_000 });
    const gate = new GithubRequestGate({ limit: 1 });

    // Background request triggers the initial 60 s pause.
    await expect(gate.run(async () => { throw rateLimit(); }, { priority: 'background' }))
      .rejects.toBeInstanceOf(GithubRateLimitedError);
    const firstUntil = Date.now() + GITHUB_PAUSE_MIN_MS;
    expect(gate.pausedUntil()).toBe(firstUntil);

    // Interactive caller with whenPaused: 'throw' fails fast with the same retry timestamp.
    const interactiveFn = vi.fn(async () => 'cached-refresh');
    const interactiveRejected = gate.run(interactiveFn, { priority: 'interactive', whenPaused: 'throw' });
    await expect(interactiveRejected).rejects.toBeInstanceOf(GithubRateLimitedError);
    await expect(interactiveRejected).rejects.toMatchObject({ until: firstUntil });
    expect(interactiveFn).not.toHaveBeenCalled();

    // Interactive caller with whenPaused: 'wait' sleeps until the pause expires.
    const waitingInteractive = gate.run(async () => 'after-first-pause', { priority: 'interactive', whenPaused: 'wait' });
    await vi.advanceTimersByTimeAsync(GITHUB_PAUSE_MIN_MS - 1);
    expect(gate.pausedUntil()).toBe(firstUntil);
    await vi.advanceTimersByTimeAsync(1);
    await expect(waitingInteractive).resolves.toBe('after-first-pause');
    expect(gate.pausedUntil()).toBeUndefined();

    // Rate limits alternating across interactive and background lanes double from 60 s up to 15 min.
    const pauses: number[] = [];
    const lanes: GithubRequestPriority[] = ['interactive', 'background', 'interactive', 'background', 'interactive', 'background'];
    for (const priority of lanes) {
      const start = Date.now();
      await expect(gate.run(async () => { throw rateLimit(); }, { priority }))
        .rejects.toBeInstanceOf(GithubRateLimitedError);
      const until = gate.pausedUntil()!;
      pauses.push(until - start);
      // Background caller with whenPaused: 'throw' sees the pause caused by either lane.
      await expect(gate.admit({ priority: 'background', whenPaused: 'throw' }))
        .rejects.toMatchObject({ until });
      await vi.advanceTimersByTimeAsync(until - start);
    }
    expect(pauses).toEqual([1, 2, 4, 8, 15, 15].map(minutes => Math.min(minutes * GITHUB_PAUSE_MIN_MS, GITHUB_PAUSE_MAX_MS)));
  });

  it('rejects a queued interactive whenPaused=throw caller without leaking its permit when a rate limit starts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: 2_000_000 });
    const gate = new GithubRequestGate({ limit: 1 });

    let failBusy!: () => void;
    const busy = gate.run(
      () => new Promise<void>((_, reject) => { failBusy = () => reject(rateLimit()); }),
      { priority: 'background' },
    );
    await settle();

    const interactiveFn = vi.fn(async () => 'should-not-run');
    const queuedInteractive = gate.run(interactiveFn, { priority: 'interactive', whenPaused: 'throw' });
    await settle();

    failBusy();
    await expect(busy).rejects.toBeInstanceOf(GithubRateLimitedError);
    await expect(queuedInteractive).rejects.toBeInstanceOf(GithubRateLimitedError);
    await expect(queuedInteractive).rejects.toMatchObject({
      until: 2_000_000 + GITHUB_PAUSE_MIN_MS,
    });
    expect(interactiveFn).not.toHaveBeenCalled();

    // Once the pause expires, the single permit slot must still be free.
    await vi.advanceTimersByTimeAsync(GITHUB_PAUSE_MIN_MS);
    const release = await gate.admit({ priority: 'interactive', whenPaused: 'throw' });
    release();
  });
});
