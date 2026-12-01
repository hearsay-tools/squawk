import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { AgentBrowser } from './agent-browser'
import { pollFor, pollJson } from './poll'

export interface FakeSshConfig {
  remotePort: number
  remotePid: number
  remoteInstallId: string
  remoteVersion: string
  remoteHome: string
  downFile: string
}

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
 * Write an executable fake `ssh` binary that speaks the real S3b probe/ensure/status/tunnel
 * contracts against a live local Server B, and drops the tunnel immediately when `downFile`
 * exists on disk.
 */
export function writeFakeSshBinary(binDir: string, configPath: string): void {
  mkdirSync(binDir, { recursive: true })
  const script = `#!${process.execPath}
const fs = require('node:fs');
const net = require('node:net');

const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'));
const args = process.argv.slice(2);
const isDown = () => fs.existsSync(cfg.downFile);

if (args.includes('-N') && args.includes('-L')) {
  if (isDown()) {
    process.stderr.write('ssh: connect to host remote-b port 22: Connection refused\\n');
    process.exit(255);
  }
  const spec = args[args.indexOf('-L') + 1] || '';
  const match = /^127\\.0\\.0\\.1:(\\d+):127\\.0\\.0\\.1:(\\d+)$/.exec(spec);
  if (!match) {
    process.stderr.write('invalid -L spec: ' + spec + '\\n');
    process.exit(255);
  }
  const localPort = Number(match[1]);
  const remotePort = Number(match[2]);
  const sockets = new Set();
  const server = net.createServer((client) => {
    if (isDown()) { client.destroy(); return; }
    const upstream = net.connect(remotePort, '127.0.0.1');
    sockets.add(client);
    sockets.add(upstream);
    const drop = () => {
      sockets.delete(client);
      sockets.delete(upstream);
      client.destroy();
      upstream.destroy();
    };
    client.on('error', drop);
    upstream.on('error', drop);
    client.on('close', drop);
    upstream.on('close', drop);
    client.pipe(upstream);
    upstream.pipe(client);
  });
  const shutdown = (code) => {
    clearInterval(watch);
    for (const sock of sockets) sock.destroy();
    server.close();
    process.exit(code);
  };
  const watch = setInterval(() => {
    if (isDown()) {
      process.stderr.write('packet_write_wait: Broken pipe\\n');
      shutdown(255);
    }
  }, 100);
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  server.on('error', (err) => {
    process.stderr.write(String(err) + '\\n');
    process.exit(255);
  });
  server.listen(localPort, '127.0.0.1');
} else {
  if (isDown()) {
    process.stderr.write('ssh: connect to host remote-b port 22: Connection refused\\n');
    process.exit(255);
  }
  const command = args[args.length - 1] || '';
  if (command.includes('runtimeInstalled')) {
    console.log(JSON.stringify({
      ok: true,
      nodePath: process.execPath,
      nodeVersion: process.versions.node,
      platform: process.platform,
      dataDir: cfg.remoteHome,
      configDir: cfg.remoteHome,
      runtimeDir: cfg.remoteHome,
      runtimeEntry: '/fake/hsq.js',
      runtimeInstalled: true,
      installId: cfg.remoteInstallId,
    }));
    process.exit(0);
  }
  if (command.includes('host-server') && command.includes('ensure')) {
    console.log(JSON.stringify({
      status: 'ready',
      ownership: 'unmanaged',
      port: cfg.remotePort,
      pid: cfg.remotePid,
      version: cfg.remoteVersion,
      managedByStarter: false,
      installId: cfg.remoteInstallId,
    }));
    process.exit(0);
  }
  if (command.includes('host-server') && command.includes('status')) {
    console.log(JSON.stringify({
      ok: true,
      version: cfg.remoteVersion,
      installId: cfg.remoteInstallId,
      dbPath: '/fake/host-server.db',
      paused: false,
      claim: null,
      leases: [{ pid: cfg.remotePid, port: cfg.remotePort, instance: 'default', installId: cfg.remoteInstallId }],
      state: 'ready',
    }));
    process.exit(0);
  }
  process.stderr.write('unexpected ssh command: ' + command + '\\n');
  process.exit(1);
}
`
  const sshPath = join(binDir, 'ssh')
  writeFileSync(sshPath, script, { mode: 0o755 })
  chmodSync(sshPath, 0o755)
}

/** Poll `GET /api/v1/hosts` on the main server until `hostId` reaches `expectedState`. */
export async function waitForHostState(
  mainOrigin: string,
  hostId: string,
  expectedState: string,
): Promise<void> {
  let lastState: string | undefined
  await pollFor(
    async (signal) => {
      const data = await pollJson<{ hosts: Array<{ id: string; state: string }> }>(
        `${mainOrigin}/api/v1/hosts`,
        signal,
      )
      lastState = data.hosts.find((host) => host.id === hostId)?.state
      return lastState === expectedState ? true : undefined
    },
    () => `host "${hostId}" never reached "${expectedState}" (last: ${String(lastState)})`,
    { timeoutMs: 25_000 },
  )
}

/**
 * Run `work` while a new-document CDP spy records every WebSocket URL opened and every fetch made
 * against main-server task routes (`/api/v1/runs` or `/api/v1/p/`) while under `/h/`.
 */
export async function withHostIsolationSpies(
  browser: AgentBrowser,
  work: () => Promise<void>,
): Promise<void> {
  const currentUrl = browser.url()
  await browser.withCdp(async (request) => {
    const { targetInfos } = await request('Target.getTargets')
    const page =
      targetInfos.find((target: { type: string; url: string }) => target.type === 'page' && target.url === currentUrl)
      ?? targetInfos.find((target: { type: string }) => target.type === 'page')
    if (!page) throw new Error('No page target for multi-host spies')
    const { sessionId } = await request('Target.attachToTarget', { targetId: page.targetId, flatten: true })
    try {
      await request('Page.enable', {}, sessionId)
      const { identifier } = await request(
        'Page.addScriptToEvaluateOnNewDocument',
        {
          source: `(() => {
            window.__openedWebSockets = [];
            window.__mainTaskRequests = [];
            const NativeWS = globalThis.WebSocket;
            globalThis.WebSocket = class extends NativeWS {
              constructor(url, protocols) {
                window.__openedWebSockets.push(String(url));
                super(url, protocols);
              }
            };
            const nativeFetch = globalThis.fetch.bind(globalThis);
            globalThis.fetch = (input, init) => {
              const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
              const pathname = new URL(rawUrl, location.origin).pathname;
              if (location.pathname.startsWith('/h/') && (pathname.startsWith('/api/v1/runs') || pathname.startsWith('/api/v1/p/'))) {
                window.__mainTaskRequests.push(pathname);
              }
              return nativeFetch(input, init);
            };
          })()`,
        },
        sessionId,
      )
      try {
        await work()
      } finally {
        await request('Page.removeScriptToEvaluateOnNewDocument', { identifier }, sessionId)
      }
    } finally {
      await request('Target.detachFromTarget', { sessionId })
    }
  })
}
