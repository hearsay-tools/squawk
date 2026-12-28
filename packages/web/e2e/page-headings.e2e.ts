import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { waitForSettledSample } from './visual-ready'
import { AgentBrowser, bootProjectId, readTestEnv } from './agent-browser'
import { BAR } from './desktop-bar.testkit'

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-page-headings-${process.pid}`

const PHONE = { width: 360, height: 640 }
const DESKTOP = { width: 1440, height: 900 }

type GithubViewPreference = 'issues' | 'prs'

let browser: AgentBrowser
let baseUrl: string
let bootProject: string
let previousGithubView: GithubViewPreference | undefined
let restoreGithubView = false

const scoped = (path: string) => `/p/${bootProject}${path}`

async function readGithubView(): Promise<GithubViewPreference | undefined> {
  const response = await fetch(`${baseUrl}/api/v1/ui-state`)
  if (!response.ok) throw new Error(`cezar e2e: GET /api/v1/ui-state answered ${response.status}`)
  const state = (await response.json()) as { githubView?: GithubViewPreference }
  return state.githubView
}

async function writeGithubView(githubView: GithubViewPreference): Promise<void> {
  const response = await fetch(`${baseUrl}/api/v1/ui-state`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ githubView }),
  })
  if (!response.ok) throw new Error(`cezar e2e: PUT /api/v1/ui-state answered ${response.status}`)
}

beforeAll(async () => {
  baseUrl = readTestEnv().baseUrl
  bootProject = await bootProjectId(baseUrl)
  previousGithubView = await readGithubView()
  // Bare /github on desktop restores ui-state.json's githubView. Pin Issues so this
  // heading check does not inherit a Pull requests selection from another spec or session.
  await writeGithubView('issues')
  restoreGithubView = true
  browser = AgentBrowser.open(sessionId)
})

afterAll(async () => {
  try {
    browser?.close()
  } finally {
    if (restoreGithubView) await writeGithubView(previousGithubView ?? 'issues')
  }
})

describe('Git page headings at the review viewports', () => {
  for (const page of [
    {
      name: 'Git',
      // Recently on the checked-out branch (issue 06 §3), which is whatever the suite runs on.
      title: /^Recently on \S+$/,
      path: '/git',
      header: '[data-slot="repo-header"]',
      context: '[data-slot="repo-meta"]',
      content: '[data-slot="repo-commits"]',
    },
    {
      name: 'GitHub',
      // The title names the list on screen at every width.
      title: 'Issues and pull requests · All open',
      path: '/github',
      header: '[data-slot="gh-masthead"]',
      context: '[data-slot="gh-repo"]',
      content: '[data-slot="gh-row"]',
    },
  ] as const) {
    for (const viewport of [PHONE, DESKTOP]) {
      for (const theme of ['light', 'dark'] as const) {
        it(`${page.name} at ${viewport.width}x${viewport.height} in ${theme} keeps one visible title, context, and first-row access`, () => {
          browser.setViewport(viewport.width, viewport.height)
          // The phone asks for the list / Recently on main by an explicit URL; both open the
          // same page as the bare path (hearsay-tools/squawk#5169).
          const phoneQuery = page.name === 'GitHub' ? '?filter=all' : '?view=repo'
          browser.goto(`${baseUrl}${scoped(viewport === PHONE ? `${page.path}${phoneQuery}` : page.path)}`)
          browser.waitForFunction(`document.querySelector(${JSON.stringify(page.content)}) !== null`)
          // Repo discovery is independent of route data: the bar names the project once it resolves.
          const shellBar = viewport === PHONE ? '[data-slot="mobile-top-bar"]' : BAR
          browser.waitForFunction(`document.querySelector(${JSON.stringify(`${shellBar} [data-slot="project-switch-button"]`)}) !== null`)
          browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)

          const facts = waitForSettledSample(browser, `(() => {
            const header = document.querySelector(${JSON.stringify(page.header)})
            const routeTitle = header.querySelector('h1')
            const shell = document.querySelector(${JSON.stringify(shellBar)})
            const shellTitle = [...shell.querySelectorAll('span')].find((node) => node.textContent.trim() === ${JSON.stringify(page.name)})
            const context = document.querySelector(${JSON.stringify(page.context)})
            const content = document.querySelector(${JSON.stringify(page.content)})
            const painted = (element) => {
              if (!element || !element.checkVisibility({ contentVisibilityAuto: true })) return false
              const rect = element.getBoundingClientRect()
              const style = getComputedStyle(element)
              return element.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && rect.width > 2 && rect.height > 2 && style.display !== 'none' &&
                style.visibility !== 'hidden' && Number(style.opacity) > 0
            }
            const headerRect = header.getBoundingClientRect()
            const contentRect = content.getBoundingClientRect()
            return {
              routeTitleText: routeTitle.textContent.trim(),
              routeTitleTag: routeTitle.tagName,
              routeTitleAriaHidden: routeTitle.getAttribute('aria-hidden'),
              routeTitlePainted: painted(routeTitle),
              shellTitlePainted: painted(shellTitle),
              contextPainted: painted(context),
              contextText: context.textContent.trim(),
              firstRowBelowHeader: contentRect.top >= headerRect.bottom - 1,
              firstRowInViewport: contentRect.top < innerHeight && contentRect.bottom > 0,
              pageOverflow: document.documentElement.scrollWidth > innerWidth,
              light: document.documentElement.classList.contains('light'),
            }
          })()`) as {
            routeTitleText: string
            routeTitleTag: string
            routeTitleAriaHidden: string | null
            routeTitlePainted: boolean
            shellTitlePainted: boolean
            contextPainted: boolean
            contextText: string
            firstRowBelowHeader: boolean
            firstRowInViewport: boolean
            pageOverflow: boolean
            light: boolean
          }

          expect(facts.light).toBe(theme === 'light')
          if (typeof page.title === 'string') expect(facts.routeTitleText).toBe(page.title)
          else expect(facts.routeTitleText).toMatch(page.title)
          expect(facts.routeTitleTag).toBe('H1')
          expect(facts.routeTitleAriaHidden).toBeNull()
          expect(browser.snapshot()).toContain(page.name)
          expect(facts.contextPainted).toBe(true)
          expect(facts.contextText.length).toBeGreaterThan(0)
          expect(facts.firstRowBelowHeader).toBe(true)
          expect(facts.firstRowInViewport).toBe(true)
          expect(facts.pageOverflow).toBe(false)

          // Page headings remain in the route at both widths; the shell's bar is brand/context.
          expect(facts.routeTitlePainted).toBe(true)
          expect(facts.shellTitlePainted).toBe(false)

          browser.screenshot(
            `${artifactsDir}/page-heading-${page.path.slice(1)}-${viewport.width}-${theme}.png`,
            { viewport: true },
          )
        })
      }
    }
  }
})
