import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ChromiumMissingError, PREVIEW_BROWSER_IDLE_MS, type BrowserExit, type PreviewHostDeps } from './host.ts';
import { fakeAgentClient, fakeCdp, fakeConnection, fakeViewer } from './preview.testkit.ts';
import { flush, stages, useHostFixture } from './host.testkit.ts';

/** A download the test finishes, with Chromium missing until it does. */
function heldDownload() {
  let installed = false;
  let finish!: (path: string) => void;
  let progress!: (received: number, total: number) => void;
  const download = vi.fn(({ onProgress }: Parameters<NonNullable<PreviewHostDeps['download']>>[0]) => {
    progress = onProgress;
    return new Promise<string>(resolve => { finish = path => { installed = true; resolve(path); }; });
  });
  return {
    download,
    missing: () => (installed ? undefined : new ChromiumMissingError('none')),
    finish: (path = '/cache/chrome') => finish(path),
    progress: (received: number, total: number) => progress(received, total),
  };
}

/** A first browser whose page setup fails and whose exit the test holds; later ones start and exit normally. */
function heldFailedBrowser() {
  let exitFirst: (() => void) | undefined;
  const launchBrowser = vi.fn(async () => {
    const cdp = fakeCdp();
    let exit!: (info: BrowserExit) => void;
    const exited = new Promise<BrowserExit>(resolve => (exit = resolve));
    const first = launchBrowser.mock.calls.length === 1;
    if (first) {
      vi.mocked(cdp.cdp.send).mockRejectedValue(new Error('page setup refused'));
      exitFirst = () => exit({ signal: 'SIGTERM', stderrTail: '' });
    }
    const close = vi.fn(() => { if (!first) exit({ signal: 'SIGTERM', stderrTail: '' }); });
    return { cdp: cdp.cdp, connection: fakeConnection().connection, pageTargetId: 'PANE', close, exited };
  });
  return { launchBrowser, exitFirst: () => exitFirst?.() };
}

describe('PreviewHost demand after awaits (review round 3)', () => {
  const make = useHostFixture();

  it('a download held past the viewer leaving and the idle timeout launches nothing', async () => {
    const held = heldDownload();
    const { host, ctx, browsers } = make(undefined, held.missing, undefined, { download: held.download });
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { url: 'http://localhost:3000/a' });
    const downloading = host.handle(ctx, viewer, { t: 'download' });
    host.detach('run-1', viewer);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    held.finish();
    await downloading;
    expect(browsers).toHaveLength(0);
  });

  it('a new target hears no stale progress or result and is not sent to the old URL; another pane still is', async () => {
    const held = heldDownload();
    const { host, ctx, browsers } = make(undefined, held.missing, undefined, { download: held.download });
    const viewer = fakeViewer();
    const other = fakeViewer();
    const otherCtx = { ...ctx, runId: 'run-2' };
    await host.open(ctx, viewer, { url: 'http://localhost:3000/a' });
    await host.open(otherCtx, other, { url: 'http://localhost:3000/b' });
    const first = host.handle(ctx, viewer, { t: 'download' });
    const second = host.handle(otherCtx, other, { t: 'download' });
    await host.open(ctx, viewer, { agent: true });
    const before = viewer.messages.length;
    held.progress(10, 10);
    held.finish();
    await Promise.all([first, second]);
    expect(viewer.messages.slice(before).some(message => message.t === 'downloadProgress')).toBe(false);
    expect(other.messages).toContainEqual({ t: 'downloadProgress', received: 10, total: 10 });
    // Only the other pane's request launched a browser, on its own page.
    expect(browsers).toHaveLength(1);
    expect(browsers[0]!.profileDir).toContain('run-2');
  });

  it('a download that ends after the checkout went starts nothing', async () => {
    const held = heldDownload();
    const { host, ctx, browsers } = make(undefined, held.missing, undefined, { download: held.download });
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { url: 'http://localhost:3000/a' });
    const downloading = host.handle(ctx, viewer, { t: 'download' });
    rmSync(ctx.worktreePath, { recursive: true, force: true });
    held.finish();
    await downloading;
    expect(browsers).toHaveLength(0);
  });

  it('an agent connection whose launch outlived the checkout is refused and leaves no browser', async () => {
    let open!: () => void;
    const gate = new Promise<void>(resolve => { open = resolve; });
    const { host, ctx, browsers } = make(undefined, undefined, () => gate);
    const grant = host.grantAgent('run-1', () => ctx);
    const connecting = host.connectAgent(grant.token, fakeAgentClient());
    await flush();
    rmSync(ctx.worktreePath, { recursive: true, force: true });
    open();
    expect(await connecting).toMatchObject({ refused: expect.any(String) });
    expect(browsers.every(browser => vi.mocked(browser.close).mock.calls.length > 0)).toBe(true);
  });

  it("an older probe's positive answer after a newer negative one never overrides needs-approval", async () => {
    const { host, ctx, probe, browsers } = make();
    let answerFirst!: (answering: boolean) => void;
    probe.mockImplementationOnce(() => new Promise<boolean>(resolve => { answerFirst = resolve; }));
    probe.mockImplementationOnce(async () => false);
    const viewer = fakeViewer();
    const older = host.open(ctx, viewer, { port: 5173 });
    await host.open(ctx, viewer, { port: 5173 });
    expect(stages(viewer).at(-1)).toBe('needs-approval');
    answerFirst(true);
    await older;
    expect(stages(viewer).at(-1)).toBe('needs-approval');
    expect(browsers).toHaveLength(0);
  });
});

