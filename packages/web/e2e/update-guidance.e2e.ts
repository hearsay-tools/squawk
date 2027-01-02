import { afterAll, beforeAll, expect, it } from 'vitest'
import { AgentBrowser, bootProjectId, readTestEnv } from './agent-browser'
import { dismissWithEscape, focusWithKeyboard } from './contrast'
import { GROUND_BUTTON, GROUND_MENU, openGroundMenu } from './desktop-bar.testkit'
import { GROUND_SHEET, GROUND_TAB, openGroundSheet } from './phone-sheets.testkit'
import { waitForSettledSample } from './visual-ready'

let browser: AgentBrowser
let url: string
const dialog = '[data-slot="update-guidance"]'
const entry = '[data-action="review-updates"]'
const nightly = '0.21.0-nightly.20270101.12345678901234567890.2'
const command = `npx -p @hearsay-tools/squawk@${nightly} hsq serve --repo 'other repo' --port 0`

beforeAll(async () => {
  const { baseUrl } = readTestEnv()
  url = `${baseUrl}/p/${await bootProjectId(baseUrl)}/working`
  browser = AgentBrowser.open(`updates-${process.pid}`)
})
afterAll(() => browser?.close())

// Model the direct server replies; no npm traffic or installation on the shared server.
function reviewFixture(phone: boolean) {
  browser.evaluate(`(() => {
    const original = window.fetch.bind(window)
    const command = ${JSON.stringify(command)}
    const channel = 'nightly'
    const message = 'This server: studio (127.0.0.1:4370). Running 0.21.0. Nightly: ${nightly}.'
    window.steps = []
    navigator.clipboard.writeText = async text => {
      if (${phone}) throw new Error('Clipboard disabled')
      window.copied = text
    }
    window.fetch = async (input, init) => {
      if (String(input) !== '/api/v1/update-guidance') return original(input, init)
      const body = JSON.parse(init.body)
      window.steps.push(body.channel ?? body.action)
      const flow = { id: crypto.randomUUID(), dev: false, remainingMs: 300000 }
      if (body.action === 'inspect') return Response.json({ ...flow, state: 'inspected' })
      if (body.action === 'copy') return Response.json({ state: 'copied', command })
      if (body.action === 'confirm') return Response.json({ ...flow, channel, state: 'ready', command, message: message + ' You confirmed a downgrade. Run manually in /launch with the same shell environment.' })
      if (body.channel === 'nightly') return Response.json({ ...flow, channel, state: 'lower', message: message + ' This is a downgrade. Confirm before showing the command.' })
      return Response.json({ ...flow, channel: 'stable', state: 'held', message: 'No version change applies.' })
    }
  })()`)
}

it.each([{ width: 1440, height: 900, phone: false }, { width: 390, height: 844, phone: true }])(
  'reviews a long preview from Ground at $width, confirms it, copies and restores focus', ({ width, height, phone }) => {
    browser.setViewport(width, height)
    browser.goto(url)
    if (phone) openGroundSheet(browser)
    else openGroundMenu(browser)
    browser.waitForFunction(`!!document.querySelector('[data-slot="version-chip"]')`)
    reviewFixture(phone)
    browser.click(entry)
    browser.waitForFunction(`!document.querySelector('${phone ? GROUND_SHEET : GROUND_MENU}') && !!document.querySelector('[data-channel="nightly"]')`)
    focusWithKeyboard(browser, '[data-channel="nightly"]')
    browser.press('Enter')
    browser.waitForFunction(`!!document.querySelector('[data-action="confirm-downgrade"]')`)
    expect(waitForSettledSample(browser, `!document.querySelector('${dialog} code')`)).toBe(true)
    focusWithKeyboard(browser, '[data-action="confirm-downgrade"]')
    browser.press('Enter')
    browser.waitForFunction(`!!document.querySelector('${dialog} code')`)
    expect(waitForSettledSample(browser, `(() => {
      const dialog = document.querySelector('${dialog}')
      return { command: dialog.querySelector('code').textContent, fits: dialog.scrollWidth <= dialog.clientWidth,
        focus: dialog.contains(document.activeElement), url: location.href }
    })()`)).toEqual({ command, fits: true, focus: true, url })
    focusWithKeyboard(browser, '[data-action="copy-command"]')
    browser.press('Enter')
    browser.waitForFunction(`document.querySelector('${dialog} [role="status"]')?.textContent.includes('${phone ? 'Select the command' : 'Command copied'}')`)
    expect(waitForSettledSample(browser, `({ steps: window.steps, command: window.copied ?? document.querySelector('${dialog} code')?.textContent })`))
      .toEqual({ steps: ['inspect', 'review', 'nightly', 'confirm', 'copy'], command })
    dismissWithEscape(browser, { content: dialog, focus: phone ? GROUND_TAB : GROUND_BUTTON })
  },
)
