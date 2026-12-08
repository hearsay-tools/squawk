import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { AgentBrowser } from './agent-browser'
import { pollFor, pollJson } from './poll'

/** Initialize a minimal git repo with a `main` branch and one committed file. */
export function initFixtureGitRepo(dir: string, title: string): void {
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  const git = (...args: string[]) => execFileSync('git', ['-C', dir, ...args], { env })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dir, 'README.md'), `# ${title}\n`, 'utf8')
  git('add', 'README.md')
  git('commit', '-qm', 'init')
}

/**
 * Write an executable fake `ssh` binary that speaks the S3b probe/ensure/status/tunnel contracts
 * against a live local Server B, and drops the tunnel immediately when `downFile` exists.
 * `ensure` answers `paused` for every alias in `pausedAliases`, as a host stopped by `hsq host stop`.
 */
export function writeFakeSshBinary(binDir: string, configPath: string): void {
  mkdirSync(binDir, { recursive: true })
  const script = `#!${process.execPath}
const fs = require('node:fs'), net = require('node:net');
const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(configPath)}, 'utf8'));
const args = process.argv.slice(2);
const isDown = () => fs.existsSync(cfg.downFile);
const isPaused = Array.isArray(cfg.pausedAliases) && cfg.pausedAliases.some((a) => args.includes(a));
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
  } else if (cmd.includes('host-server') && cmd.includes('ensure') && isPaused) {
    console.log(JSON.stringify({ status: 'paused', starterInstallId: 'e2e-remote-starter', installId: cfg.remoteInstallId }));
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

export interface HostNetworkLog {
  apiPaths: string[]
  webSockets: string[]
  flush: () => Promise<void>
}

function sentByHostPage(documentUrl: unknown): boolean {
  return typeof documentUrl === 'string' && new URL(documentUrl).pathname.startsWith('/h/')
}

/**
 * Record every WebSocket, and every `/api/v1/*` request that a page under a host prefix sends
 * (`/h/<hostId>/...`) via Chrome CDP (`Network.enable`) while `work` runs. Covers fetch,
 * EventSource and document subresources. A request counts by the page that sent it, so the main
 * page's own requests before a cross-host navigation unloads it are not recorded.
 */
export async function withHostNetworkTrace(
  browser: AgentBrowser,
  work: (log: HostNetworkLog) => Promise<void>,
): Promise<void> {
  const currentUrl = browser.url()
  await browser.withCdp(async (request, subscribe) => {
    const { targetInfos } = await request('Target.getTargets')
    const page =
      targetInfos.find((t: { type: string; url: string }) => t.type === 'page' && t.url === currentUrl)
      ?? targetInfos.find((t: { type: string }) => t.type === 'page')
    if (!page) throw new Error('No page target for multi-host network trace')
    const { sessionId } = await request('Target.attachToTarget', { targetId: page.targetId, flatten: true })
    const log: HostNetworkLog = {
      apiPaths: [],
      webSockets: [],
      // Drain buffered CDP events sent while synchronous AgentBrowser commands ran.
      flush: async () => { await request('Runtime.evaluate', { expression: '0' }, sessionId) },
    }
    const unsubscribe = subscribe((event) => {
      if (event.sessionId !== sessionId) return
      if (event.method === 'Network.webSocketCreated' && typeof event.params?.url === 'string') {
        log.webSockets.push(event.params.url)
      } else if (event.method === 'Network.requestWillBeSent' && typeof event.params?.request?.url === 'string') {
        const pathname = new URL(event.params.request.url).pathname
        if (pathname.startsWith('/api/v1/') && sentByHostPage(event.params.documentURL)) log.apiPaths.push(pathname)
      }
    })
    try {
      await request('Network.enable', {}, sessionId)
      await work(log)
    } finally {
      unsubscribe()
      await request('Target.detachFromTarget', { sessionId })
    }
  })
}
