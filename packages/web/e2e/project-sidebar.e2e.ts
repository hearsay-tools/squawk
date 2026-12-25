import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { waitForSettledSample } from './visual-ready'
import { AgentBrowser, bootProjectForge } from './agent-browser'
import { startProjectsFixture, type ProjectsFixture } from './projects-fixture'
import { pathShown } from './route-shown'

/** Registry → rail → scoped project header, tabs and task list in a real browser. */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-project-sidebar-${process.pid}`

const DESKTOP = { width: 1440, height: 900 }

/** Seeded siblings of the boot project. Ids obey the registry's slug rule (`^[a-z0-9][a-z0-9-]*$`). */
const ALPHA = { id: 'e2e-alpha', name: 'e2e alpha' }
const BETA = { id: 'e2e-beta', name: 'e2e beta' }

let browser: AgentBrowser
let baseUrl: string
let bootProject: string
let fixture: ProjectsFixture | undefined

let forgeAvailable = false
let automationsAvailable = false

const scoped = (projectId: string, path: string) => `/p/${projectId}${path}`

/** Only the boot project has a forge; its seeded siblings are bare repos. */
const hasForge = (projectId: string) => projectId === bootProject && forgeAvailable

/** Every view is one labeled row in NAV_ITEMS order (hearsay-tools/squawk#5162). */
function expectedNavHrefs(projectId: string): string[] {
  return [
    scoped(projectId, '/needs-you'),
    scoped(projectId, '/working'),
    scoped(projectId, '/finished'),
    scoped(projectId, '/git'),
    ...(hasForge(projectId) ? [scoped(projectId, '/github')] : []),
    ...(automationsAvailable ? [scoped(projectId, '/automations')] : []),
    scoped(projectId, '/skills'),
    scoped(projectId, '/workflows'),
    scoped(projectId, '/reports'),
    scoped(projectId, '/settings'),
  ]
}

beforeAll(async () => {
  fixture = await startProjectsFixture('cezar-e2e-sidebar-', [
    { ...ALPHA, lastOpenedAt: '2026-07-19T12:00:00Z' },
    { ...BETA, lastOpenedAt: '2026-07-18T12:00:00Z' },
  ])
  ;({ baseUrl, bootProject } = fixture)
  const health = (await fetch(`${baseUrl}/api/v1/health`).then((r) => r.json())) as {
    capabilities: { automations: boolean }
  }
  forgeAvailable = (await bootProjectForge(baseUrl))?.kind === 'github'
  automationsAvailable = health.capabilities.automations

  browser = AgentBrowser.open(sessionId)
  browser.setViewport(DESKTOP.width, DESKTOP.height)
})

afterAll(async () => {
  browser?.close()
  await fixture?.stop()
})

const nav = '[data-slot="sidebar"] nav[aria-label="Main"]'
const header = '[data-slot="sidebar"] [data-slot="project-header"]'
const mark = (id: string) => `[data-slot="rail-project"][data-project-id="${id}"] a`

function assertProject(projectId: string, path: string): void {
  pathShown(browser, scoped(projectId, path))
  const expected = expectedNavHrefs(projectId)
  expect(browser.waitForValue(`Array.from(document.querySelectorAll('${nav} a')).map(a => new URL(a.href).pathname)`,
    value => JSON.stringify(value) === JSON.stringify(expected))).toEqual(expected)
  // The current view's own row is lit, and no More menu stands in for it.
  const lit = [scoped(projectId, path)]
  expect(browser.waitForValue(`Array.from(document.querySelectorAll('${nav} a[aria-current="page"]')).map(a => new URL(a.href).pathname)`,
    value => JSON.stringify(value) === JSON.stringify(lit))).toEqual(lit)
  expect(browser.count(`${nav} button`)).toBe(0)
  expect(browser.count('[data-slot="sidebar"] [data-slot="project-header"]')).toBe(1)
  // Every view keeps the task list: Git draws its sections inside its page (hearsay-tools/squawk#5570).
  expect(browser.count('[data-slot="sidebar"] [data-slot="task-quick-list"]')).toBe(1)
  expect(browser.count('[data-slot="sidebar"] [data-slot="git-sidebar"]')).toBe(0)
  expect(browser.waitForValue(`document.querySelectorAll('[data-slot="section-page-list"] [data-slot="git-sidebar"]').length`, value => value === (path === '/git' ? 1 : 0))).toBe(path === '/git' ? 1 : 0)
  expect(browser.count('[data-slot="project-groups"], [data-slot="repo-chip"]')).toBe(0)
}

describe('the project sidebar', () => {
  it('keeps other projects on the rail and one scoped header and tab row in the sidebar', () => {
    browser.goto(baseUrl + scoped(bootProject, '/'))
    browser.waitForFunction(`document.querySelector('${mark(BETA.id)}') !== null`)
    assertProject(bootProject, '/needs-you')
    expect(browser.waitForValue(`Array.from(document.querySelectorAll('[data-slot="rail-project"]')).map(el => el.dataset.projectId)`,
      value => Array.isArray(value) && value.length === 3)).toEqual([bootProject, ALPHA.id, BETA.id])
    browser.screenshot(`${artifactsDir}/sidebar-projects.png`)
  })

  it('switches every tab to the rail-selected project without inheriting its sibling forge', () => {
    browser.goto(baseUrl + scoped(bootProject, '/git'))
    assertProject(bootProject, '/git')
    browser.click(mark(ALPHA.id))
    assertProject(ALPHA.id, '/needs-you')
    expect(browser.waitForValue(`document.querySelector('${header} [data-slot="project-header-name"]')?.textContent`, value => value === ALPHA.name)).toBe(ALPHA.name)
    // The bare sibling repo has no GitHub row.
    browser.click(`${nav} a[href="${scoped(ALPHA.id, '/git')}"]`)
    assertProject(ALPHA.id, '/git')
    expect(browser.waitForValue(`document.querySelectorAll('${nav} a[aria-label="GitHub"]').length`, value => value === 0)).toBe(0)
    browser.goto(baseUrl + scoped(ALPHA.id, '/git'))
    assertProject(ALPHA.id, '/git')
    browser.click(mark(bootProject))
    // #728: switching returns to the project's own last page, and boot was last on /git.
    assertProject(bootProject, '/git')
  })

  it('ignores legacy collapse pins so the current project stays available after reload', () => {
    browser.goto(baseUrl + scoped(ALPHA.id, '/'))
    browser.evaluate(`localStorage.setItem('cez-sidebar-collapsed', JSON.stringify({ '${ALPHA.id}': true, '${bootProject}': false }))`)
    try {
      browser.goto(baseUrl + scoped(ALPHA.id, '/'))
      assertProject(ALPHA.id, '/needs-you')
      expect(waitForSettledSample(browser, `document.querySelector('${header}')?.getBoundingClientRect().width > 0`)).toBe(true)
      expect(browser.isVisible('[data-slot="project-task-navigation"]')).toBe(true)
    } finally {
      browser.evaluate(`localStorage.removeItem('cez-sidebar-collapsed')`)
    }
  })
})
