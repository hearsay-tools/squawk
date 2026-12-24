import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { shellQuote } from '../../core/shell-env.ts';
import { groupRunning, stopGroup, type GroupLeader } from '../../detached-process.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { stopServe } from '../../serve-boot.ts';
import { ignoreTermSource } from '../../stubborn-child.testkit.ts';
import { allowLaunches } from '../../test-launch-guard.testkit.ts';
import { PreviewHost, type RunContext } from './host.ts';
import { server } from './host.testkit.ts';
import { fakeViewer, fixtureProcessGuard } from './preview.testkit.ts';

// This file launches a fixture Chromium and the fake-dev-server fixture on purpose (hearsay-tools/squawk#2369).
allowLaunches('browser', 'dev-server');

const guard = fixtureProcessGuard();
const FIXTURE = fileURLToPath(new URL('./__fixtures__/fake-dev-server.mjs', import.meta.url));

/** Answers every DevTools command, and outlives both SIGTERM and its closed pipe. */
const ANSWERING = `const net = require('node:net');
const into = new net.Socket({ fd: 3, readable: true, writable: false }), out = new net.Socket({ fd: 4, readable: false, writable: true });
into.on('error', () => {}); out.on('error', () => {});
const results = { 'Target.getTargets': { targetInfos: [{ type: 'page', targetId: 'PAGE' }] }, 'Target.attachToTarget': { sessionId: 'S1' } };
let buffered = '';
into.on('data', chunk => {
  buffered += chunk;
  for (let at = buffered.indexOf('\\0'); at >= 0; at = buffered.indexOf('\\0')) {
    const { id, method } = JSON.parse(buffered.slice(0, at));
    buffered = buffered.slice(at + 1);
    out.write(JSON.stringify({ id, result: results[method] ?? {} }) + '\\0');
  }
});`;

describe.skipIf(process.platform === 'win32')('Squawk stops while Preview processes ignore SIGTERM', () => {
  let root: string;
  let host: PreviewHost;
  let ctx: RunContext;
  let started: GroupLeader[];

  /** The process group a pid record in the run's preview directory names. */
  const recorded = (file: string): GroupLeader => {
    const { pid, startToken } = JSON.parse(readFileSync(join(root, 'preview', 'run-1', file), 'utf8')) as { pid: number; startToken: string };
    const leader = { pid, start: startToken };
    started.push(leader);
    return leader;
  };

  const setup = (chromium: string) => {
    const bin = join(root, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'google-chrome'), `#!${process.execPath}\n${ignoreTermSource()}\nsetInterval(() => {}, 1000);\n${chromium}\n`);
    chmodSync(join(bin, 'google-chrome'), 0o755);
    const command = [process.execPath, FIXTURE, '--port', '0', '--ready-file', join(root, 'ready'), '--fork', '--ignore-term', ...guard.args].map(shellQuote).join(' ');
    const run = { id: 'run-1', worktreePath: root, previewServers: [server(0, { command })] };
    ctx = { runId: run.id, title: 'shutdown', worktreePath: root, dataDir: root, store: { getRun: () => run, eventLog: { appendEvent: () => undefined } } as unknown as RunContext['store'] };
    host = new PreviewHost({ home: testHome(), env: { PATH: bin } });
  };

  /** A browser with an attached page, and a dev server whose port holder ignores SIGTERM. */
  const runBoth = async () => {
    setup(ANSWERING);
    const viewer = fakeViewer();
    await host.open(ctx, viewer, { port: 0 });
    await host.run('run-1', 0);
    const devServer = recorded('0.pid.json');
    // bound: a Node child's start; the holder writes the file once it listens, after it ignores SIGTERM
    await vi.waitFor(() => { if (!existsSync(join(root, 'ready'))) throw new Error('the dev server is not up'); }, { timeout: 30_000, interval: 25 });
    await host.open(ctx, viewer, { url: 'http://localhost:1/' });
    return { devServer, browser: recorded('chromium.pid.json') };
  };

  /** What `serve` does on a signal, with the product's own bound; the process exits when it resolves. */
  const stop = () => stopServe({ shutdownForRestart: () => host.close() }, 'SIGTERM', { forward: () => undefined });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cez-host-shutdown-'));
    started = [];
  });

  afterEach(async () => {
    await Promise.all(started.map(leader => stopGroup(leader, { graceMs: 0, killWaitMs: 5_000 })));
    await host.close();
    rmSync(root, { recursive: true, force: true });
    await guard.assertNoneLeft();
  });

  it('both are gone when the stop returns', async () => {
    const { devServer, browser } = await runBoth();
    await stop();
    expect({ devServer: groupRunning(devServer), browser: groupRunning(browser) }).toEqual({ devServer: false, browser: false });
  });

  it('both are gone when the stop returns, also when a settlement was already stopping them', async () => {
    const { devServer, browser } = await runBoth();
    const settling = host.settle('run-1', root, 1);
    await stop();
    expect({ devServer: groupRunning(devServer), browser: groupRunning(browser) }).toEqual({ devServer: false, browser: false });
    await settling;
  });

  it('a browser that never got ready is gone when the stop returns', async () => {
    setup('');
    const opening = host.open(ctx, fakeViewer(), { url: 'http://localhost:1/' });
    const browser = recorded('chromium.pid.json');
    await stop();
    expect(groupRunning(browser)).toBe(false);
    await opening;
  });
});
