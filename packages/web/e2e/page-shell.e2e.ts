import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'

import { AgentBrowser, bootProjectId, readTestEnv } from './agent-browser'
import { withFiniteLive } from './finite-live'
import { waitForSettledSample } from './visual-ready'

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-page-shell-${process.pid}`

const DESKTOP = { width: 1440, height: 900 }
const PHONE = { width: 360, height: 640 }

interface ShellSample {
  template: string | null
  density: string | null
  route: string | null
  headerRight: number | null
  actionsRight: number | null
  titleLeft: number | null
  /** The section list beside the page, which moves the title by its width. */
  listWidth: number
  titleVisible: boolean
  headerButtons: Array<{ label: string; height: number; width: number; right: number; visible: boolean }>
  primaryAction: { label: string; height: number; right: number; visible: boolean } | null
  overflow: boolean
  light: boolean
}

const ROUTES = [
  { name: 'Project finished', path: '/finished', scoped: true, template: 'Table' },
  { name: 'Workspace finished', path: '/finished', scoped: false, template: 'Table' },
  { name: 'Project needs you', path: '/needs-you', scoped: true, template: 'Table' },
  { name: 'GitHub', path: '/github', phoneQuery: '?filter=all', scoped: true, template: 'Table' },
  { name: 'Skills', path: '/skills', scoped: true, template: 'Table' },
  { name: 'Automations', path: '/automations', scoped: true, template: 'Table' },
  { name: 'Not landed', path: '/git/not-landed', scoped: true, template: 'Table' },
  { name: 'Reports', path: '/reports', scoped: true, template: 'Split' },
  { name: 'Workflows', path: '/workflows', scoped: true, template: 'Split' },
  { name: 'Git main', path: '/git', phoneQuery: '?view=repo', scoped: true, template: 'Split' },
  { name: 'Agent config', path: '/settings/agent-config', scoped: true, template: 'Form' },
  { name: 'New task', path: '/new', scoped: true, template: 'Form' },
  { name: 'Settings defaults', path: '/settings/agent-defaults', scoped: true, template: 'Form' },
  { name: 'Working', path: '/working', scoped: true, template: 'Board' },
  { name: 'Not found', path: '/does-not-exist-shell-check', scoped: true, template: 'Table' },
] as const

let browser: AgentBrowser
let baseUrl: string
let bootProject: string

function routeUrl(entry: (typeof ROUTES)[number], phone: boolean): string {
  const query = phone && 'phoneQuery' in entry ? entry.phoneQuery : ''
  const path = entry.scoped ? `/p/${bootProject}${entry.path}` : entry.path
  return `${baseUrl}${path}${query}`
}

function measureShell(theme: 'light' | 'dark'): ShellSample {
  browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
  return waitForSettledSample(
    browser,
    `(() => {
      const shell = document.querySelector('[data-slot="page-shell"]')
      if (shell?.matches('[data-route="finished"], [data-route="global-finished"]') && !shell.querySelector('[data-slot="hangar-view-link"]')) return null
      if (shell?.matches('[data-route="skills"]') && !shell.querySelector('[data-slot="skills-refresh"]')) return null
      const title = shell ? shell.querySelector('[data-slot="page-shell-header-title"], h1') : null
      const painted = (el) => {
        if (!el || !el.checkVisibility({ contentVisibilityAuto: true })) return false
        const r = el.getBoundingClientRect()
        const s = getComputedStyle(el)
        return r.width > 2 && r.height > 2 && s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) > 0
      }
      const actions = shell
        ? [...shell.querySelectorAll('[data-slot="page-shell-header-actions"] :is(button, a):is([data-slot="button"], [data-page-shell-action])')]
            .filter(painted)
            .map((el) => {
              const r = el.getBoundingClientRect()
              return {
                label: (el.textContent || el.getAttribute('aria-label') || '').trim(),
                height: Math.round(r.height),
                width: Math.round(r.width),
                right: Math.round(r.right),
                visible: true,
              }
            })
        : []
      const primaryEl = shell?.querySelector('[data-slot="page-header-primary"] :is(button, a)') ?? null
      const primaryRect = primaryEl && painted(primaryEl) ? primaryEl.getBoundingClientRect() : null
      const titleRect = title && painted(title) ? title.getBoundingClientRect() : null
      return {
        template: shell?.getAttribute('data-template') ?? null,
        density: shell?.getAttribute('data-density') ?? null,
        route: shell?.getAttribute('data-route') ?? null,
        actionsRight: shell?.querySelector('[data-slot="page-shell-header-actions"]')?.getBoundingClientRect().right ?? null,
        headerRight: shell?.querySelector('[data-slot="page-shell-header-row"]')?.getBoundingClientRect().right ?? null,
        titleLeft: titleRect ? Math.round(titleRect.left) : null,
        listWidth: Math.round(document.querySelector('[data-slot="section-page-list"]')?.getBoundingClientRect().width ?? 0),
        titleVisible: Boolean(titleRect),
        headerButtons: actions,
        primaryAction: primaryEl && primaryRect ? {
          label: (primaryEl.textContent || primaryEl.getAttribute('aria-label') || '').trim(),
          height: Math.round(primaryRect.height),
          right: Math.round(primaryRect.right),
          visible: true,
        } : null,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
        light: document.documentElement.classList.contains('light'),
      }
    })()`,
  ) as ShellSample
}

beforeAll(async () => {
  baseUrl = readTestEnv().baseUrl
  bootProject = await bootProjectId(baseUrl)
  browser = AgentBrowser.open(sessionId)
})

afterAll(() => {
  browser?.close()
})

describe('PageShell unified layout templates across themes and viewports', () => {
  for (const theme of ['dark', 'light'] as const) {
    it(`aligns desktop left origin, header button height (36px), and templates in ${theme} theme`, () => {
      browser.setViewport(DESKTOP.width, DESKTOP.height)
      const origins: Array<{ name: string; left: number }> = []

      for (const entry of ROUTES) {
        browser.goto(routeUrl(entry, false))
        browser.waitForFunction(
          `document.querySelector('[data-slot="page-shell"][data-template=${JSON.stringify(entry.template)}] [data-slot="page-shell-header-title"]') !== null`,
        )
        const sample = measureShell(theme)
        expect(sample.light, entry.name).toBe(theme === 'light')
        expect(sample.template, entry.name).toBe(entry.template)
        expect(['empty', 'sparse', 'full'], entry.name).toContain(sample.density)
        expect(sample.titleVisible, entry.name).toBe(true)
        expect(sample.overflow, `${entry.name} desktop overflow`).toBe(false)
        if (sample.titleLeft !== null) origins.push({ name: entry.name, left: sample.titleLeft - sample.listWidth })
        // New task is in the top bar, so the Hangar header has no button.
        if (entry.path === '/finished') expect(sample.headerButtons, entry.name).toEqual([])
        if (entry.path === '/skills') {
          expect(sample.headerRight).toBeTypeOf('number')
          expect(sample.actionsRight, entry.name).toBe(sample.headerRight)
        }
        for (const button of sample.headerButtons) {
          expect(button.height, `${entry.name} header button "${button.label}" height`).toBe(36)
          expect(button.right, `${entry.name} header button "${button.label}" inside viewport`).toBeLessThanOrEqual(DESKTOP.width)
        }
      }

      const baselineLeft = origins[0]?.left
      expect(baselineLeft).toBeTypeOf('number')
      for (const origin of origins) {
        expect(
          Math.abs(origin.left - baselineLeft!),
          `${origin.name} left origin ${origin.left} vs ${origins[0]?.name} ${baselineLeft}`,
        ).toBeLessThanOrEqual(1)
      }

      browser.goto(routeUrl(ROUTES[0], false))
      browser.waitForFunction(`document.querySelector('[data-slot="page-shell"]') !== null`)
      measureShell(theme)
      browser.screenshot(`${artifactsDir}/page-shell-desktop-${theme}.png`, { viewport: true })
    })

    it(`keeps 360x640 mobile routes free of overflow with >=44px header targets and visible primary actions in ${theme} theme`, () => {
      browser.setViewport(PHONE.width, PHONE.height)
      const origins: Array<{ name: string; left: number }> = []

      for (const entry of ROUTES) {
        browser.goto(routeUrl(entry, true))
        browser.waitForFunction(
          `document.querySelector('[data-slot="page-shell"][data-template=${JSON.stringify(entry.template)}] [data-slot="page-shell-header-title"]') !== null`,
        )
        const sample = measureShell(theme)
        expect(sample.light, entry.name).toBe(theme === 'light')
        expect(sample.template, entry.name).toBe(entry.template)
        expect(['empty', 'sparse', 'full'], entry.name).toContain(sample.density)
        expect(sample.titleVisible, entry.name).toBe(true)
        expect(sample.overflow, `${entry.name} mobile overflow`).toBe(false)
        if (sample.titleLeft !== null) origins.push({ name: entry.name, left: sample.titleLeft - sample.listWidth })
        for (const button of sample.headerButtons) {
          expect(button.height, `${entry.name} mobile button "${button.label}" height`).toBeGreaterThanOrEqual(44)
          expect(button.right, `${entry.name} mobile button "${button.label}" right`).toBeLessThanOrEqual(PHONE.width + 1)
        }
        if (sample.primaryAction) {
          expect(sample.primaryAction.visible, `${entry.name} mobile primary action`).toBe(true)
          expect(sample.primaryAction.height, `${entry.name} mobile primary height`).toBeGreaterThanOrEqual(44)
          expect(sample.primaryAction.right, `${entry.name} mobile primary right`).toBeLessThanOrEqual(PHONE.width + 1)
        }
      }

      const baselineLeft = origins[0]?.left
      expect(baselineLeft).toBeTypeOf('number')
      for (const origin of origins) {
        expect(
          Math.abs(origin.left - baselineLeft!),
          `${origin.name} mobile left origin ${origin.left} vs ${origins[0]?.name} ${baselineLeft}`,
        ).toBeLessThanOrEqual(1)
      }

      browser.goto(routeUrl(ROUTES[0], true))
      browser.waitForFunction(`document.querySelector('[data-slot="page-shell"]') !== null`)
      measureShell(theme)
      browser.screenshot(`${artifactsDir}/page-shell-mobile-${theme}.png`, { viewport: true })
    })
  }

  it.each([DESKTOP, { width: 390, height: 844 }, PHONE])('keeps the Archive link beside Read results when the unread result count changes at $width', async ({ width, height }) => {
    browser.setViewport(width, height)
    const run = (id: string) => ({
      id,
      projectId: bootProject,
      title: `Finished ${id}`,
      task: `Finished ${id}`,
      workflow: 'default',
      workflowLabel: 'Default',
      status: RUN_STATUS.done,
      createdAt: new Date(0).toISOString(),
      finishedAt: new Date(60_000).toISOString(),
      archived: false,
      tokensUsed: 0,
      steps: [],
    })
    const position = (heading: string) => {
      browser.goto(routeUrl(ROUTES[0], false))
      const title = `document.querySelector('[data-slot="page-shell-header-title"]')?.textContent`
      expect(browser.waitForValue(title, value => value === heading)).toBe(heading)
      const link = 'a[data-slot="hangar-view-link"][data-view="archived"]'
      browser.waitForFunction(`document.querySelector('${link}') !== null`)
      // On a phone the whole read column follows the unread results down the page.
      if (width !== DESKTOP.width) browser.evaluate(`document.querySelector('${link}').scrollIntoView({ block: 'center' })`)
      const sample = waitForSettledSample<{ x: number; y: number; lines: number; columns: number; offset: number; reachable: boolean }>(browser, `(() => {
        const archive = document.querySelector('${link}');
        if (!archive || ${title} !== ${JSON.stringify(heading)}) return null;
        const r = archive.getBoundingClientRect();
        const read = document.querySelector('[data-slot="hangar-read"] h2').getBoundingClientRect();
        const columns = getComputedStyle(document.querySelector('[data-slot="hangar-columns"]')).gridTemplateColumns.split(' ').length;
        const h1 = document.querySelector('[data-slot="page-shell-header-title"]');
        const lines = h1.getBoundingClientRect().height / parseFloat(getComputedStyle(h1).lineHeight);
        const center = r.y + r.height / 2;
        return { x: r.x, y: r.y, lines, columns, offset: center - read.y - read.height / 2,
          reachable: archive.contains(document.elementFromPoint(r.x + r.width / 2, center)) };
      })()`)
      expect(sample.lines, heading).toBeCloseTo(1, 1)
      expect(sample.columns).toBe(width === DESKTOP.width ? 2 : 1)
      expect(sample.reachable).toBe(true)
      expect(sample.offset).toBeCloseTo(0, 0)
      return sample.columns === 2 ? { x: sample.x, y: sample.y } : { offset: sample.offset }
    }
    const setRuns = (count: number) => {
      const runs = Array.from({ length: count }, (_, i) => run(String(i + 1)))
      browser.routeJson('**/api/v1/workspace/runs-index', {
        runs, perProjectLimit: 200, truncated: [], unread: [], referenceStatuses: {},
        generation: `page-shell-archive-${count}`, eventSeq: 0,
      })
      browser.routeJson('*/run-summaries*', runs)
    }
    try {
      await withFiniteLive(browser, () => {
        browser.abortRoute('**/api/v1/workspace/runs-index')
        browser.abortRoute('*/run-summaries*')
        const unknown = position('Finished')
        setRuns(1)
        expect(position('1 unread result')).toEqual(unknown)
        setRuns(12)
        expect(position('12 unread results')).toEqual(unknown)
      })
    } finally {
      browser.unroute('*/run-summaries*')
      browser.unroute('**/api/v1/workspace/runs-index')
    }
  })

})
