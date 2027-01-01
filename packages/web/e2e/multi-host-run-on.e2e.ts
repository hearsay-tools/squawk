import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, getJson, squawkCli } from './agent-browser'
import { BAR_NEW_TASK, waitForBar } from './desktop-bar.testkit'
import { PANEL_PROMPT, waitForPanelPrompt } from './new-task-panel.testkit'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { initFixtureGitRepo, waitForHostState, writeFakeSshBinary } from './multi-host.testkit'
import { pathShown, urlShown } from './route-shown'
// fixture-server starts: 2

let root: string
let mainServer: ChildProcess
let remoteServer: ChildProcess
let mainOrigin: string
let remoteOrigin: string
let mainRepo: string
let mainProjectId: string
let remoteProjectId: string
let reportsId: string
let browser: AgentBrowser

function addOriginRemote(dir: string, url: string): void {
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('GIT_'))),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  }
  execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', url], { env })
}

async function registerProject(dir: string, origin = remoteOrigin) {
  const registerRemote = await fetch(`${origin}/api/v1/projects`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ root: dir }),
  })
  const registerRemoteText = await registerRemote.text()
  expect(registerRemote.status, registerRemoteText).toBe(200)
  return (JSON.parse(registerRemoteText) as { project: { id: string } }).project.id
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'cez-multi-host-run-on-e2e-'))
  const mainEnv = fixtureServeEnv(root, { HSQ_AUTONAME: '0' })
  mainRepo = join(mainEnv.HOME!, 'projects', 'main-repo')
  const remoteData = join(root, 'remote-data')
  const fakeBinDir = join(root, 'fake-bin')
  const fakeSshConfigPath = join(root, 'fake-ssh.json')
  const downFile = join(root, 'tunnel-down')
  mkdirSync(mainRepo, { recursive: true })
  mkdirSync(remoteData, { recursive: true })
  initFixtureGitRepo(mainRepo, 'Main Shared Repo')
  addOriginRemote(mainRepo, 'https://user:secret@GitLab.Example.com/Acme/Shared-App.git')

  const remoteEnv = fixtureServeEnv(remoteData, { HSQ_REMOTE: '1', HSQ_AUTONAME: '0' })
  const remoteRepo = join(remoteEnv.HOME!, 'projects', 'remote-checkout')
  mkdirSync(remoteRepo, { recursive: true })
  initFixtureGitRepo(remoteRepo, 'Remote Shared Repo')
  addOriginRemote(remoteRepo, 'ssh://git@gitlab.example.com:2222/acme/shared-app.git')

  remoteServer = spawnFixtureServer([squawkCli, 'serve', '--no-project', '--port', '0', '--no-open'], {
    env: remoteEnv,
    stdio: 'ignore',
  })
  remoteOrigin = await waitForFixtureServer(remoteServer)
  const remotePort = Number(new URL(remoteOrigin).port)

  remoteProjectId = await registerProject(remoteRepo)
  const reports = join(remoteEnv.HOME!, 'projects', 'reports')
  mkdirSync(reports)
  initFixtureGitRepo(reports, 'Reports')
  addOriginRemote(reports, 'https://gitlab.example.com/acme/reports.git')
  reportsId = await registerProject(reports)

  const remoteIdentity = await getJson<{ installId: string; version: string }>(`${remoteOrigin}/api/v1/workspace/identity`)
  writeFileSync(fakeSshConfigPath, JSON.stringify({
    remotePort,
    remotePid: remoteServer.pid ?? process.pid,
    remoteInstallId: remoteIdentity.installId,
    remoteVersion: remoteIdentity.version,
    remoteHome: join(remoteData, '.cez-home'),
    downFile,
    pausedAliases: ['paused-box-ssh'],
  }))
  writeFakeSshBinary(fakeBinDir, fakeSshConfigPath)

  mainEnv.PATH = `${fakeBinDir}:${mainEnv.PATH ?? ''}`
  mainServer = spawnFixtureServer([squawkCli, 'serve', '--repo', mainRepo, '--port', '0', '--no-open'], {
    env: mainEnv,
    stdio: 'ignore',
  })
  mainOrigin = await waitForFixtureServer(mainServer)
  mainProjectId = await bootProjectId(mainOrigin)

  const addConnected = await fetch(`${mainOrigin}/api/v1/hosts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'remote-b', label: 'Remote Lab', sshAlias: 'remote-b-ssh', port: remotePort }),
  })
  expect(addConnected.status).toBe(201)

  // The unavailable host is paused, not unreachable: the supervisor keeps `paused` while it checks,
  // but shows an unreachable host as `connecting` on every backoff retry.
  const addPaused = await fetch(`${mainOrigin}/api/v1/hosts`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'paused-box', label: 'Paused Box', sshAlias: 'paused-box-ssh' }),
  })
  expect(addPaused.status).toBe(201)

  await waitForHostState(mainOrigin, 'remote-b', 'connected')
  await waitForHostState(mainOrigin, 'paused-box', 'paused')

  browser = AgentBrowser.open(`e2e-multi-host-run-on-${process.pid}`)
  browser.setViewport(1440, 900)
}, 120_000)

// The tests share one browser profile, and the composer keeps drafts in browser storage per
// host and project. Clear them on a page without the composer, so no mounted composer writes
// its draft back, and every test starts with empty root and host drafts in any order.
beforeEach(() => {
  browser.goto(`${mainOrigin}/api/v1/workspace/identity`)
  browser.evaluate(`(() => {
    const isDraftKey = (key) => /^(cez-host:[^:]+:)?cez-new-task-(draft|handoff)(:|$)/.test(key);
    for (const store of [localStorage, sessionStorage]) {
      for (const key of Object.keys(store)) if (isDraftKey(key)) store.removeItem(key);
    }
  })()`)
})

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(mainServer)
  await stopFixtureServer(remoteServer)
  if (root) rmSync(root, { recursive: true, force: true })
})

const remoteStart = '[aria-label="Start on Remote Lab"]'

function startOnRemote(stay: string, project: string) {
  browser.waitForFunction(`document.querySelector('${remoteStart}')?.disabled === false`)
  browser.click(remoteStart)
  const notice = '[data-slot="toast-action"]'
  browser.waitForFunction(`document.querySelector('${notice}')?.textContent === 'Open task'`)
  urlShown(browser, stay)
  browser.click(notice)
  return pathShown(browser, path => path.startsWith(`/h/remote-b/p/${project}/tasks/`)).split('/').pop()
}

describe('Run on in the root composer across two servers (hearsay-tools/squawk#4542)', () => {
  it('keeps the editor and file here, sends the task only to the matching host, and links there', async () => {
    const draftText = 'mock:cezar-ask mock:resume-cezar-done — run on remote host'

    browser.goto(`${mainOrigin}/p/${mainProjectId}/new`)
    browser.waitForFunction(`document.querySelector('[data-slot="run-on-pill"]') !== null`)
    browser.waitForFunction(`(() => { const b = document.querySelector('[aria-label="Choose a skill or workflow"]'); return b !== null && !b.hasAttribute('disabled') && !b.textContent?.includes('…'); })()`)

    browser.click('[data-slot="composer"] textarea')
    browser.fill('[data-slot="composer"] textarea', draftText)
    browser.waitForFunction(`(() => { const b = document.querySelector('[aria-label^="Start on "]'); return b !== null && !b.hasAttribute('disabled'); })()`)

    // Verify every agent-option pill keeps its field label at 1440px (no duplicate bare labels).
    const pillLabels = browser.waitForValue(`(() => {
      const slots = ['run-on-pill', 'runner-pill', 'model-pill', 'effort-pill'];
      const found = slots.map((s) => document.querySelector('[data-slot="' + s + '"]')?.textContent?.trim() ?? null);
      return found.every(Boolean) ? found : null;
    })()`) as string[]
    expect(pillLabels[0]).toContain(new URL(mainOrigin).host)
    expect(pillLabels[1]).toContain('Runner ·')
    expect(pillLabels[2]).toContain('Model ·')
    expect(pillLabels[3]).toContain('Effort ·')

    browser.evaluate(`(() => {
      const files = new DataTransfer();
      files.items.add(new File(['notes'], 'notes.txt', { type: 'text/plain' }));
      const input = document.querySelector('[data-slot="composer"] input[type="file"]');
      input.files = files.files;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    })()`)
    const file = '[aria-label="Remove notes.txt"]'
    browser.waitForFunction(`document.querySelector('${file}') !== null`)

    // Open Run on and verify connected + disabled paused host with HostStatePill.
    browser.click('[data-slot="run-on-pill"]')
    const menuState = browser.waitForValue(`(() => {
      const menu = document.querySelector('[data-testid="run-on-pill-menu"]');
      if (!menu) return null;
      const paused = menu.querySelector('[data-slot="run-on-host-unavailable"][data-host-id="paused-box"]');
      const pill = paused?.querySelector('[data-slot="host-state-pill"]');
      if (!paused || !pill) return null;
      return {
        text: menu.textContent ?? '',
        pausedDisabled: paused.getAttribute('aria-disabled'),
        pausedState: pill.textContent ?? '',
      };
    })()`) as { text: string; pausedDisabled: string | null; pausedState: string }
    expect(menuState.text).toContain(new URL(mainOrigin).host)
    expect(menuState.text).toContain('Remote Lab')
    expect(menuState.text).toContain('Paused Box')
    expect(menuState.pausedDisabled).toBe('true')
    expect(menuState.pausedState).toBe('Paused')

    browser.click('[data-testid="run-on-pill-menu"] [role="menuitemradio"]:nth-of-type(2)')
    browser.waitForFunction(`document.querySelector('${remoteStart}')?.disabled === false`)
    urlShown(browser, `/p/${mainProjectId}/new`)
    expect(browser.evaluate(`document.querySelector('[data-slot="composer"] textarea').value`)).toBe(draftText)
    expect(browser.count(file)).toBe(1)
    expect(browser.count('[data-slot="run-on-arrival-dialog"]')).toBe(0)
    const runId = startOnRemote(`/p/${mainProjectId}/new`, remoteProjectId)

    // Task exists on remote host and NOT on main server.
    expect(await getJson<unknown[]>(`${mainOrigin}/api/v1/p/${mainProjectId}/runs`)).toEqual([])
    const remoteRuns = await getJson<Array<{ id: string }>>(`${remoteOrigin}/api/v1/p/${remoteProjectId}/runs`)
    expect(remoteRuns.map((run) => run.id)).toContain(runId)

    // Root composer is empty after the successful start.
    browser.goto(`${mainOrigin}/p/${mainProjectId}/new`)
    const rootValue = browser.waitForValue(`(() => {
      const t = document.querySelector('[data-slot="composer"] textarea');
      return t && !t.disabled ? t.value : null;
    })()`)
    expect(rootValue).toBe('')
  }, 120_000)

  it('opens a remote-only project from the panel and starts the task on that server alone', async () => {
    const draft = 'mock:cezar-done — check reports'
    browser.goto(`${mainOrigin}/p/${mainProjectId}/needs-you`)
    waitForBar(browser)
    browser.click(BAR_NEW_TASK)
    waitForPanelPrompt(browser)
    browser.fill(PANEL_PROMPT, draft)
    browser.click('[data-slot="project-pill"]')
    const option = `[data-slot="project-option"][data-project-id="${reportsId}"]`
    expect(browser.waitForValue(`document.querySelector('${option}')?.textContent`)).toContain('Remote Lab')
    browser.click(option)
    browser.waitForFunction(`document.querySelector('${remoteStart}')?.disabled === false`)
    expect(browser.evaluate(`document.querySelector('${PANEL_PROMPT}').value`)).toBe(draft)
    const id = startOnRemote(`/p/${mainProjectId}/needs-you`, reportsId)
    const remote = await getJson<Array<{ id: string }>>(`${remoteOrigin}/api/v1/p/${reportsId}/runs`)
    expect(remote.map(run => run.id)).toContain(id)
    expect(await getJson<unknown[]>(`${mainOrigin}/api/v1/p/${mainProjectId}/runs`)).toEqual([])
  }, 120_000)

  it('starts on a connected host from All hosts after removing the last local project', async () => {
    const removed = await fetch(`${mainOrigin}/api/v1/projects/${mainProjectId}`, { method: 'DELETE' })
    expect(removed.status, await removed.text()).toBe(200)
    try {
      browser.goto(`${mainOrigin}/needs-you`)
      waitForBar(browser)
      browser.waitForFunction(`document.querySelector('${BAR_NEW_TASK}') !== null`)
      browser.click(BAR_NEW_TASK)
      waitForPanelPrompt(browser)
      browser.fill(PANEL_PROMPT, 'mock:cezar-done — no local projects')
      const project = browser.waitForValue(`document.querySelector('[data-slot="project-pill"]')?.textContent || null`)
      const target = String(project).toLowerCase().includes('reports') ? reportsId : remoteProjectId
      const id = startOnRemote('/needs-you', target)
      const remote = await getJson<Array<{ id: string }>>(`${remoteOrigin}/api/v1/p/${target}/runs`)
      expect(remote.map(run => run.id)).toContain(id)
    } finally {
      expect(await registerProject(mainRepo, mainOrigin)).toBe(mainProjectId)
    }
  }, 120_000)

  it('restores Run on with the text after reload and leaves a separate draft on the other server alone', async () => {
    const existingHostDraft = 'Existing unsent draft on remote'
    const movedRootDraft = 'New draft typed on root'

    // Seed an unsent draft on the remote host via its own composer.
    browser.goto(`${mainOrigin}/h/remote-b/p/${remoteProjectId}/new`)
    browser.waitForFunction(`(() => { const b = document.querySelector('[aria-label="Choose a skill or workflow"]'); return b !== null && !b.hasAttribute('disabled') && !b.textContent?.includes('…'); })()`)
    browser.click('[data-slot="composer"] textarea')
    browser.fill('[data-slot="composer"] textarea', existingHostDraft)
    browser.waitForFunction(`(() => { const b = document.querySelector('[aria-label="Start task"]'); return b !== null && !b.hasAttribute('disabled'); })()`)

    // Type a draft at the root and pick Remote Lab.
    browser.goto(`${mainOrigin}/p/${mainProjectId}/new`)
    browser.waitForFunction(`document.querySelector('[data-slot="run-on-pill"]') !== null`)
    browser.waitForFunction(`(() => { const b = document.querySelector('[aria-label="Choose a skill or workflow"]'); return b !== null && !b.hasAttribute('disabled') && !b.textContent?.includes('…'); })()`)
    browser.click('[data-slot="composer"] textarea')
    browser.fill('[data-slot="composer"] textarea', movedRootDraft)
    browser.waitForFunction(`(() => { const b = document.querySelector('[aria-label^="Start on "]'); return b !== null && !b.hasAttribute('disabled'); })()`)

    browser.click('[data-slot="run-on-pill"]')
    browser.waitForFunction(`document.querySelector('[data-testid="run-on-pill-menu"]') !== null`)
    browser.click('[data-testid="run-on-pill-menu"] [role="menuitemradio"]:nth-of-type(2)')
    browser.waitForFunction(`document.querySelector('${remoteStart}')?.disabled === false`)
    browser.goto(`${mainOrigin}/p/${mainProjectId}/new`)
    browser.waitForFunction(`document.querySelector('${remoteStart}')?.disabled === false`)
    expect(browser.evaluate(`document.querySelector('[data-slot="composer"] textarea').value`)).toBe(movedRootDraft)
    browser.goto(`${mainOrigin}/h/remote-b/p/${remoteProjectId}/new`)
    expect(browser.waitForValue(`document.querySelector('[data-slot="composer"] textarea')?.value || null`)).toBe(existingHostDraft)
  }, 120_000)
})
