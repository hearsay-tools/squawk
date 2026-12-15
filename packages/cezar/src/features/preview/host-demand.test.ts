import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ChromiumMissingError, PREVIEW_BROWSER_IDLE_MS, type BrowserExit, type BrowserHandle, type PreviewHostDeps } from './host.ts';
import { fakeAgentClient, fakeCdp, fakeConnection, fakeViewer } from './preview.testkit.ts';
import { flush, stages, useHostFixture } from './host.testkit.ts';

/** A download the test finishes, with Chromium missing until it does. */
function heldDownload() {
  let installed = false;
  let finish!: (path: string) => void;
  let fail!: (error: Error) => void;
  let progress!: (received: number, total: number) => void;
  const download = vi.fn(({ onProgress }: Parameters<NonNullable<PreviewHostDeps['download']>>[0]) => {
    progress = onProgress;
    return new Promise<string>((resolve, reject) => { finish = path => { installed = true; resolve(path); }; fail = reject; });
  });
  return {
    download,
    missing: () => (installed ? undefined : new ChromiumMissingError('none')),
    finish: (path = '/cache/chrome') => finish(path),
    fail: (error = new Error('connection reset')) => fail(error),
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

/** A promise the test opens. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>(resolve => { open = resolve; });
  return { wait: () => opened, open: () => open() };
}

/** Browsers whose first page-session command waits for the gate, then fails when `fail` is set. */
function heldSessionBrowser(fail: boolean) {
  const held = gate();
  const handles: Array<BrowserHandle & { close: ReturnType<typeof vi.fn> }> = [];
  const launchBrowser = vi.fn(async () => {
    const cdp = fakeCdp();
    vi.mocked(cdp.cdp.send).mockImplementationOnce(async () => {
      await held.wait();
      if (fail) throw new Error('page setup refused');
      return {};
    });
    let exit!: (info: BrowserExit) => void;
    const exited = new Promise<BrowserExit>(resolve => (exit = resolve));
    const handle = { cdp: cdp.cdp, connection: fakeConnection().connection, pageTargetId: 'PANE', exited, close: vi.fn(() => exit({ signal: 'SIGTERM', stderrTail: '' })) };
    handles.push(handle);
    return handle;
  });
  return { launchBrowser, handles, open: held.open };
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
      return true;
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

describe('PreviewHost checkout lost while Chromium launches or downloads (review round 5, H4)', () => {
  const make = useHostFixture();
  const after = (viewer: ReturnType<typeof fakeViewer>, from: number) => stages({ ...viewer, messages: viewer.messages.slice(from) });

  it('a launch that outlives the checkout tells the pane worktree-removed once, on success and on failure', async () => {
    for (const fails of [false, true]) {
      const held = gate();
      const { host, ctx, browsers } = make(undefined, () => (fails ? new Error('spawn failed') : undefined), held.wait);
      const viewer = fakeViewer();
      let before = 0;
      try {
        const opening = host.open(ctx, viewer, { url: 'http://localhost:5173/' });
        await flush();
        expect(stages(viewer).at(-1)).toBe('loading');
        rmSync(ctx.worktreePath, { recursive: true, force: true });
        before = viewer.messages.length;
        held.open();
        await opening;
      } finally {
        held.open();
      }
      expect(after(viewer, before)).toEqual(['worktree-removed']);
      expect(host.ownsBrowser(ctx.runId)).toBe(false);
      expect(browsers.every(browser => vi.mocked(browser.close).mock.calls.length > 0)).toBe(true);
    }
  });

  it('a page session that outlives the checkout tells worktree-removed once and closes its browser, on success and on failure', async () => {
    for (const fails of [false, true]) {
      const held = heldSessionBrowser(fails);
      const { host, ctx } = make(undefined, undefined, undefined, { launchBrowser: held.launchBrowser });
      const viewer = fakeViewer();
      let before = 0;
      try {
        const opening = host.open(ctx, viewer, { url: 'http://localhost:5173/' });
        await flush();
        expect(held.handles).toHaveLength(1);
        rmSync(ctx.worktreePath, { recursive: true, force: true });
        before = viewer.messages.length;
        held.open();
        await opening;
      } finally {
        held.open();
      }
      expect(after(viewer, before)).toEqual(['worktree-removed']);
      expect(host.ownsBrowser(ctx.runId)).toBe(false);
      expect(held.handles[0]!.close).toHaveBeenCalled();
    }
  });

  it('two targets sharing one launch hear worktree-removed once and the page is never loaded', async () => {
    const held = gate();
    const { host, ctx, browsers } = make(undefined, undefined, held.wait);
    const viewer = fakeViewer();
    let before = 0;
    try {
      const first = host.open(ctx, viewer, { url: 'http://localhost:5173/a' });
      await flush();
      const second = host.open(ctx, viewer, { url: 'http://localhost:5173/b' });
      await flush();
      rmSync(ctx.worktreePath, { recursive: true, force: true });
      before = viewer.messages.length;
      held.open();
      await Promise.all([first, second]);
    } finally {
      held.open();
    }
    expect(after(viewer, before)).toEqual(['worktree-removed']);
    expect(browsers).toHaveLength(1);
    expect(browsers[0]!.cdpFake.sent('Page.navigate')).toHaveLength(0);
  });

  it('a pane that replaced the viewer during the launch hears the outcome; the replaced viewer does not', async () => {
    const held = gate();
    const { host, ctx } = make(undefined, undefined, held.wait);
    const older = fakeViewer();
    const newer = fakeViewer();
    let olderBefore = 0;
    let newerBefore = 0;
    try {
      const first = host.open(ctx, older, { url: 'http://localhost:5173/' });
      await flush();
      const second = host.open(ctx, newer, { url: 'http://localhost:5173/' });
      await flush();
      rmSync(ctx.worktreePath, { recursive: true, force: true });
      olderBefore = older.messages.length;
      newerBefore = newer.messages.length;
      held.open();
      await Promise.all([first, second]);
    } finally {
      held.open();
    }
    expect(after(newer, newerBefore)).toEqual(['worktree-removed']);
    expect(older.messages.slice(olderBefore)).toEqual([]);
  });

  it('a launch the pane left for a port needing approval or the agent page tells that target nothing, on success and on failure', async () => {
    for (const fails of [false, true]) {
      for (const target of [{ port: 5173 }, { agent: true as const }]) {
        const held = gate();
        const { host, ctx, browsers } = make(undefined, () => (fails ? new Error('spawn failed') : undefined), held.wait);
        const viewer = fakeViewer();
        let before = 0;
        try {
          const first = host.open(ctx, viewer, { url: 'http://localhost:3000/a' });
          await flush();
          await host.open(ctx, viewer, target);
          expect(stages(viewer).at(-1)).toBe('port' in target ? 'needs-approval' : 'agent-idle');
          rmSync(ctx.worktreePath, { recursive: true, force: true });
          before = viewer.messages.length;
          held.open();
          await first;
        } finally {
          held.open();
        }
        expect(viewer.messages.slice(before)).toEqual([]);
        expect(host.ownsBrowser(ctx.runId)).toBe(false);
        expect(browsers.every(browser => vi.mocked(browser.close).mock.calls.length > 0)).toBe(true);
      }
    }
  });

  it('an agent joining a launch the pane left is no pane request: the pane hears nothing, an agent failure is kept', async () => {
    for (const ending of ['checkout', 'failure'] as const) {
      const held = gate();
      const { host, ctx } = make(undefined, () => (ending === 'failure' ? new Error('spawn failed') : undefined), held.wait);
      const viewer = fakeViewer();
      let before = 0;
      let link: Awaited<ReturnType<typeof host.connectAgent>>;
      try {
        const first = host.open(ctx, viewer, { url: 'http://localhost:3000/a' });
        await flush();
        await host.open(ctx, viewer, { port: 5173 });
        const grant = host.grantAgent(ctx.runId, () => ctx);
        const connecting = host.connectAgent(grant.token, fakeAgentClient());
        await flush();
        if (ending === 'checkout') rmSync(ctx.worktreePath, { recursive: true, force: true });
        before = viewer.messages.length;
        held.open();
        [link] = await Promise.all([connecting, first]);
      } finally {
        held.open();
      }
      expect(viewer.messages.slice(before)).toEqual([]);
      expect(link).toMatchObject({ refused: expect.any(String) });
      if (ending === 'failure') {
        // The agent's failure stays: its next connection is refused, and the pane's Retry clears it.
        const again = host.grantAgent(ctx.runId, () => ctx);
        expect(await host.connectAgent(again.token, fakeAgentClient())).toMatchObject({ refused: expect.stringContaining('failed') });
      }
    }
  });

  it('a launch that ends while the pane probes another port leaves the probe the only worktree-removed', async () => {
    const held = gate();
    const { host, ctx, probe } = make(undefined, undefined, held.wait);
    let answer: ((answering: boolean) => void) | undefined;
    probe.mockImplementationOnce(() => new Promise<boolean>(resolve => { answer = resolve; }));
    const viewer = fakeViewer();
    let before = 0;
    try {
      const first = host.open(ctx, viewer, { url: 'http://localhost:3000/a' });
      await flush();
      const probing = host.open(ctx, viewer, { port: 5173 });
      await flush();
      rmSync(ctx.worktreePath, { recursive: true, force: true });
      before = viewer.messages.length;
      held.open();
      await first;
      expect(viewer.messages.slice(before)).toEqual([]);
      answer?.(false);
      await probing;
    } finally {
      held.open();
      answer?.(false);
    }
    expect(after(viewer, before)).toEqual(['worktree-removed']);
  });

  it('a launch failing after an idle close stores no failure: the next pane launches again', async () => {
    const held = gate();
    let launches = 0;
    const { host, ctx, browsers } = make(undefined, () => (++launches === 1 ? new Error('spawn failed') : undefined), () => (launches === 0 ? held.wait() : Promise.resolve()));
    const viewer = fakeViewer();
    try {
      const first = host.open(ctx, viewer, { url: 'http://localhost:3000/a' });
      await flush();
      host.detach(ctx.runId, viewer);
      await vi.advanceTimersByTimeAsync(PREVIEW_BROWSER_IDLE_MS);
      held.open();
      await first;
    } finally {
      held.open();
    }
    const next = fakeViewer();
    await host.open(ctx, next, { url: 'http://localhost:3000/a' });
    // The stored-failure stages a launch failure produces: neither reaches the next pane.
    expect(stages(next).filter(stage => stage === 'browser-exited' || stage === 'sandbox-failed')).toEqual([]);
    expect(stages(next)).toContain('loading');
    expect(launches).toBe(2);
    expect(browsers).toHaveLength(1);
    expect(host.ownsBrowser(ctx.runId)).toBe(true);
  });

  it('a download that ends after the checkout went tells the pane worktree-removed once, on success and on failure', async () => {
    for (const fails of [false, true]) {
      const held = heldDownload();
      const { host, ctx, browsers } = make(undefined, held.missing, undefined, { download: held.download });
      const viewer = fakeViewer();
      await host.open(ctx, viewer, { url: 'http://localhost:3000/a' });
      // A double click: two requests of the same pane on the same target share one result.
      const downloading = [host.handle(ctx, viewer, { t: 'download' }), host.handle(ctx, viewer, { t: 'download' })];
      await flush();
      rmSync(ctx.worktreePath, { recursive: true, force: true });
      const before = viewer.messages.length;
      held.progress(10, 10);
      if (fails) held.fail();
      else held.finish();
      await Promise.all(downloading);
      expect(viewer.messages.slice(before).filter(message => message.t !== 'state')).toEqual([]);
      expect(after(viewer, before)).toEqual(['worktree-removed']);
      expect(browsers).toHaveLength(0);
    }
  });

  it('a download whose pane moved to a newer target tells that target nothing when the checkout went', async () => {
    const held = heldDownload();
    const { host, ctx, browsers } = make(undefined, held.missing, undefined, { download: held.download });
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { url: 'http://localhost:3000/a' });
    const downloading = host.handle(ctx, viewer, { t: 'download' });
    await host.open(ctx, viewer, { agent: true });
    rmSync(ctx.worktreePath, { recursive: true, force: true });
    const before = viewer.messages.length;
    held.finish();
    await downloading;
    expect(viewer.messages.slice(before)).toEqual([]);
    expect(browsers).toHaveLength(0);
  });
});

describe('PreviewHost entrances after a lost checkout (review round 6)', () => {
  const make = useHostFixture();
  const after = (viewer: ReturnType<typeof fakeViewer>, from: number) => stages({ ...viewer, messages: viewer.messages.slice(from) });

  /** A pane on port 5173 whose first launch fails; the Retry's launch waits for `held`. */
  async function retryInFlight() {
    const held = gate();
    let launches = 0;
    const env = make(undefined, () => (launches === 1 ? new Error('spawn failed') : undefined), () => (++launches === 2 ? held.wait() : Promise.resolve()));
    const viewer = fakeViewer();
    await env.host.open(env.ctx, viewer, { port: 5173 });
    await env.host.run(env.ctx.runId, 5173);
    env.devServers[0]!.set('up');
    await flush();
    expect(stages(viewer).at(-1)).toBe('browser-exited');
    const retrying = env.host.handle(env.ctx, viewer, { t: 'retryBrowser' });
    await flush();
    expect(launches).toBe(2);
    return { ...env, held, viewer, retrying };
  }

  it('a server up while a Retry launches after the checkout went tells the pane worktree-removed at once, and not again', async () => {
    const { held, viewer, retrying, ctx, devServers, host } = await retryInFlight();
    let before = 0;
    let atOnce: string[] = [];
    try {
      rmSync(ctx.worktreePath, { recursive: true, force: true });
      before = viewer.messages.length;
      devServers[0]!.set('up');
      await flush();
      atOnce = after(viewer, before);
      held.open();
      await retrying;
      await flush();
    } finally {
      held.open();
    }
    expect(atOnce).toEqual(['worktree-removed']);
    expect(after(viewer, before)).toEqual(['worktree-removed']);
    expect(host.ownsBrowser(ctx.runId)).toBe(false);
  });

  it('a refused entrance does not navigate when the checkout comes back before the launch ends', async () => {
    const { held, viewer, retrying, ctx, devServers, browsers } = await retryInFlight();
    try {
      rmSync(ctx.worktreePath, { recursive: true, force: true });
      devServers[0]!.set('up');
      await flush();
      mkdirSync(ctx.worktreePath);
      held.open();
      await retrying;
      await flush();
    } finally {
      held.open();
    }
    expect(browsers.flatMap(browser => browser.cdpFake.sent('Page.navigate'))).toEqual([]);
    expect(stages(viewer)).toContain('worktree-removed');
  });

  it('the same entrance tells only the pane that replaced the viewer, and nothing after a release beyond its own notice', async () => {
    for (const end of ['replaced', 'released'] as const) {
      const { held, viewer, retrying, ctx, devServers, host } = await retryInFlight();
      const newer = fakeViewer();
      let before = 0;
      let newerBefore = 0;
      let releasing: Promise<void> | undefined;
      try {
        if (end === 'replaced') {
          await host.open(ctx, newer, { port: 5173 });
          await flush();
        }
        rmSync(ctx.worktreePath, { recursive: true, force: true });
        if (end === 'released') releasing = host.release(ctx.runId);
        before = viewer.messages.length;
        newerBefore = newer.messages.length;
        devServers[0]!.set('up');
        held.open();
        await Promise.all([retrying, releasing]);
        await flush();
      } finally {
        held.open();
      }
      if (end === 'replaced') {
        expect(after(newer, newerBefore)).toEqual(['worktree-removed']);
        expect(viewer.messages.slice(before)).toEqual([]);
      } else {
        // The release's own teardown notice, and nothing from the server up or the launch.
        expect(stages(viewer).filter(stage => stage === 'worktree-removed')).toHaveLength(1);
      }
      expect(host.ownsBrowser(ctx.runId)).toBe(false);
    }
  });

  it('a server up after the checkout went, with no launch in flight, tells the pane at once', async () => {
    const { host, ctx, devServers } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 5173 });
    await host.run(ctx.runId, 5173);
    devServers[0]!.set('up');
    await flush();
    expect(host.ownsBrowser(ctx.runId)).toBe(true);
    rmSync(ctx.worktreePath, { recursive: true, force: true });
    const before = viewer.messages.length;
    devServers[0]!.set('up');
    await flush();
    expect(after(viewer, before)).toEqual(['worktree-removed']);
  });

  it('a Download after the checkout went is refused before any progress or download; a valid watcher goes on', async () => {
    const held = heldDownload();
    const { host, ctx, store, browsers } = make(undefined, held.missing, undefined, { download: held.download });
    const viewer = fakeViewer();
    const other = fakeViewer();
    const otherCtx = { ...ctx, runId: 'run-2' };
    await host.open(ctx, viewer, { url: 'http://localhost:3000/a' });
    await host.open(otherCtx, other, { url: 'http://localhost:3000/b' });
    const watching = host.handle(otherCtx, other, { t: 'download' });
    await flush();
    // run-1 is no longer admitted (its run left the store); run-2 is.
    store.deleteRun('run-1');
    const before = viewer.messages.length;
    let refused: Promise<void> | undefined;
    let heard: unknown[] = [];
    try {
      refused = host.handle(ctx, viewer, { t: 'download' });
      await flush();
      heard = viewer.messages.slice(before);
      held.progress(10, 10);
    } finally {
      held.finish();
      await Promise.all([watching, refused]);
    }
    expect(heard).toEqual([{ t: 'state', stage: 'worktree-removed' }]);
    expect(held.download).toHaveBeenCalledOnce();
    expect(other.messages).toContainEqual({ t: 'downloadProgress', received: 10, total: 10 });
    expect(browsers).toHaveLength(1);
    expect(browsers[0]!.profileDir).toContain('run-2');
  });

  it('a Download after the checkout went starts no download', async () => {
    const held = heldDownload();
    const { host, ctx } = make(undefined, held.missing, undefined, { download: held.download });
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { url: 'http://localhost:3000/a' });
    rmSync(ctx.worktreePath, { recursive: true, force: true });
    const before = viewer.messages.length;
    let refused: Promise<void> | undefined;
    let heard: unknown[] = [];
    try {
      refused = host.handle(ctx, viewer, { t: 'download' });
      await flush();
      heard = viewer.messages.slice(before);
    } finally {
      if (held.download.mock.calls.length > 0) held.finish();
      await refused;
    }
    expect(heard).toEqual([{ t: 'state', stage: 'worktree-removed' }]);
    expect(held.download).not.toHaveBeenCalled();
  });

  it("an agent's stored failure with a pane open asks for a URL and Retry, shown or not, within a WebSocket close reason", async () => {
    const held = gate();
    const { host, ctx } = make(undefined, () => new Error('spawn failed'), held.wait);
    const viewer = fakeViewer();
    const refusal = async () => {
      const result = await host.connectAgent(host.grantAgent(ctx.runId, () => ctx).token, fakeAgentClient());
      return 'refused' in result ? result.refused : '';
    };
    let first: Awaited<ReturnType<typeof host.connectAgent>>;
    try {
      const opening = host.open(ctx, viewer, { url: 'http://localhost:3000/a' });
      await flush();
      await host.open(ctx, viewer, { port: 5173 });
      const connecting = host.connectAgent(host.grantAgent(ctx.runId, () => ctx).token, fakeAgentClient());
      await flush();
      held.open();
      [first] = await Promise.all([connecting, opening]);
    } finally {
      held.open();
    }
    // The agent's own failed launch keeps its refusal; later connections get the guidance.
    expect(first).toEqual({ refused: 'The preview browser could not start' });
    const refusals: string[] = [];
    // Hidden: the pane is on a server needing approval.
    expect(stages(viewer).at(-1)).toBe('needs-approval');
    refusals.push(await refusal());
    // Shown: opening a URL shows the stored failure with Retry, and launches nothing.
    await host.open(ctx, viewer, { url: 'http://localhost:3000/a' });
    expect(stages(viewer).at(-1)).toBe('browser-exited');
    refusals.push(await refusal());
    // The same viewer leaves the failure for a server needing approval: hidden again.
    await host.open(ctx, viewer, { port: 5173 });
    expect(stages(viewer).at(-1)).toBe('needs-approval');
    refusals.push(await refusal());
    for (const text of refusals) {
      expect(text).toContain('open a URL in Preview, then choose Retry');
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(123);
    }
  });
});
