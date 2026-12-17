import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ChildProcess } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { Home } from '../../cezar/src/home/home.ts'
import type { Cdp } from '../../cezar/src/features/preview/cdp.ts'
import { launchChromium, resolveChromium, stopChromium } from '../../cezar/src/features/preview/chromium.ts'

/**
 * The preview turns Chromium's password leak detection off in the profile before launch
 * (hearsay-tools/cezarion#972). This proves a real Chromium keeps it off after a login and a
 * navigation, when the browser itself rewrites `Default/Preferences`.
 *
 * It runs here, not in the server unit suite (hearsay-tools/squawk#4404): a first Chromium launch
 * on a fresh runner reads the binary from a cold disk, and that read alone took 7–85 s on CI. This
 * lane owns real browser launches and has no per-file duration cap. `chromium.test.ts` keeps the
 * Preferences writes (new, existing and corrupt files) against a fake browser.
 *
 * Every wait below ends on Chromium's own signal: the launch's first DevTools answer, a CDP reply
 * or `Page.loadEventFired`.
 */

const PREFERENCES = join('Default', 'Preferences')

describe('launchChromium leak-detection Chromium regression (hearsay-tools/cezarion#972)', () => {
  let dir: string
  let server: Server | undefined
  const procs: ChildProcess[] = []

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cez-chromium-real-'))
  })
  afterEach(async () => {
    for (const proc of procs.splice(0)) await stopChromium(proc)
    await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()))
    server = undefined
    rmSync(dir, { recursive: true, force: true })
  })

  const listen = async (handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> => {
    server = createServer(handler)
    await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('test server has no port')
    return `http://127.0.0.1:${addr.port}`
  }

  /** Subscribe before the step that causes the load, so the event cannot fire first. */
  const nextLoad = (cdp: Cdp) =>
    new Promise<void>(resolve => {
      const off = cdp.on('Page.loadEventFired', () => {
        off()
        resolve()
      })
    })

  it('keeps leak detection off after a login and a navigation to another URL', async () => {
    const homeDir = join(dir, 'home')
    mkdirSync(homeDir)
    const bin = resolveChromium(undefined, process.env, undefined, undefined, Home.sandbox(homeDir))
    if (!bin) throw new Error('No Chromium found: the browser lane needs one (install via npx playwright install chromium)')
    const origin = await listen((req, res) => {
      const html =
        req.url === '/app'
          ? '<!doctype html><title>app</title><button id="go">go</button>'
          : `<!doctype html><title>login</title>
<form method="post" action="/app">
<label>user <input name="user" autocomplete="username"></label>
<label>pass <input name="pass" type="password" autocomplete="current-password"></label>
<button type="submit">sign in</button>
</form>`
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      res.end(html)
    })
    const profile = join(dir, 'profile')
    // Whether the resolved Chromium can use its sandbox depends on the host (live-preview.e2e.ts).
    // The launch waits for the pipe's first answer under the product's own limits.
    const { proc, browser } = await launchChromium(bin, profile, { HSQ_PREVIEW_NO_SANDBOX: '1' })
    procs.push(proc)
    const root = browser.session(undefined)
    const { targetInfos } = await root.send<{ targetInfos: Array<{ type: string; targetId: string; url: string }> }>('Target.getTargets')
    // launchChromium opens about:blank; match it, not whichever page target comes first.
    const page = targetInfos.find(target => target.type === 'page' && target.url === 'about:blank')
    if (!page) throw new Error('Chromium opened no about:blank page')
    const { sessionId } = await root.send<{ sessionId: string }>('Target.attachToTarget', { targetId: page.targetId, flatten: true })
    const cdp = browser.session(sessionId)
    try {
      await cdp.send('Page.enable')
      await cdp.send('Runtime.enable')
      const loaded = nextLoad(cdp)
      await cdp.send('Page.navigate', { url: `${origin}/login` })
      await loaded
      // Wait on the load the submit causes, not on a poll of location.pathname. The poll ran under
      // vi.waitFor's 1 s default and timed out in CI when the POST took longer on a loaded runner
      // (run 38774681222, hearsay-tools/cezarion#1071).
      const submitted = nextLoad(cdp)
      await cdp.send('Runtime.evaluate', {
        expression: `(() => {
          const user = document.querySelector('input[name="user"]');
          const pass = document.querySelector('input[name="pass"]');
          user.value = 'preview-user';
          pass.value = 'preview-password-1';
          user.dispatchEvent(new Event('input', { bubbles: true }));
          pass.dispatchEvent(new Event('input', { bubbles: true }));
          document.querySelector('form').requestSubmit();
        })()`,
      })
      await submitted
      const { result: landed } = await cdp.send<{ result: { value?: string } }>('Runtime.evaluate', {
        expression: 'location.pathname',
        returnByValue: true,
      })
      expect(landed.value).toBe('/app')
      const next = nextLoad(cdp)
      await cdp.send('Page.navigate', { url: `${origin}/app` })
      await next
      const { result } = await cdp.send<{ result: { value?: boolean } }>('Runtime.evaluate', {
        expression: `(() => {
          const el = document.elementFromPoint(8, 8);
          if (!el) return false;
          el.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: 8, clientY: 8 }));
          return true;
        })()`,
        returnByValue: true,
      })
      expect(result.value).toBe(true)
      const prefs = JSON.parse(readFileSync(join(profile, PREFERENCES), 'utf8')) as {
        profile?: { password_manager_leak_detection?: unknown }
      }
      expect(prefs.profile?.password_manager_leak_detection).toBe(false)
    } finally {
      // afterEach stops the browser and its helpers with stopChromium.
      cdp.close()
    }
    // bound: a hung launch or page step. The launch ends on its own limits first (30 s of silence,
    // one retry, the 120 s hang guard in chromium-launch-progress.ts); the three page loads took
    // about 38 s under 48 busy loops on one CPU (hearsay-tools/cezarion#978,
    // hearsay-tools/cezarion#1467).
  }, 240_000)
})