describe('PreviewHost duplicate settlement ends (review round 3)', () => {
  const make = useHostFixture();

  it('a duplicate end joins its own pending teardown and adds no signal or notice', async () => {
    const { host, ctx, browsers, exitOnClose } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { url: 'http://localhost:5173/' });
    exitOnClose.value = false;
    const first = host.settle('run-1', ctx.dataDir, 0);
    let duplicateDone = false;
    const duplicate = host.settle('run-1', ctx.dataDir, 0).then(() => { duplicateDone = true; });
    await flush();
    expect(duplicateDone).toBe(false);
    expect(browsers[0]!.close).toHaveBeenCalledOnce();
    browsers[0]!.exit({ stderrTail: '' });
    await Promise.all([first, duplicate]);
    expect(viewer.messages.filter(message => message.t === 'state' && message.stage === 'settled')).toHaveLength(1);
  });
});

describe('PreviewHost relaunch and re-registration after awaits (review round 4)', () => {
  const make = useHostFixture();

  it('Retry waits for the failed browser to exit before it launches on the same profile', async () => {
    const held = heldFailedBrowser();
    const { host, ctx } = make(undefined, undefined, undefined, { launchBrowser: held.launchBrowser });
    const viewer = fakeViewer();
    let launchesWhileHeld: number;
    let stageWhileHeld: string | undefined;
    try {
      await host.open(ctx, viewer, { url: 'http://localhost:5173/' });
      expect(stages(viewer).at(-1)).toBe('browser-exited');
      const retrying = host.handle(ctx, viewer, { t: 'retryBrowser' });
      await flush();
      launchesWhileHeld = held.launchBrowser.mock.calls.length;
      stageWhileHeld = stages(viewer).at(-1);
      held.exitFirst();
      await retrying;
    } finally {
      held.exitFirst();
    }
    expect(launchesWhileHeld).toBe(1);
    // The pane hears the Retry at once, not after the wait.
    expect(stageWhileHeld).toBe('loading');
    expect(held.launchBrowser).toHaveBeenCalledTimes(2);
    expect(host.ownsBrowser(ctx.runId)).toBe(true);
  });

  it('a Retry whose wait outlives the release or the checkout launches nothing', async () => {
    for (const invalidate of ['release', 'checkout'] as const) {
      const held = heldFailedBrowser();
      const { host, ctx } = make(undefined, undefined, undefined, { launchBrowser: held.launchBrowser });
      const viewer = fakeViewer();
      let launchesWhileHeld: number;
      try {
        await host.open(ctx, viewer, { url: 'http://localhost:5173/' });
        const retrying = host.handle(ctx, viewer, { t: 'retryBrowser' });
        await flush();
        launchesWhileHeld = held.launchBrowser.mock.calls.length;
        const releasing = invalidate === 'release' ? host.release(ctx.runId) : undefined;
        if (invalidate === 'checkout') rmSync(ctx.worktreePath, { recursive: true, force: true });
        held.exitFirst();
        await Promise.all([retrying, releasing]);
      } finally {
        held.exitFirst();
      }
      expect(launchesWhileHeld).toBe(1);
      expect(held.launchBrowser).toHaveBeenCalledTimes(1);
      expect(host.ownsBrowser(ctx.runId)).toBe(false);
      // A lost checkout leaves the pane on worktree-removed, not loading; a release says it once.
      expect(stages(viewer).at(-1)).toBe('worktree-removed');
      expect(stages(viewer).filter(stage => stage === 'worktree-removed')).toHaveLength(1);
    }
  });

  it('an agent connecting while an idle-closed browser still exits launches only after the exit', async () => {
    const { host, ctx, browsers, exitOnClose } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { url: 'http://localhost:5173/' });
    exitOnClose.value = false;
    host.detach(ctx.runId, viewer);
    await vi.advanceTimersByTimeAsync(PREVIEW_BROWSER_IDLE_MS);
    expect(browsers[0]!.close).toHaveBeenCalledOnce();
    const grant = host.grantAgent(ctx.runId, () => ctx);
    const exitFirst = () => browsers[0]!.exit({ signal: 'SIGTERM', stderrTail: '' });
    let launchesWhileHeld: number;
    let link: Awaited<ReturnType<typeof host.connectAgent>>;
    try {
      const connecting = host.connectAgent(grant.token, fakeAgentClient());
      await flush();
      launchesWhileHeld = browsers.length;
      exitFirst();
      link = await connecting;
    } finally {
      exitFirst();
    }
    expect(launchesWhileHeld).toBe(1);
    expect(browsers).toHaveLength(2);
    expect(link).not.toHaveProperty('refused');
  });

  it('a re-registration whose stop outlives the checkout tells the pane worktree-removed, not needs-approval', async () => {
    const { host, ctx, devServers } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 5173 });
    await host.run(ctx.runId, 5173);
    let finish: (() => void) | undefined;
    devServers[0]!.stop.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      devServers[0]!.set('stopped');
    });
    let before = 0;
    try {
      const replacing = host.replaced(ctx.runId, 5173);
      await flush();
      // The checkout goes with no release: the run and its registration stay in the store.
      rmSync(ctx.worktreePath, { recursive: true, force: true });
      before = viewer.messages.length;
      finish?.();
      await replacing;
    } finally {
      finish?.();
    }
    const after = stages({ ...viewer, messages: viewer.messages.slice(before) });
    expect(after).not.toContain('needs-approval');
    expect(after.at(-1)).toBe('worktree-removed');
  });
});

