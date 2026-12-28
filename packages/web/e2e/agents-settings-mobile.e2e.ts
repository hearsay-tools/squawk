import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { AgentBrowser, bootProjectId, readTestEnv } from './agent-browser'
import { waitForStatus } from './poll'
import { waitForSettledSample } from './visual-ready'

/**
 * Runner setup at phone width (hearsay-tools/squawk#4094): global Settings → Agents, the project's
 * Settings → Agent defaults, and the composer's runner picker with a missing CLI, at 360×780 CSS
 * px — the narrowest common Android width. Each view must not scroll sideways, and each leaves a
 * screenshot in the e2e artifacts dir for review.
 *
 * The shared env runs under HSQ_DRY_RUN=1, where every provider reports `connected`. The picker
 * case serves a provider status with missing CLIs through Chrome's network layer, so the
 * "Install in Settings" links have something to show.
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-agents-mobile-${process.pid}`
const PHONE = { width: 360, height: 780 }
const PROVIDER_STATUS_ROUTE = '*/api/v1/providers/status*'

let browser: AgentBrowser
let baseUrl: string
let project: string
let runnerIds: string[]

beforeAll(async () => {
  baseUrl = readTestEnv().baseUrl
  project = await bootProjectId(baseUrl)
  const runners = (await (await fetch(`${baseUrl}/api/v1/runners`)).json()) as { runners: Array<{ id: string }> }
  runnerIds = runners.runners.map((runner) => runner.id)
  browser = AgentBrowser.open(sessionId)
  browser.setViewport(PHONE.width, PHONE.height)
}, 120_000)

afterAll(() => {
  browser?.unroute(PROVIDER_STATUS_ROUTE)
  browser?.close()
})

/** No horizontal overflow at the current width once the view has settled, then a viewport screenshot. */
function fitsPhone(slug: string, ready: string): void {
  const [scrollWidth, innerWidth] = waitForSettledSample<[number, number]>(
    browser,
    `document.querySelector(${JSON.stringify(ready)}) ? [document.documentElement.scrollWidth, window.innerWidth] : null`,
  )
  expect(scrollWidth, `${slug} overflows a ${innerWidth} px viewport`).toBeLessThanOrEqual(innerWidth)
  browser.screenshot(`${artifactsDir}/agents-mobile-${slug}.png`)
}

