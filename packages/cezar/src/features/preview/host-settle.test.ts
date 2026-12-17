import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { fakeViewer } from './preview.testkit.ts';
import { flush, server, stages, useHostFixture } from './host.testkit.ts';

/**
 * Settlement (hearsay-tools/squawk#5312): a task whose execution settled (Review, Done, Failed or
 * Cancelled) gets its browser closed, its agents disconnected and only the dev servers Squawk
 * started stopped. Registrations, the profile and adopted servers stay; the viewer is told once.
 * Removal and shutdown join a teardown in progress and win over it.
 */
describe('PreviewHost.settle', () => {
  const make = useHostFixture();

  it('closes the browser, stops owned servers, keeps adopted ones and the profile, and tells the viewer once', async () => {
    const { host, ctx, devServers, browsers, answering, dataDir } = make([server(5173), server(6006)]);
    const profile = join(dataDir, 'preview', 'run-1', 'profile');
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(profile, 'Cookies'), 'session=1');
    answering.add(6006);
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 5173 });
    await host.run('run-1', 5173);
    devServers[0]!.set('up');
    await flush();
    await host.open(ctx, viewer, { port: 6006 });
    await flush();

    await host.settle('run-1', dataDir, 0);
    expect(devServers).toHaveLength(1);
    expect(devServers[0]!.stop).toHaveBeenCalledExactlyOnceWith('release');
    expect(browsers[0]!.close).toHaveBeenCalled();
    expect(host.portOwner(5173)).toBeUndefined();
    expect(host.ownsBrowser('run-1')).toBe(false);
    expect(stages(viewer).filter(stage => stage === 'settled')).toHaveLength(1);
    expect(viewer.messages.at(-1)).toEqual({ t: 'state', stage: 'settled' });
    expect(existsSync(join(profile, 'Cookies'))).toBe(true);
    // The registrations are the store's: settlement never writes them.
    expect(ctx.store.getRun('run-1')?.previewServers?.map(entry => entry.port)).toEqual([5173, 6006]);
  });

  it('touches nothing for an unknown run or another project\'s data dir', async () => {
    const { host, ctx, devServers } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 5173 });
    await host.run('run-1', 5173);
    await host.settle('run-unknown', ctx.dataDir, 0);
    await host.settle('run-1', '/another/project/.ai/squawk', 0);
    expect(devServers[0]!.stop).not.toHaveBeenCalled();
    expect(stages(viewer)).not.toContain('settled');
  });

  it('a second settle joins the first and stops nothing twice', async () => {
    const { host, ctx, devServers } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 5173 });
    await host.run('run-1', 5173);
    await Promise.all([host.settle('run-1', ctx.dataDir, 0), host.settle('run-1', ctx.dataDir, 0)]);
    expect(devServers[0]!.stop).toHaveBeenCalledTimes(1);
    expect(stages(viewer).filter(stage => stage === 'settled')).toHaveLength(1);
  });

  it('a removal during a settle joins it and the viewer reads the removal, once', async () => {
    const { host, ctx, devServers } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 5173 });
    await host.run('run-1', 5173);
    let finish!: () => void;
    devServers[0]!.stop.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }).then(() => true));
    const settling = host.settle('run-1', ctx.dataDir, 0);
    const removing = host.release('run-1');
    finish();
    await Promise.all([settling, removing]);
    expect(devServers[0]!.stop).toHaveBeenCalledTimes(1);
    expect(stages(viewer).filter(stage => stage === 'settled' || stage === 'worktree-removed')).toEqual(['worktree-removed']);
  });

  it('a shutdown during a settle closes the pane instead of telling it', async () => {
    const { host, ctx, devServers } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 5173 });
    await host.run('run-1', 5173);
    let finish!: () => void;
    devServers[0]!.stop.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }).then(() => true));
    const settling = host.settle('run-1', ctx.dataDir, 0);
    const closing = host.close();
    finish();
    await Promise.all([settling, closing]);
    expect(stages(viewer)).not.toContain('settled');
    expect(viewer.closed).toEqual([{ code: 1001, reason: 'Squawk is shutting down' }]);
  });

  it('a browser that exits after the settle changes nothing, and an explicit open starts fresh', async () => {
    const { host, ctx, devServers, browsers } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 5173 });
    await host.run('run-1', 5173);
    devServers[0]!.set('up');
    await flush();
    await host.settle('run-1', ctx.dataDir, 0);
    browsers[0]!.exit({ stderrTail: '' });
    await flush();
    expect(viewer.messages.at(-1)).toEqual({ t: 'state', stage: 'settled' });

    const reopened = fakeViewer();
    await host.open(ctx, reopened, { port: 5173 });
    // A fresh entry asks for approval again; nothing restarts on its own.
    expect(devServers).toHaveLength(1);
    expect(stages(reopened)).toContain('needs-approval');
    await host.run('run-1', 5173);
    expect(devServers).toHaveLength(2);
  });

  it('ignores a duplicate end of the settled revision after an explicit reopen', async () => {
    const { host, ctx, devServers } = make();
    await host.open(ctx, fakeViewer(), { port: 5173 });
    await host.settle('run-1', ctx.dataDir, 1);
    const reopened = fakeViewer();
    await host.open(ctx, reopened, { port: 5173 });
    await host.run('run-1', 5173);
    await host.settle('run-1', ctx.dataDir, 1);
    expect(devServers.at(-1)!.stop).not.toHaveBeenCalled();
    expect(stages(reopened)).not.toContain('settled');
    expect(host.portOwner(5173)?.runId).toBe('run-1');
  });

  it('after a Continue, a late end of the old execution leaves the new one; its own end releases it', async () => {
    const { host, ctx, store, devServers } = make();
    Object.assign(store.getRun('run-1')!, { executionRevision: 2 });
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 5173 });
    await host.run('run-1', 5173);
    await host.settle('run-1', ctx.dataDir, 1);
    expect(devServers[0]!.stop).not.toHaveBeenCalled();
    await host.settle('run-1', ctx.dataDir, 2);
    expect(devServers[0]!.stop).toHaveBeenCalledExactlyOnceWith('release');
    expect(viewer.messages.at(-1)).toEqual({ t: 'state', stage: 'settled' });
  });

  it("reads a worker's own execution revision, not the task's", async () => {
    const { host, ctx, store, devServers } = make();
    Object.assign(store.getRun('run-1')!, { executionRevision: 9, delegation: { role: 'worker', executionRevision: 3 } });
    await host.open(ctx, fakeViewer(), { port: 5173 });
    await host.run('run-1', 5173);
    await host.settle('run-1', ctx.dataDir, 2);
    expect(devServers[0]!.stop).not.toHaveBeenCalled();
    await host.settle('run-1', ctx.dataDir, 3);
    expect(devServers[0]!.stop).toHaveBeenCalledOnce();
  });

  it('a pane that missed the settlement and resumes sees it, with no browser started; an explicit open starts', async () => {
    const { host, ctx, store, browsers } = make();
    Object.assign(store.getRun('run-1')!, { status: RUN_STATUS.review });
    const hidden = fakeViewer();
    await host.open(ctx, hidden, { url: 'http://localhost:5173/' }, { resume: true });
    expect(hidden.messages).toEqual([{ t: 'state', stage: 'settled' }]);
    expect(browsers).toHaveLength(0);
    await host.open(ctx, hidden, { url: 'http://localhost:5173/' });
    expect(browsers).toHaveLength(1);
  });

  it('a resume during the teardown sees the end; an explicit open waits for the browser to exit, then starts fresh', async () => {
    const { host, ctx, devServers, browsers } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { url: 'http://localhost:5173/' });
    expect(browsers).toHaveLength(1);
    vi.mocked(browsers[0]!.close).mockImplementation(() => undefined);
    const settling = host.settle('run-1', ctx.dataDir, 0);
    const resumed = fakeViewer();
    await host.open(ctx, resumed, { port: 5173 }, { resume: true });
    expect(resumed.messages).toEqual([{ t: 'state', stage: 'settled' }]);
    let reopened = false;
    const reopening = host.open(ctx, fakeViewer(), { url: 'http://localhost:5173/' }).then(() => { reopened = true; });
    await flush();
    expect(reopened).toBe(false);
    expect(browsers).toHaveLength(1);
    browsers[0]!.exit({ stderrTail: '' });
    await Promise.all([settling, reopening]);
    expect(browsers).toHaveLength(2);
    expect(devServers).toHaveLength(0);
  });

  it('a history deletion after a settle waits for a launch still in flight before it removes the profile', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { host, ctx, dataDir, browsers } = make([server(5173)], undefined, () => gate);
    const profile = join(dataDir, 'preview', 'run-1', 'profile');
    mkdirSync(profile, { recursive: true });
    void host.open(ctx, fakeViewer(), { url: 'http://localhost:5173/' });
    await flush();
    const settling = host.settle('run-1', dataDir, 0);
    let deleted = false;
    const deleting = host.release('run-1', { deleteProfile: true, dataDir }).then(() => { deleted = true; });
    await flush();
    expect(deleted).toBe(false);
    expect(existsSync(profile)).toBe(true);
    release();
    await Promise.all([settling, deleting]);
    // The late launch closed its own browser, and only then did the profile go.
    expect(browsers[0]!.close).toHaveBeenCalled();
    expect(existsSync(profile)).toBe(false);
  });

  it('shutdown drains a browser that is still exiting', async () => {
    const { host, ctx, browsers } = make();
    await host.open(ctx, fakeViewer(), { url: 'http://localhost:5173/' });
    vi.mocked(browsers[0]!.close).mockImplementation(() => undefined);
    let closed = false;
    const closing = host.close().then(() => { closed = true; });
    await flush();
    expect(closed).toBe(false);
    browsers[0]!.exit({ stderrTail: '' });
    await closing;
    // Closed: nothing new starts.
    await host.open(ctx, fakeViewer(), { url: 'http://localhost:5173/' });
    expect(browsers).toHaveLength(1);
  });

  it('an open whose probe is blocked across a slow settle neither adopts nor asks, and no start follows', async () => {
    const { host, ctx, devServers, probe } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 5173 });
    await host.run('run-1', 5173);
    let finishStop!: () => void;
    devServers[0]!.stop.mockImplementationOnce(() => new Promise<void>(resolve => { finishStop = resolve; }).then(() => true));
    let finishProbe!: (answering: boolean) => void;
    probe.mockImplementationOnce(() => new Promise<boolean>(resolve => { finishProbe = resolve; }));
    devServers[0]!.set('exited');
    const before = viewer.messages.length;
    const opening = host.open(ctx, viewer, { port: 5173 });
    const settling = host.settle('run-1', ctx.dataDir, 0);
    finishProbe(true);
    await opening;
    const after = viewer.messages.slice(before).flatMap(msg => (msg.t === 'state' ? [msg.stage] : []));
    expect(after).not.toContain('needs-approval');
    expect(after).not.toContain('streaming');
    // While the owned server stops, its port is still held.
    expect(host.portOwner(5173)?.runId).toBe('run-1');
    await host.run('run-1', 5173);
    expect(devServers).toHaveLength(1);
    finishStop();
    await settling;
    expect(host.portOwner(5173)).toBeUndefined();
  });

  it('an old context never acts on its replacement', async () => {
    const { host, ctx, store, devServers } = make();
    await host.open(ctx, fakeViewer(), { port: 5173 });
    const other = fakeViewer();
    await host.open({ ...ctx, store: { ...store } as unknown as typeof ctx.store }, other, { port: 5173 });
    expect(other.messages).toEqual([{ t: 'state', stage: 'worktree-removed' }]);
    await host.run('run-1', 5173);
    expect(devServers).toHaveLength(1);
  });
});

