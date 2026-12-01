import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { AgentBrowser } from './agent-browser'
import { pollFor, pollJson } from './poll'

/** Initialize a minimal git repo with a `main` branch and one committed file. */
export function initFixtureGitRepo(dir: string, title: string): void {
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dir, 'README.md'), `# ${title}\n`, 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')
}

/**
 * Write an executable fake `ssh` binary that speaks the S3b probe/ensure/status/tunnel contracts
 * against a live local Server B, and drops the tunnel immediately when `downFile` exists.
 */
export function writeFakeSshBinary(binDir: string, configPath: string): void {
  mkdirSync(binDir, { recursive: true })
  const script = `#!${process.execPath}
const fs = require('node:fs'), net = require('node:net');
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'));
const args = process.argv.slice(2);
const isDown = () => fs.existsSync(cfg.downFile);
const fail = (msg) => { process.stderr.write(msg + '\\n'); process.exit(255); };
if (isDown()) fail('ssh: connect to host remote-b port 22: Connection refused');

if (args.includes('-N') && args.includes('-L')) {
  const m = /^127\\.0\\.0\\.1:(\\d+):127\\.0\\.0\\.1:(\\d+)$/.exec(args[args.indexOf('-L') + 1] || '');
  if (!m) fail('invalid -L spec');
  const sockets = new Set();
  const server = net.createServer((c) => {
    if (isDown()) { c.destroy(); return; }
    const u = net.connect(Number(m[2]), '127.0.0.1');
    sockets.add(c); sockets.add(u);
    const drop = () => { sockets.delete(c); sockets.delete(u); c.destroy(); u.destroy(); };
    c.on('error', drop); u.on('error', drop); c.on('close', drop); u.on('close', drop);
    c.pipe(u); u.pipe(c);
  });
  const shutdown = (code) => { clearInterval(watch); for (const s of sockets) s.destroy(); server.close(); process.exit(code); };
  const watch = setInterval(() => { if (isDown()) { process.stderr.write('Broken pipe\\n'); shutdown(255); } }, 100);
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  server.on('error', (e) => fail(String(e)));
  server.listen(Number(m[1]), '127.0.0.1');
} else {
  const cmd = args[args.length - 1] || '';
  if (cmd.includes('runtimeInstalled')) {
    console.log(JSON.stringify({
      ok: true, nodePath: process.execPath, nodeVersion: process.versions.node, platform: process.platform,
      dataDir: cfg.remoteHome, configDir: cfg.remoteHome, runtimeDir: cfg.remoteHome,
      runtimeEntry: '/fake/hsq.js', runtimeInstalled: true, installId: cfg.remoteInstallId,
    }));
  } else if (cmd.includes('host-server') && cmd.includes('ensure')) {
    console.log(JSON.stringify({
      status: 'ready', ownership: 'unmanaged', port: cfg.remotePort, pid: cfg.remotePid,
      version: cfg.remoteVersion, managedByStarter: false, installId: cfg.remoteInstallId,
    }));
  } else if (cmd.includes('host-server') && cmd.includes('status')) {
    console.log(JSON.stringify({
      ok: true, version: cfg.remoteVersion, installId: cfg.remoteInstallId, dbPath: '/fake/host-server.db',
      paused: false, claim: null, state: 'ready',
      leases: [{ pid: cfg.remotePid, port: cfg.remotePort, instance: 'default', installId: cfg.remoteInstallId }],
    }));
  } else {
    fail('unexpected ssh command: ' + cmd);
  }
}
`
  const sshPath = join(binDir, 'ssh')
  writeFileSync(sshPath, script, { mode: 0o755 })
  chmodSync(sshPath, 0o755)
}

/** Poll `GET /api/v1/hosts` on the main server until `hostId` reaches `expectedState`. */
export async function waitForHostState(mainOrigin: string, hostId: string, expectedState: string): Promise<void> {
  let lastState: string | undefined
  await pollFor(
    async (signal) => {
      const data = await pollJson<{ hosts: Array<{ id: string; state: string }> }>(`${mainOrigin}/api/v1/hosts`, signal)
      lastState = data.hosts.find((host) => host.id === hostId)?.state
      return lastState === expectedState ? true : undefined
    },
    () => `host "${hostId}" never reached "${expectedState}" (last: ${String(lastState)})`,
    { timeoutMs: 25_000 },
  )
}

/** Record every WebSocket URL opened and any fetch hitting main-server task routes while under `/h/`. */
export async function withHostIsolationSpies(browser: AgentBrowser, work: () => Promise<void>): Promise<void> {
  const currentUrl = browser.url()
  await browser.withCdp(async (request) => {
    const { targetInfos } = await request('Target.getTargets')
    const page =
      targetInfos.find((t: { type: string; url: string }) => t.type === 'page' && t.url === currentUrl)
      ?? targetInfos.find((t: { type: string }) => t.type === 'page')
    if (!page) throw new Error('No page target for multi-host spies')
    const { sessionId } = await request('Target.attachToTarget', { targetId: page.targetId, flatten: true })
    try {
      await request('Page.enable', {}, sessionId)
      const { identifier } = await request('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          window.__openedWebSockets = []; window.__mainTaskRequests = [];
          const NativeWS = globalThis.WebSocket;
          globalThis.WebSocket = class extends NativeWS {
            constructor(url, protocols) { window.__openedWebSockets.push(String(url)); super(url, protocols); }
          };
          const nativeFetch = globalThis.fetch.bind(globalThis);
          globalThis.fetch = (input, init) => {
            const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            const p = new URL(raw, location.origin).pathname;
            if (location.pathname.startsWith('/h/') && (p.startsWith('/api/v1/runs') || p.startsWith('/api/v1/p/'))) window.__mainTaskRequests.push(p);
            return nativeFetch(input, init);
          };
        })()`,
      }, sessionId)
      try { await work() } finally { await request('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sessionId) }
    } finally {
      await request('Target.detachFromTarget', { sessionId })
    }
  })
}
