import { testHome } from '../../home/test-home.testkit.ts';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { DevServer, probePort } from './dev-server.ts';
import { ChromiumMissingError, PreviewHost, type RunContext } from './host.ts';
import { fakeViewer, fixtureProcessGuard } from './preview.testkit.ts';
import { allowLaunches } from '../../test-launch-guard.testkit.ts';
import { shellQuote } from '../../core/shell-env.ts';

// This file tears down a real dev server, the fake-dev-server fixture, on purpose (hearsay-tools/squawk#2369).
allowLaunches('dev-server');

// Tags the fixture launch below, so a process left after the test fails it (hearsay-tools/cezarion#1880).
const guard = fixtureProcessGuard();

afterEach(() => guard.assertNoneLeft());

it.each(['release', 'replacement'] as const)('reopening during real process teardown keeps %s waiting for the owned group', async action => {
  const root = mkdtempSync(join(tmpdir(), 'cez-host-teardown-'));
  // The fixture binds port 0 itself and reports the port it got; a port released for it could be taken first.
  const readyFile = join(root, 'fixture.port');
  const fixture = fileURLToPath(new URL('./__fixtures__/fake-dev-server.mjs', import.meta.url));
  const command = [process.execPath, fixture, '--port', '0', '--ready-file', readyFile, '--fork', '--ignore-term', ...guard.args].map(shellQuote).join(' ');
  // The host keys the registration by port 0 throughout; only the supervisor's probe target learns the bound port.
  const port = 0;
  const bound = () => Number(readFileSync(readyFile, 'utf8'));
  const registration = { port, command, label: 'fixture', registeredAt: new Date().toISOString(), answeredAtRegistration: false };
  const run = { id: 'run-1', worktreePath: root, previewServers: [registration] };
  const ctx: RunContext = { runId: run.id, title: 'teardown', worktreePath: root, dataDir: root, store: { getRun: () => run, eventLog: { appendEvent: () => undefined } } as unknown as RunContext['store'] };
  let dev!: DevServer;
  // The real teardown runs; the stop the host awaits settles only once the test opens the gate.
  let tornDown: Promise<boolean> | undefined;
  let tornDownSettled = false;
  let openGate!: () => void;
  const gate = new Promise<void>(resolve => { openGate = resolve; });
  const host = new PreviewHost({ home: testHome(),
    createServer: opts => {
      const target = { ...opts.server };
      dev = new DevServer({ ...opts, server: target, probeMs: 20 });
      // The supervisor probes and keys its files by the bound port once the fixture reports it.
      dev.on('attempt', () => {
        if (target.port !== 0 || !existsSync(readyFile) || !bound()) return;
        for (const suffix of ['log', 'pid.json']) renameSync(join(opts.dir, `0.${suffix}`), join(opts.dir, `${bound()}.${suffix}`));
        target.port = bound();
      });
      const stop = dev.stop.bind(dev);
      dev.stop = reason => {
        tornDown ??= stop(reason).finally(() => { tornDownSettled = true; });
        return tornDown.then(stopped => gate.then(() => stopped));
      };
      return dev;
    },
    launchBrowser: async () => { throw new ChromiumMissingError(); },
  });
  let stopping: Promise<unknown> | undefined;
  let cleanup: Promise<void> | undefined;
  try {
    await host.open(ctx, fakeViewer(), { port });
    await host.run(run.id, port);
    // The supervisor's own transition; the test timeout ends a hang.
    await new Promise<void>(resolve => { if (dev.state === 'up') resolve(); else dev.on('state', state => { if (state === 'up') resolve(); }); });
    stopping = host.stopPreview(run.id, { port, restart: true });
    await host.open(ctx, fakeViewer(), { port });
    if (action === 'replacement') run.previewServers = [{ ...registration, command: 'changed' }];
    let settled = false;
    cleanup = (action === 'release' ? host.release(run.id) : host.replaced(run.id, port)).then(() => { settled = true; });
    // bound: the product's 5 s KILL grace. The holder ignores TERM, so the real teardown still waits
    // it out before KILL: the reopen and the cleanup above came during it.
    expect(tornDownSettled).toBe(false);
    // A cleanup that did not wait for the stop has only promise work left, so it would have settled
    // before the timer-driven teardown resolves.
    expect(await tornDown).toBe(true);
    expect(await probePort(bound())).toBe(false);
    expect(settled).toBe(false);
    openGate();
    await cleanup;
    expect(await stopping).toMatchObject({ ok: false });
  } finally {
    openGate();
    await stopping;
    await cleanup;
    await host.release(run.id);
    rmSync(root, { recursive: true, force: true });
  }
});