describe('PreviewHost removal fence', () => {
  const make = useHostFixture();

  it('releases the entry on the removed checkout and refuses opens, starts and addresses until the removal ends', async () => {
    const { host, ctx, devServers } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 5173 });
    await host.run('run-1', 5173);
    const end = await host.beginRemoval({ runId: 'run-1', worktreePath: ctx.worktreePath });
    expect(devServers[0]!.stop).toHaveBeenCalledExactlyOnceWith('release');
    expect(viewer.messages.at(-1)).toEqual({ t: 'state', stage: 'worktree-removed' });
    const blocked = fakeViewer();
    await host.open(ctx, blocked, { port: 5173 });
    expect(blocked.messages).toEqual([{ t: 'state', stage: 'worktree-removed' }]);
    expect(host.admits(ctx)).toBe(false);
    // The removal failed: the fence ends, and a later explicit open revalidates the checkout.
    end();
    end();
    expect(host.admits(ctx)).toBe(true);
    const retried = fakeViewer();
    await host.open(ctx, retried, { port: 5173 });
    expect(stages(retried)).toContain('needs-approval');
  });

  it('fences a checkout with no entry, and a stale pane after a successful removal opens nothing', async () => {
    const { host, ctx, browsers } = make();
    const end = await host.beginRemoval({ runId: 'run-1', worktreePath: ctx.worktreePath });
    const early = fakeViewer();
    await host.open(ctx, early, { url: 'http://localhost:5173/' });
    expect(early.messages).toEqual([{ t: 'state', stage: 'worktree-removed' }]);
    rmSync(ctx.worktreePath, { recursive: true, force: true });
    end();
    const stale = fakeViewer();
    await host.open(ctx, stale, { url: 'http://localhost:5173/' });
    expect(stale.messages).toEqual([{ t: 'state', stage: 'worktree-removed' }]);
    expect(browsers).toHaveLength(0);
  });

  it("leaves a run's entry on another checkout alone", async () => {
    const { host, ctx, devServers } = make();
    await host.open(ctx, fakeViewer(), { port: 5173 });
    await host.run('run-1', 5173);
    const end = await host.beginRemoval({ runId: 'run-1', worktreePath: join(ctx.dataDir, 'old-checkout') });
    expect(devServers[0]!.stop).not.toHaveBeenCalled();
    end();
  });

  it('refuses an agent connection on a fenced checkout', async () => {
    const { host, ctx } = make();
    const grant = host.grantAgent('run-1', () => ctx);
    const end = await host.beginRemoval({ runId: 'run-1', worktreePath: ctx.worktreePath });
    await expect(host.connectAgent(grant.token, { send: vi.fn(), close: vi.fn() } as never)).resolves.toEqual({ refused: "This task's worktree is gone or being removed" });
    end();
  });
});