describe('runner setup at 360 px', () => {
  it('global Settings → Agents shows one card per runner and fits the phone', () => {
    browser.goto(`${baseUrl}/settings/global/agents`)
    const ids = browser.waitForValue<string[]>(
      `(() => { const ids = [...document.querySelectorAll('[data-slot="accounts-provider"]')].map(el => el.id); return ids.length ? ids : null })()`,
    )
    expect(ids).toEqual(runnerIds.map((id) => `agent-${id}`))
    fitsPhone('global-agents', '[data-slot="accounts-provider"]')
  })

  it('Settings → Agent defaults fits the phone', () => {
    browser.goto(`${baseUrl}/p/${project}/settings/agent-defaults`)
    browser.waitForFunction(`document.querySelector('[data-slot="agent-defaults-section"]') !== null`)
    fitsPhone('agent-defaults', '[data-slot="agent-defaults-section"]')
  })

  it('the runner picker lists a missing CLI as a link to its Settings card', () => {
    const [installed, ...missing] = runnerIds
    browser.routeJson(PROVIDER_STATUS_ROUTE, {
      providers: runnerIds.map((id) => ({ provider: id, status: id === installed ? 'connected' : 'not-installed', enabled: true })),
    })
    try {
      browser.goto(`${baseUrl}/p/${project}/new`)
      browser.waitForFunction(`(() => { const pill = document.querySelector('[data-slot="runner-pill"]'); return !!pill && !pill.disabled })()`)
      browser.click('[data-slot="runner-pill"]')
      const links = browser.waitForValue<string[]>(
        `(() => { const links = [...document.querySelectorAll('[data-slot="runner-install-link"]')].map(el => el.getAttribute('href')); return links.length ? links : null })()`,
      )
      expect(links).toEqual(missing.map((id) => `/settings/global/agents#agent-${id}`))
      fitsPhone('runner-picker', '[data-slot="runner-install-link"]')

      const target = missing[0]!
      browser.click(`[data-slot="runner-install-link"][data-runner="${target}"]`)
      // The link's answer is the Agents page with the named card. The page focuses that card
      // once the cards render.
      browser.waitForFunction(`location.pathname === '/settings/global/agents' && document.getElementById(${JSON.stringify(`agent-${target}`)}) !== null`)
      browser.waitForFunction(`document.activeElement?.id === ${JSON.stringify(`agent-${target}`)}`)
      fitsPhone('runner-card', `#agent-${target}`)
    } finally {
      browser.unroute(PROVIDER_STATUS_ROUTE)
    }
  })

  it('the GitHub login settings and the login of a task fit the phone in both themes', async () => {
    const logins = [{ id: 'acme-bot', account: { login: 'acme-bot[bot]', id: 1234 }, configDir: '/home/me/.config/gh-acme-agent-with-a-long-name' }]
    const created = await fetch(`${baseUrl}/api/v1/p/${project}/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: `mock:cezar-tool squawk_done ${Buffer.from('{}').toString('base64')}`, workflow: 'quick-task' }),
    })
    if (!created.ok) throw new Error(`POST /runs answered ${created.status}: ${await created.text()}`)
    const run = await created.json() as { id: string }
    await waitForStatus(baseUrl, run.id, ['done', 'review'])
    const detail = await (await fetch(`${baseUrl}/api/v1/p/${project}/runs/${run.id}`)).json() as Record<string, unknown>
    browser.routeJson('*/github/login', { cockpit: null, agents: logins[0], logins })
    browser.routeJson(`*/runs/${run.id}`, { ...detail, agentsLogin: logins[0]!.account })
    try {
      for (const theme of ['light', 'dark'] as const) {
        // Storage needs the cockpit's origin; the next goto applies the theme.
        browser.goto(`${baseUrl}/p/${project}/settings`)
        browser.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
        browser.goto(`${baseUrl}/p/${project}/settings/github-login`)
        browser.waitForFunction(`document.documentElement.classList.contains('light') === ${theme === 'light'} && document.querySelector('[data-slot="github-login-agents"]')?.textContent?.includes('acme-bot[bot]')`)
        fitsPhone(`github-login-${theme}`, '[data-slot="github-login-command"]')
        browser.goto(`${baseUrl}/p/${project}/tasks/${run.id}`)
        browser.waitForFunction(`[...document.querySelectorAll('[data-slot="agents-login-pill"]')].some(el => el.getBoundingClientRect().width > 0 && el.textContent === 'acme-bot[bot]')`)
        fitsPhone(`task-agents-login-${theme}`, '[data-slot="agents-login-pill"]')
      }
    } finally {
      browser.unroute('*/github/login')
      browser.unroute(`*/runs/${run.id}`)
    }
  }, 120_000)

  it('adds a GitHub login, then uses it for the cockpit, at phone and desktop width', async () => {
    const login = { id: 'acme-bot', account: { login: 'acme-bot[bot]', id: 1234 }, configDir: '~/.config/gh-acme' }
    const shown = (setting: string, text: string) => browser.waitForFunction(`document.querySelector('[data-slot="github-login-${setting}"]')?.textContent?.startsWith(${JSON.stringify(text)})`)
    try {
      for (const { name, width, height } of [{ name: 'phone', ...PHONE }, { name: 'desktop', width: 1280, height: 800 }]) {
        browser.setViewport(width, height)
        browser.routeJson('*/github/login', { cockpit: null, agents: null, logins: [] })
        browser.goto(`${baseUrl}/p/${project}/settings/github-login`)
        shown('cockpit', 'Host login')
        await browser.withOwnPage(async ({ sessionId }, request, subscribe) => {
          const puts: string[] = []
          const off = subscribe(event => {
            if (event.sessionId !== sessionId || event.method !== 'Network.requestWillBeSent') return
            const sent = event.params.request
            if (sent.method === 'PUT' && sent.url === `${baseUrl}/api/v1/p/${project}/github/login`) puts.push(sent.postData)
          })
          try {
            await request('Network.enable', {}, sessionId)
            browser.fill('[data-slot="github-login-folder"]', login.configDir)
            browser.unroute('*/github/login')
            browser.routeJson('*/github/login', { cockpit: null, agents: null, logins: [login] })
            browser.press('Enter')
            browser.waitForFunction(`document.querySelector('[data-slot="github-login-section"]')?.textContent?.includes('Login added.')`)
            for (const setting of ['cockpit', 'agents']) shown(setting, 'Host login')
            fitsPhone(`github-login-added-${name}`, '[data-slot="github-login-command"]')

            browser.unroute('*/github/login')
            browser.routeJson('*/github/login', { cockpit: login, agents: null, logins: [login] })
            browser.click('[data-slot="github-login-cockpit"]')
            browser.click(`[role="option"][data-value="${login.id}"]`)
            shown('cockpit', login.account.login)
            shown('agents', 'Host login')

            // Drain the tab's network events after the synchronous browser steps.
            await request('Runtime.evaluate', { expression: '0' }, sessionId)
            expect(puts.map(body => JSON.parse(body))).toEqual([
              { configDir: login.configDir },
              { setting: 'cockpit', loginId: login.id },
            ])
          } finally {
            off()
          }
        })
      }
    } finally {
      browser.unroute('*/github/login')
      browser.setViewport(PHONE.width, PHONE.height)
    }
  }, 120_000)

  it('shows the level, the own list and the unfinished state of GitHub Apps at phone and desktop width', () => {
    const app = { id: 'app-123456', account: { login: 'acme-automation-for-each-release-of-the-whole-platform-and-its-many-plugins[bot]', id: 987 }, appId: 123456 }
    const level = { ...app, level: 'contribute-workflows', permissions: { contents: 'write', workflows: 'write' } }
    const answer = { cockpit: level, agents: { ...app, level: 'read', permissions: { contents: 'read' } }, logins: [app], unfinishedApps: [{ appId: 654321 }] }
    try {
      browser.routeJson('*/github/login', answer)
      browser.routeJson('*/github/login/apps/123456/permissions', { permissions: { metadata: 'read', administration: 'read', contents: 'write', pull_requests: 'write', workflows: 'write' } })
      for (const theme of ['light', 'dark'] as const) {
        for (const { name, width, height } of [{ name: 'phone', ...PHONE }, { name: 'desktop', width: 1280, height: 800 }]) {
          browser.setViewport(width, height)
          browser.goto(`${baseUrl}/p/${project}/settings`)
          browser.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
          browser.goto(`${baseUrl}/p/${project}/settings/github-login`)
          browser.waitForFunction(`document.documentElement.classList.contains('light') === ${theme === 'light'} && document.querySelector('[data-slot="github-app-level-text"]')?.textContent?.includes('a workflow can use the secrets of the repository')`)
          expect(browser.evaluate(`document.querySelector('[data-slot="github-app-level-text"]').textContent`)).toContain('Add a branch rule on GitHub')
          expect(browser.evaluate(`document.querySelector('[data-slot="github-apps"]').textContent`)).toContain('Not finished')
          expect(browser.evaluate(`document.querySelector('[data-app="654321"] > span').offsetHeight`)).toBeLessThan(30)
          // Each setting has a level of its own, and a long name ends with an ellipsis inside the field.
          expect(browser.evaluate(`document.querySelectorAll('[data-slot="github-app-level"]').length`)).toBe(2)
          for (const setting of ['cockpit', 'agents']) {
            expect(browser.evaluate(`(() => {
              const field = document.querySelector('[data-slot="github-login-${setting}"]'), text = field.querySelector('[data-slot="select-text"]')
              return [text.scrollWidth > text.clientWidth, getComputedStyle(text).textOverflow, text.getBoundingClientRect().right < field.querySelector('svg').getBoundingClientRect().left]
            })()`)).toEqual([true, 'ellipsis', true])
          }
          fitsPhone(`github-app-level-${theme}-${name}`, '[data-slot="github-app-level"]')
          browser.click('[data-slot="github-app-level"] [role="combobox"]')
          browser.click('[role="option"][data-value="custom"]')
          browser.waitForFunction(`document.querySelectorAll('[data-slot="github-app-permissions"] li').length === 4`)
          fitsPhone(`github-app-list-${theme}-${name}`, '[data-slot="github-app-permissions"]')
        }
      }
    } finally {
      browser.unroute('*/github/login')
      browser.unroute('*/github/login/apps/123456/permissions')
      browser.setViewport(PHONE.width, PHONE.height)
    }
  }, 120_000)

  it('creates a GitHub App: the form, the way to GitHub and the return, at phone and desktop width', () => {
    const page = `/p/${project}/settings/github-login`
    const app = { id: 'app-123456', account: { login: 'squawk-acme-demo[bot]', id: 987 }, appId: 123456 }
    const saved = `JSON.stringify([location.href, history.state, { ...localStorage }, { ...sessionStorage }])`
    // A page of our own in place of GitHub, so no request leaves the browser.
    browser.routeJson('https://github.com/*', { github: true })
    browser.routeJson('*/github/login/app-registrations', { owner: 'acme', repository: 'acme/demo', ownerType: 'organization' })
    browser.routeJson('*/github/login/app-registrations/finish', { appId: app.appId, login: app.account.login, owner: 'someone', repository: 'acme/demo' })
    try {
      for (const theme of ['light', 'dark'] as const) {
        for (const { name, width, height } of [{ name: 'phone', ...PHONE }, { name: 'desktop', width: 1280, height: 800 }]) {
          browser.setViewport(width, height)
          browser.routeJson('*/github/login', { cockpit: null, agents: null, logins: [] })
          browser.goto(`${baseUrl}${page}`)
          browser.evaluate(`localStorage.setItem('cez-theme', '${theme}')`)
          browser.goto(`${baseUrl}${page}`)
          browser.waitForFunction(`document.documentElement.classList.contains('light') === ${theme === 'light'} && document.querySelector('[data-slot="github-app-create"] button') !== null`)
          browser.click('[data-slot="github-app-create"] button')
          browser.waitForFunction(`document.querySelector('[data-slot="github-app-organization"]')?.value === 'acme'`)
          browser.evaluate(`document.querySelector('[data-slot="github-app-create"]').scrollIntoView()`)
          fitsPhone(`github-app-create-${theme}-${name}`, '[data-slot="github-app-most"]')

          browser.routeJson('*/github/login', { cockpit: null, agents: null, logins: [app] })
          browser.goto(`${baseUrl}${page}?code=c0de-secret&state=st4te-secret`)
          browser.waitForFunction(`document.querySelector('[data-slot="github-app-return"]')?.textContent?.includes('Now install it on acme/demo')`)
          expect(browser.evaluate('location.pathname + location.search')).toBe(page)
          expect(browser.evaluate(saved)).not.toContain('secret')
          fitsPhone(`github-app-return-${theme}-${name}`, '[data-slot="github-app-return"] a')
          browser.evaluate(`document.querySelector('[data-slot="github-apps"]').scrollIntoView()`)
          fitsPhone(`github-app-installable-${theme}-${name}`, '[data-slot="github-apps"] a')
          expect(browser.evaluate(`document.querySelector('[data-slot="github-apps"] a').textContent`)).toBe('Choose repositories')
        }
      }

      // The same route answers the form now, so the owner of the repository must be known before.
      browser.goto(`${baseUrl}${page}`)
      browser.click('[data-slot="github-app-create"] button')
      browser.waitForFunction(`document.querySelector('[data-slot="github-app-organization"]') !== null`)
      browser.routeJson('*/github/login/app-registrations', { action: 'https://github.com/organizations/acme/settings/apps/new?state=st4te', manifest: { name: 'demo' } })
      browser.click('[data-slot="github-app-create"] button[type="submit"]')
      browser.waitForFunction(`document.body?.textContent?.includes('"github"')`)
      expect(browser.evaluate('location.href')).toBe('https://github.com/organizations/acme/settings/apps/new?state=st4te')
    } finally {
      for (const route of ['https://github.com/*', '*/github/login', '*/github/login/app-registrations', '*/github/login/app-registrations/finish']) browser.unroute(route)
      browser.setViewport(PHONE.width, PHONE.height)
    }
  }, 180_000)
})
