import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, bootProjectForge } from './agent-browser'
import { startProjectsFixture, type ProjectsFixture } from './projects-fixture'
import { pathShown } from './route-shown'
import { BAR, BAR_SWITCH, GROUND_MENU, TASK_LIST, openGroundMenu, openSwitchPanel, station, switchRow, type StationId } from './desktop-bar.testkit'

/** Registry → project switch → scoped stations and Ground rows in a real browser. */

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

/** Every view is one station or one Ground row of the project, each in NAV_ITEMS order. */
const expectedStationIds = (projectId: string): StationId[] => ['needs-you', 'working', 'finished', ...(hasForge(projectId) ? ['github' as const] : [])]

function expectedGroundHrefs(projectId: string): string[] {
  return [
    scoped(projectId, '/git'),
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

const stations = `${BAR} [data-slot="station"]`
const projectGroup = `${GROUND_MENU} [data-slot="ground-group"]`

const pathnames = (selector: string) => `Array.from(document.querySelectorAll(${JSON.stringify(selector)})).map(a => new URL(a.href).pathname)`

function assertProject(projectId: string, path: string): void {
  pathShown(browser, scoped(projectId, path))
  const ids = expectedStationIds(projectId)
  const stationHrefs = ids.map((id) => scoped(projectId, `/${id}`))
  expect(browser.waitForValue(pathnames(stations), value => JSON.stringify(value) === JSON.stringify(stationHrefs))).toEqual(stationHrefs)
  expect(browser.count(BAR)).toBe(1)
  // The list is a thread's part: no other view draws it.
  expect(browser.count(TASK_LIST)).toBe(0)
  const sections = path === '/git' ? 1 : 0
  expect(browser.waitForValue(`document.querySelectorAll('[data-slot="section-page-list"] [data-slot="git-sidebar"]').length`, value => value === sections)).toBe(sections)
  expect(browser.count('[data-slot="git-sidebar"]')).toBe(sections)
  const name = fixture!.projects.find(project => project.id === projectId)?.name ?? projectId
  expect(browser.waitForValue(switchName, value => value === name)).toBe(name)
  expect(browser.count(BAR_SWITCH)).toBe(1)

  openGroundMenu(browser)
  const rows = expectedGroundHrefs(projectId)
  expect(browser.waitForValue(pathnames(`${projectGroup}:first-of-type a`), value => JSON.stringify(value) === JSON.stringify(rows))).toEqual(rows)
  // The current view's own station or row is lit, and nothing else.
  const lit = [scoped(projectId, path)]
  expect(browser.evaluate(pathnames(`${stations}[aria-current="page"], ${GROUND_MENU} a[aria-current="page"]`))).toEqual(lit)
  browser.press('Escape')
  browser.waitForFunction(`document.querySelector('${GROUND_MENU}') === null`)
}

const switchName = `document.querySelector('${BAR_SWITCH} [data-slot="project-switch-name"]')?.textContent`

function switchTo(projectId: string): void {
  openSwitchPanel(browser)
  browser.click(`${switchRow(projectId)} [data-slot="switch-link"]`)
}

describe('the project bar', () => {
  it('keeps other projects in the switch and one scoped set of stations in the bar', () => {
    browser.goto(baseUrl + scoped(bootProject, '/'))
    assertProject(bootProject, '/needs-you')
    openSwitchPanel(browser)
    expect(browser.waitForValue(`Array.from(document.querySelectorAll('[data-slot="project-switch-panel"] [data-slot="switch-project"]')).map(el => el.dataset.projectId)`,
      value => Array.isArray(value) && value.length === 3)).toEqual([bootProject, ALPHA.id, BETA.id])
    browser.screenshot(`${artifactsDir}/sidebar-projects.png`)
  })

  it('switches every station to the switch-selected project without inheriting its sibling forge', () => {
    browser.goto(baseUrl + scoped(bootProject, '/git'))
    assertProject(bootProject, '/git')
    switchTo(ALPHA.id)
    assertProject(ALPHA.id, '/needs-you')
    // The bare sibling repo has no GitHub station.
    openGroundMenu(browser)
    browser.click(`${GROUND_MENU} a[href="${scoped(ALPHA.id, '/git')}"]`)
    assertProject(ALPHA.id, '/git')
    expect(browser.waitForValue(`document.querySelectorAll('${station('github')}').length`, value => value === 0)).toBe(0)
    browser.goto(baseUrl + scoped(ALPHA.id, '/git'))
    assertProject(ALPHA.id, '/git')
    switchTo(bootProject)
    // #728: switching returns to the project's own last page, and boot was last on /git.
    assertProject(bootProject, '/git')
  })
})