describe('PreviewHost admission and demand (review round 2)', () => {
  const make = useHostFixture();

  /** Settle with a held browser exit, so the teardown stays pending until `exit`. */
  async function settlingWithHeldExit(env: ReturnType<typeof make>) {
    await env.host.open(env.ctx, fakeViewer(), { url: 'http://localhost:5173/' });
    env.exitOnClose.value = false;
    const settling = env.host.settle('run-1', env.ctx.dataDir, 0);
    await flush();
    return { settling, exit: () => env.browsers[0]!.exit({ stderrTail: '' }) };
  }

  it('an open waiting for the teardown whose viewer left starts nothing and arms no timer', async () => {
    const env = make();
    const held = await settlingWithHeldExit(env);
    const viewer = fakeViewer();
    const waiting = env.host.open(env.ctx, viewer, { url: 'http://localhost:5173/' });
    env.host.detach('run-1', viewer);
    held.exit();
    await Promise.all([held.settling, waiting]);
    expect(env.browsers).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a newer explicit open supersedes a waiting one; a refused automatic resume does not', async () => {
    const env = make();
    const held = await settlingWithHeldExit(env);
    const first = fakeViewer();
    const second = fakeViewer();
    const firstOpen = env.host.open(env.ctx, first, { url: 'http://localhost:5173/' });
    // An automatic resume during the teardown is refused with the end state: it cancels nothing.
    const resumed = fakeViewer();
    await env.host.open(env.ctx, resumed, { url: 'http://localhost:5173/' }, { resume: true });
    expect(resumed.messages).toEqual([{ t: 'state', stage: 'settled' }]);
    const secondOpen = env.host.open(env.ctx, second, { url: 'http://localhost:5173/' });
    held.exit();
    await Promise.all([held.settling, firstOpen, secondOpen]);
    expect(env.browsers).toHaveLength(2);
    expect(stages(first)).not.toContain('loading');
    expect(stages(second)).toContain('loading');
  });

  it('a viewer leaving during a teardown arms no idle timer', async () => {
    const env = make();
    const viewer = fakeViewer();
    await env.host.open(env.ctx, viewer, { url: 'http://localhost:5173/' });
    env.exitOnClose.value = false;
    const settling = env.host.settle('run-1', env.ctx.dataDir, 0);
    await flush();
    // The teardown's own exit deadline runs; the detach adds no idle timer beside it.
    const before = vi.getTimerCount();
    env.host.detach('run-1', viewer);
    expect(vi.getTimerCount()).toBe(before);
    env.browsers[0]!.exit({ stderrTail: '' });
    await settling;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a deleted run is never admitted again, even by an open that waited for its teardown', async () => {
    const env = make();
    const held = await settlingWithHeldExit(env);
    const waiting = fakeViewer();
    const opening = env.host.open(env.ctx, waiting, { url: 'http://localhost:5173/' });
    env.store.deleteRun('run-1');
    held.exit();
    await Promise.all([held.settling, opening]);
    expect(waiting.messages.at(-1)).toEqual({ t: 'state', stage: 'worktree-removed' });
    const stale = fakeViewer();
    await env.host.open(env.ctx, stale, { url: 'http://localhost:5173/' });
    expect(stale.messages).toEqual([{ t: 'state', stage: 'worktree-removed' }]);
    expect(env.browsers).toHaveLength(1);
    expect(env.host.admits(env.ctx)).toBe(false);
  });

  it("a disposed store's context is refused; a replacement store waits for the old browser's exit", async () => {
    const env = make();
    await env.host.open(env.ctx, fakeViewer(), { url: 'http://localhost:5173/' });
    env.exitOnClose.value = false;
    const disposing = env.host.releaseStore(env.ctx.store);
    await flush();
    const stale = fakeViewer();
    await env.host.open(env.ctx, stale, { url: 'http://localhost:5173/' });
    expect(stale.messages).toEqual([{ t: 'state', stage: 'worktree-removed' }]);
    // The replacement reads the same run from a new store object of the same data dir.
    const replacement = { ...env.ctx, store: { ...env.ctx.store } as typeof env.ctx.store };
    let opened = false;
    const opening = env.host.open(replacement, fakeViewer(), { url: 'http://localhost:5173/' }).then(() => { opened = true; });
    await flush();
    expect(opened).toBe(false);
    expect(env.browsers).toHaveLength(1);
    env.browsers[0]!.exit({ stderrTail: '' });
    await Promise.all([disposing, opening]);
    expect(env.browsers).toHaveLength(2);
  });

  it('an idle close keeps its exit: a deletion waits for it before removing the profile', async () => {
    const env = make();
    const profile = join(env.dataDir, 'preview', 'run-1', 'profile');
    mkdirSync(profile, { recursive: true });
    const viewer = fakeViewer();
    await env.host.open(env.ctx, viewer, { url: 'http://localhost:5173/' });
    env.exitOnClose.value = false;
    env.host.detach('run-1', viewer);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(env.browsers[0]!.close).toHaveBeenCalled();
    let deleted = false;
    const deleting = env.host.release('run-1', { deleteProfile: true, dataDir: env.dataDir }).then(() => { deleted = true; });
    await flush();
    expect(deleted).toBe(false);
    expect(existsSync(profile)).toBe(true);
    env.browsers[0]!.exit({ stderrTail: '' });
    await deleting;
    expect(existsSync(profile)).toBe(false);
  });
});

