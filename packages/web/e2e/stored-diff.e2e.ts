import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { contrastSampleExpression, type ContrastSample } from './contrast'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { waitForStatus } from './poll'
import { settleVisual } from './visual-ready'
// fixture-server starts: 1

/**
 * Stored diff fallback after worktree reclaim/removal (E2 slice S4, hearsay-tools/squawk#4631).
 *
 * Uses two real dry-run tasks against a live fixture server:
 *  - `reclaimedRunId`: settled as `done` and reclaimed via `POST /api/v1/worktrees/:id/reclaim`,
 *    proving the Changes tab and the Changes side pane render the stored snapshot with its banner and
 *    keep live git actions disabled.
 *  - `reviewRunId`: parked at `review` with its worktree removed via `POST /api/v1/runs/:id/remove-worktree`,
 *    proving `RunDiff` inside the review Session thread falls back to the stored snapshot.
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-stored-diff-${process.pid}`

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
let bootProject: string
let reclaimedRunId: string
let reviewRunId: string

const scoped = (path: string) => `/p/${bootProject}${path}`

async function createDryRun(task: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/v1/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task, workflow: 'quick-task' }),
  })
  if (!res.ok) throw new Error(`createDryRun failed (${res.status}): ${await res.text()}`)
  const created = (await res.json()) as { id: string }
  return created.id
}

function setTheme(theme: 'light' | 'dark', url: string): void {
  browser.goto(url)
  browser.evaluate(`localStorage.setItem('cez-theme', ${JSON.stringify(theme)})`)
  browser.goto(url)
}

beforeAll(async () => {
  mkdirSync(artifactsDir, { recursive: true })
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-stored-diff-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', dataRoot, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dataRoot, 'README.md'), '# stored-diff e2e fixture repo\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')
  git('remote', 'add', 'origin', 'git@github.com:acme/stored-diff-e2e.git')

  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'], {
    env: fixtureServeEnv(dataRoot, { CEZ_REVIEW_GATE: '1' }),
    stdio: 'ignore',
  })
  baseUrl = await waitForFixtureServer(server)
  bootProject = await bootProjectId(baseUrl)

  // Task 1: settle to review, accept to done, then reclaim its worktree so only the stored diff remains.
  reclaimedRunId = await createDryRun('Add stored diff notes for reclaim check.')
  await waitForStatus(baseUrl, reclaimedRunId, ['waiting'])
  await fetch(`${baseUrl}/api/v1/runs/${reclaimedRunId}/finish`, { method: 'POST' })
  await waitForStatus(baseUrl, reclaimedRunId, ['review'])
  await fetch(`${baseUrl}/api/v1/runs/${reclaimedRunId}/finish`, { method: 'POST' })
  await waitForStatus(baseUrl, reclaimedRunId, ['done'])

  const reclaimRes = await fetch(`${baseUrl}/api/v1/worktrees/${reclaimedRunId}/reclaim`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  })
  if (!reclaimRes.ok) {
    throw new Error(`reclaim failed (${reclaimRes.status}): ${await reclaimRes.text()}`)
  }

  // Task 2: park at review, then remove its worktree via remove-worktree so Session's RunDiff falls back.
  reviewRunId = await createDryRun('Add stored diff notes for review panel check.')
  await waitForStatus(baseUrl, reviewRunId, ['waiting'])
  await fetch(`${baseUrl}/api/v1/runs/${reviewRunId}/finish`, { method: 'POST' })
  await waitForStatus(baseUrl, reviewRunId, ['review'])

  const removeRes = await fetch(`${baseUrl}/api/v1/runs/${reviewRunId}/remove-worktree`, {
    method: 'POST',
  })
  if (!removeRes.ok) {
    throw new Error(`remove-worktree failed (${removeRes.status}): ${await removeRes.text()}`)
  }

  browser = AgentBrowser.open(sessionId)
  browser.setViewport(1440, 900)
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

describe('stored diff snapshot rendering after worktree reclaim', () => {
  it.each(['light', 'dark'] as const)(
    'Changes tab (%s theme): renders stored diff, snapshot banner with time and HEAD SHA, and keeps git actions disabled',
    (theme) => {
      const url = `${baseUrl}${scoped(`/tasks/${reclaimedRunId}/changes`)}`
      browser.setViewport(1440, 900)
      setTheme(theme, url)

      const state = browser.waitForValue<{
        bannerText: string
        hasTime: boolean
        shaText: string
        filePath: string
        actions: Array<{ id: string | undefined; disabled: boolean }>
      }>(`(() => {
        const banner = document.querySelector('[data-slot="stored-diff-note"]')
        const diffFile = document.querySelector('[data-slot="diff-file"][data-path="notes.md"]')
        const toolbar = document.querySelector('[data-slot="git-toolbar"]')
        if (!banner || !diffFile || toolbar?.dataset.healthReady !== 'true') return null
        return {
          bannerText: banner.textContent ?? '',
          hasTime: banner.querySelector('time[datetime]') !== null,
          shaText: banner.querySelector('[data-slot="sha"]')?.textContent ?? '',
          filePath: diffFile.getAttribute('data-path') ?? '',
          actions: [...toolbar.querySelectorAll('[data-action]')].map((el) => ({
            id: el.dataset.action,
            disabled: el.disabled === true,
          })),
        }
      })()`)

      expect(state.bannerText).toContain('Stored snapshot')
      expect(state.hasTime).toBe(true)
      expect(state.shaText).toMatch(/^HEAD [0-9a-f]{8}$/)
      expect(state.filePath).toBe('notes.md')
      expect(state.actions.every((action) => action.disabled)).toBe(true)

      settleVisual(browser, '[data-route="task-changes"]', { theme, idle: true })
      const bannerContrast = browser.evaluate(
        contrastSampleExpression('[data-slot="stored-diff-summary"]', 'color', 'parent'),
      ) as ContrastSample
      expect(bannerContrast.ratio, `${bannerContrast.foreground} on ${bannerContrast.background}`).toBeGreaterThanOrEqual(4.5)

      browser.screenshot(`${artifactsDir}/stored-diff-changes-${theme}.png`)
    },
  )

  it.each(['light', 'dark'] as const)(
    'Side pane (%s theme): renders stored diff and snapshot banner beside Session after worktree reclaim',
    (theme) => {
      const sessionUrl = `${baseUrl}${scoped(`/tasks/${reclaimedRunId}`)}`
      browser.setViewport(1440, 900)
      browser.goto(sessionUrl)
      browser.evaluate(`localStorage.setItem('cez-theme', ${JSON.stringify(theme)}); localStorage.setItem('cez-side-pane', 'on'); localStorage.removeItem('cez-side-tab')`)
      browser.goto(sessionUrl)

      const pane = browser.waitForValue<{
        bannerText: string
        filePath: string
      }>(`(() => {
        const split = document.querySelector('[data-slot="side-pane"][data-tab="changes"]')
        const banner = split?.querySelector('[data-slot="stored-diff-note"]')
        const diffFile = split?.querySelector('[data-slot="diff-file"][data-path="notes.md"]')
        if (!split || !banner || !diffFile) return null
        return {
          bannerText: banner.textContent ?? '',
          filePath: diffFile.getAttribute('data-path') ?? '',
        }
      })()`)

      expect(pane.bannerText).toContain('Stored snapshot')
      expect(pane.filePath).toBe('notes.md')

      settleVisual(browser, '[data-slot="side-pane"][data-tab="changes"]', { theme, idle: true })
      browser.screenshot(`${artifactsDir}/stored-diff-split-${theme}.png`)
    },
  )

  it.each(['light', 'dark'] as const)(
    'Review RunDiff (%s theme): falls back to stored diff and snapshot banner when worktree was removed',
    (theme) => {
      const reviewUrl = `${baseUrl}${scoped(`/tasks/${reviewRunId}`)}`
      browser.setViewport(1440, 900)
      browser.goto(reviewUrl)
      browser.evaluate(`localStorage.setItem('cez-theme', ${JSON.stringify(theme)}); localStorage.removeItem('cez-side-pane')`)
      browser.goto(reviewUrl)

      const review = browser.waitForValue<{
        bannerText: string
        shaText: string
        filePath: string
      }>(`(() => {
        const diff = document.querySelector('[data-slot="run-diff"]')
        const banner = diff?.querySelector('[data-slot="stored-diff-note"]')
        const filePath = diff?.querySelector('[data-slot="diff-file-path"]')?.textContent ?? ''
        if (!diff || !banner || !filePath) return null
        return {
          bannerText: banner.textContent ?? '',
          shaText: banner.querySelector('[data-slot="sha"]')?.textContent ?? '',
          filePath,
        }
      })()`)

      expect(review.bannerText).toContain('Stored snapshot')
      expect(review.shaText).toMatch(/^HEAD [0-9a-f]{8}$/)
      expect(review.filePath).toBe('notes.md')

      settleVisual(browser, '[data-slot="run-diff"]', { theme, idle: true })
      const bannerContrast = browser.evaluate(
        contrastSampleExpression('[data-slot="run-diff"] [data-slot="stored-diff-summary"]', 'color', 'parent'),
      ) as ContrastSample
      expect(bannerContrast.ratio, `${bannerContrast.foreground} on ${bannerContrast.background}`).toBeGreaterThanOrEqual(4.5)

      browser.screenshotElement('[data-slot="run-diff"]', `${artifactsDir}/stored-diff-review-${theme}.png`)
    },
  )
})