describe('PreviewHost profile deletion across stores (review round 3)', () => {
  const make = useHostFixture();
  const profileOf = (dataDir: string) => join(dataDir, 'preview', 'run-1', 'profile');

  it("a replacement store's deletion waits for the dead store's browser to exit before removing the profile", async () => {
    const { host, ctx, browsers, exitOnClose } = make();
    mkdirSync(profileOf(ctx.dataDir), { recursive: true });
    await host.open(ctx, fakeViewer(), { url: 'http://localhost:5173/' });
    exitOnClose.value = false;
    const disposing = host.releaseStore(ctx.store);
    const replacement = { ...ctx.store } as typeof ctx.store;
    let deleted = false;
    const deleting = host.release('run-1', { deleteProfile: true, dataDir: ctx.dataDir, store: replacement }).then(() => { deleted = true; });
    await flush();
    expect(deleted).toBe(false);
    expect(existsSync(profileOf(ctx.dataDir))).toBe(true);
    browsers[0]!.exit({ stderrTail: '' });
    await Promise.all([disposing, deleting]);
    expect(existsSync(profileOf(ctx.dataDir))).toBe(false);
  });

  it("a dead store's deletion never removes a live replacement's profile or entry", async () => {
    const { host, ctx, browsers } = make();
    mkdirSync(profileOf(ctx.dataDir), { recursive: true });
    await host.open(ctx, fakeViewer(), { url: 'http://localhost:5173/' });
    await host.releaseStore(ctx.store);
    const replacement = { ...ctx, store: { ...ctx.store } as typeof ctx.store };
    await host.open(replacement, fakeViewer(), { url: 'http://localhost:5173/' });
    expect(browsers).toHaveLength(2);
    await host.release('run-1', { deleteProfile: true, dataDir: ctx.dataDir, store: ctx.store });
    expect(existsSync(profileOf(ctx.dataDir))).toBe(true);
    expect(host.ownsBrowser('run-1')).toBe(true);
    expect(browsers[1]!.close).not.toHaveBeenCalled();
  });

  it("a stale deletion with no entry left never removes the profile of a replacement opened right after it", async () => {
    const { host, ctx, browsers } = make();
    await host.open(ctx, fakeViewer(), { url: 'http://localhost:5173/' });
    await host.releaseStore(ctx.store);
    const replacement = { ...ctx, store: { ...ctx.store } as typeof ctx.store };
    const deleting = host.release('run-1', { deleteProfile: true, dataDir: ctx.dataDir, store: ctx.store });
    const opening = host.open(replacement, fakeViewer(), { url: 'http://localhost:5173/' });
    // The replacement writes its profile before the deletion is awaited.
    const sentinel = join(profileOf(ctx.dataDir), 'sentinel');
    mkdirSync(profileOf(ctx.dataDir), { recursive: true });
    writeFileSync(sentinel, '');
    await Promise.all([deleting, opening]);
    expect(existsSync(sentinel)).toBe(true);
    expect(browsers).toHaveLength(2);
    expect(host.ownsBrowser('run-1')).toBe(true);
  });
});
