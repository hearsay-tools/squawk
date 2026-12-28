import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { AgentBrowser, bootProjectId, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { installForge } from './github-local-store.testkit'
import { initFixtureGitRepo, waitForHostState, writeFakeSshBinary } from './multi-host.testkit'
import { seedRuns } from './seed-runs'
// fixture-server starts: 1

function start(repo: string, env: NodeJS.ProcessEnv) {
  return spawnFixtureServer([squawkCli, 'serve', '--repo', repo, '--port', '0', '--no-open'], { env })
}

async function gateway(root: string, remote: ChildProcess, origin: string, home: string) {
  const main = join(root, 'main')
  mkdirSync(main)
  initFixtureGitRepo(main, 'Gateway')
  const identity = await getJson<{ installId: string; version: string }>(`${origin}/api/v1/workspace/identity`)
  const config = join(root, 'ssh.json')
  const port = Number(new URL(origin).port)
  writeFileSync(config, JSON.stringify({ remotePort: port, remotePid: remote.pid, remoteHome: home,
    remoteInstallId: identity.installId, remoteVersion: identity.version, downFile: join(root, 'down') }))
  const bin = join(root, 'ssh')
  writeFakeSshBinary(bin, config)
  const env = fixtureServeEnv(main)
  env.PATH = `${bin}:${env.PATH}`
  const server = start(main, env)
  try {
    const base = await waitForFixtureServer(server)
    const response = await fetch(`${base}/api/v1/hosts`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'lab', label: 'Lab', sshAlias: 'lab', port }) })
    expect(response.status).toBe(201)
    await waitForHostState(base, 'lab', 'connected')
    return { server, base }
  } catch (error) {
    await stopFixtureServer(server)
    throw error
  }
}

function ageStoredPage(home: string) {
  const db = new DatabaseSync(join(home, 'cache', 'forge-cache.db'), { open: true })
  try {
    // Move only the stored observation time past cooldown, never the payload.
    expect(db.prepare('UPDATE forge_cache_entries SET synced_at = synced_at - 30000').run().changes).toBeGreaterThan(0)
  } finally { db.close() }
}

const rows = `document.querySelector('[data-slot="gh-rows"]')?.textContent`
const chip = `[data-route="finished"] [data-task-row="true"][data-run-id="release"] [data-slot="pr-chip"][data-status="draft"][data-conflicting="true"]`
const filters = ['review', 'failing'].map(id =>
  `document.querySelector('[data-gh-filter="${id}"] [data-slot="gh-filter-count"]')?.textContent.trim() === '1'`).join(' && ')

async function restore(browser: AgentBrowser, page: string, api: string, setMode: ReturnType<typeof installForge>) {
  await browser.withOwnPage(async ({ sessionId }, request, subscribe) => {
    await request('Network.enable', {}, sessionId)
    await request('Network.setBlockedURLs', { urls: ['ws://*', 'wss://*'] }, sessionId)
    await request('Page.addScriptToEvaluateOnNewDocument', { source: 'delete window.SharedWorker' }, sessionId)
    const reads: string[] = []
    const stop = subscribe(event => {
      if (event.sessionId === sessionId && event.method === 'Network.responseReceived') reads.push(event.params?.response?.url ?? '')
    })
    try {
      browser.goto(`${page}/finished?archived=1`)
      browser.waitForFunction(`document.querySelector('${chip}') !== null`)
      browser.goto(`${page}/github/prs`)
      browser.waitForFunction(`${rows}?.includes('Saved release notes') && document.body.innerText.includes('Updating') && ${filters}`)
      expect(await getJson(`${api}?limit=50`)).toMatchObject({ sync: { status: 'refreshing' } })
      setMode('updated')
      browser.waitForFunction(`${rows}?.includes('Updated release notes') && !document.body.innerText.includes('Updating')`)
      await request('Runtime.evaluate', { expression: '0' }, sessionId)
      expect(reads.filter(url => url === `${api}?limit=50`).length, reads.join('\n')).toBeGreaterThanOrEqual(2)
      expect(await getJson(`${api}?limit=50`)).toMatchObject({ sync: { status: 'fresh' } })
      setMode('offline')
      browser.click('[data-slot="gh-refresh"]')
      browser.waitForFunction(`${rows}?.includes('Updated release notes') && document.body.innerText.includes('Out of date')`)
      setMode('recovered')
      browser.click('[role="status"] button')
      browser.waitForFunction(`${rows}?.includes('Recovered release notes') && !document.body.innerText.includes('Out of date')`)
    } finally { stop() }
  })
}

it.each(['local', 'gateway'])('restores saved GitHub rows, chips and filters then recovers via %s HTTP', async lane => {
  const root = mkdtempSync(join(tmpdir(), 'hsq-github-store-'))
  let server: ChildProcess | undefined
  let main: ChildProcess | undefined
  let browser: AgentBrowser | undefined
  try {
    const baseEnv = fixtureServeEnv(root, { HSQ_REMOTE: lane === 'gateway' ? '1' : '0', HSQ_AUTONAME: '0' })
    const repo = join(baseEnv.HOME!, 'projects', 'demo')
    mkdirSync(repo, { recursive: true })
    initFixtureGitRepo(repo, 'Demo')
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', 'https://github.com/acme/demo.git'])
    seedRuns(repo, [{ id: 'release', title: 'Release notes', pinned: true, archived: true, pullRequestUrl: 'https://github.com/acme/demo/pull/70' }])
    const bin = join(root, 'bin')
    const setMode = installForge(bin)
    setMode('saved')
    const env = { ...baseEnv, HSQ_DRY_RUN: '0', HSQ_HOME: baseEnv.HSQ_HOME, GH_TOKEN: 'fixture-only', PATH: `${bin}:${baseEnv.PATH}` }
    server = start(repo, env)
    const first = await waitForFixtureServer(server)
    const project = await bootProjectId(first)
    browser = AgentBrowser.open(`store-warm-${lane}-${process.pid}`)
    browser.setViewport(1440, 900)
    browser.goto(`${first}/p/${project}/github/prs`)
    browser.waitForFunction(`${rows}?.includes('Saved release notes') && ${filters}`)
    expect(await getJson(`${first}/api/v1/p/${project}/github/ref-status?prs=70`)).toMatchObject({ conflicts: [70] })
    browser.close()
    browser = undefined
    await stopFixtureServer(server)
    ageStoredPage(env.HSQ_HOME!)
    setMode('held')
    server = start(repo, env)
    const origin = await waitForFixtureServer(server)
    const host = lane === 'gateway' ? await gateway(root, server, origin, env.HSQ_HOME!) : undefined
    main = host?.server
    const base = host?.base ?? origin
    const page = `${base}${host ? '/h/lab' : ''}/p/${project}`
    const api = `${base}/api/v1/${host ? 'hosts/lab/api/v1/' : ''}p/${project}/github`
    browser = AgentBrowser.open(`store-restored-${lane}-${process.pid}`)
    browser.setViewport(1440, 900)
    browser.goto('about:blank')
    await restore(browser, page, api, setMode)
  } finally {
    browser?.close()
    await stopFixtureServer(main)
    await stopFixtureServer(server)
    rmSync(root, { recursive: true, force: true })
  }
}, 120_000)