describe('PreviewHost restored opens (a remounted pane reopening its saved target)', () => {
  const make = useHostFixture();

  it('a restored open on a settled run with no live entry shows the end and starts nothing; Reopen starts', async () => {
    const { host, ctx, store, browsers } = make();
    Object.assign(store.getRun('run-1')!, { status: RUN_STATUS.review });
    const remounted = fakeViewer();
    await host.open(ctx, remounted, { port: 5173 }, { viewerId: 'pane-2', restored: true });
    expect(remounted.messages).toEqual([{ t: 'state', stage: 'settled' }]);
    expect(browsers).toHaveLength(0);
    await host.open(ctx, remounted, { url: 'http://localhost:5173/' }, { viewerId: 'pane-2' });
    expect(browsers).toHaveLength(1);
  });

  it('a restored open during the teardown shows the end and does not cancel a waiting explicit open', async () => {
    const { host, ctx, browsers, exitOnClose } = make();
    await host.open(ctx, fakeViewer(), { url: 'http://localhost:5173/' }, { viewerId: 'pane-1' });
    exitOnClose.value = false;
    const settling = host.settle('run-1', ctx.dataDir, 0);
    await flush();
    const explicit = fakeViewer();
    const opening = host.open(ctx, explicit, { url: 'http://localhost:5173/' }, { viewerId: 'pane-1' });
    const remounted = fakeViewer();
    await host.open(ctx, remounted, { url: 'http://localhost:5173/' }, { viewerId: 'pane-2', restored: true });
    expect(remounted.messages).toEqual([{ t: 'state', stage: 'settled' }]);
    browsers[0]!.exit({ stderrTail: '' });
    await Promise.all([settling, opening]);
    expect(browsers).toHaveLength(2);
    expect(stages(explicit)).toContain('loading');
  });

  it('a restored open of a removed checkout still shows worktree-removed', async () => {
    const { host, ctx, store } = make();
    store.deleteRun('run-1');
    const remounted = fakeViewer();
    await host.open(ctx, remounted, { port: 5173 }, { viewerId: 'pane-2', restored: true });
    expect(remounted.messages).toEqual([{ t: 'state', stage: 'worktree-removed' }]);
  });

  it('a remounted pane with a new viewer id takes the live entry back; a reconnect another tab took stays refused', async () => {
    const { host, ctx, browsers } = make();
    const first = fakeViewer();
    await host.open(ctx, first, { url: 'http://localhost:5173/' }, { viewerId: 'pane-1' });
    const remounted = fakeViewer();
    await host.open(ctx, remounted, { url: 'http://localhost:5173/' }, { viewerId: 'pane-2', restored: true });
    expect(remounted.messages.some(message => message.t === 'replaced')).toBe(false);
    expect(browsers).toHaveLength(1);
    // The first pane's reconnect is a resume: the pane that took the run keeps it, with or without `restored`.
    const reconnect = fakeViewer();
    await host.open(ctx, reconnect, { url: 'http://localhost:5173/' }, { viewerId: 'pane-1', resume: true, restored: true });
    expect(reconnect.messages.at(-1)).toMatchObject({ t: 'replaced' });
    expect(reconnect.closed).toEqual([{ code: 4001, reason: 'replaced' }]);
  });
});
