import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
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

    await host.settle('run-1', dataDir);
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
    await host.settle('run-unknown', ctx.dataDir);
    await host.settle('run-1', '/another/project/.ai/cezar');
    expect(devServers[0]!.stop).not.toHaveBeenCalled();
    expect(stages(viewer)).not.toContain('settled');
  });

  it('a second settle joins the first and stops nothing twice', async () => {
    const { host, ctx, devServers } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 5173 });
    await host.run('run-1', 5173);
    await Promise.all([host.settle('run-1', ctx.dataDir), host.settle('run-1', ctx.dataDir)]);
    expect(devServers[0]!.stop).toHaveBeenCalledTimes(1);
    expect(stages(viewer).filter(stage => stage === 'settled')).toHaveLength(1);
  });

  it('a removal during a settle joins it and the viewer reads the removal, once', async () => {
    const { host, ctx, devServers } = make();
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 5173 });
    await host.run('run-1', 5173);
    let finish!: () => void;
    devServers[0]!.stop.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const settling = host.settle('run-1', ctx.dataDir);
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
    devServers[0]!.stop.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
    const settling = host.settle('run-1', ctx.dataDir);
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
    await host.settle('run-1', ctx.dataDir);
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
});
