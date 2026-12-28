import { afterAll, beforeAll, beforeEach, expect, it } from 'vitest'

import { settleVisual } from './visual-ready'
import { AgentBrowser } from './agent-browser'
import { artifactsDir, createGitHubFixture, DESKTOP } from './github-fixture'
import type { GitHubFixture } from './github-fixture'

const sessionId = `e2e-ghs-${process.pid}`

let browser: GitHubFixture['browser']
let baseUrl: GitHubFixture['baseUrl']
let scoped: GitHubFixture['scoped']

beforeAll(async () => {
  ({ browser, baseUrl, scoped } = await createGitHubFixture(sessionId))
})

beforeEach(() => {
  browser.setViewport(DESKTOP.width, DESKTOP.height)
  browser.goto('about:blank')
})

afterAll(() => {
  browser?.close()
})

it.each(['loading', 'empty', 'error'].flatMap(state => ['light', 'dark'].map(theme => ({ state, theme }))))('renders GitHub $state in $theme without losing navigation', ({ state, theme }) => {
  const stateBrowser = AgentBrowser.open(`${sessionId}-${state}-${theme}`)
  try {
    stateBrowser.setViewport(402, 900)
    stateBrowser.goto(`${baseUrl}${scoped('/')}`)
    stateBrowser.waitForFunction(`document.querySelector('[data-slot="mobile-tab-bar"] a[href="${scoped('/github')}"]') !== null`)
    stateBrowser.evaluate(`(() => {
      const nativeFetch = window.fetch;
      window.fetch = (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof Request ? input.url : String(input);
        if (new URL(url, location.href).pathname.endsWith('/github')) {
          ${state === 'loading' ? 'return new Promise(() => {});' : `return Promise.resolve(new Response(JSON.stringify(${JSON.stringify(state === 'empty' ? { available: true, repo: 'fixture/repo', issues: [], prs: [], projects: [], viewerLogin: 'fixture' } : { error: 'Fixture connection unavailable' })}), { status: ${state === 'error' ? 500 : 200}, headers: { 'content-type': 'application/json' } }));`}
        }
        return nativeFetch(input, init);
      };
      history.pushState(null, '', '${scoped('/github?filter=all')}'); dispatchEvent(new PopStateEvent('popstate'));
    })()`)
    const expected = state === 'loading' ? 'Loading GitHub' : state === 'error' ? 'Could not load GitHub' : 'No open issues'
    stateBrowser.waitForFunction(`document.querySelector('[data-route="github"]')?.textContent.includes(${JSON.stringify(expected)}) === true`)
    stateBrowser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'}); document.documentElement.dataset.width = 'wide'`)
    settleVisual(stateBrowser, '[data-route="github"]', { theme, width: 'wide' })
    expect(stateBrowser.evaluate(`document.documentElement.scrollWidth <= innerWidth`)).toBe(true)
    stateBrowser.screenshot(`${artifactsDir}/revised-github-${state}-${theme}.png`, { viewport: true })
  } finally { stateBrowser.close() }
}, 90_000)
