import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { Home } from '../../cezar/src/home/home.ts'
import { launchBrowser, waitForExit, type BrowserHandle } from '../../cezar/src/features/preview/browser-launch.ts'
import { PreviewSession, type Viewer } from '../../cezar/src/features/preview/session.ts'

/**
 * Ultra against a real Chromium (hearsay-tools/cezarion#2069): the frames are the viewport times
 * the viewer's pixel ratio, and switching back streams CSS-size frames again, with the page as it
 * was.
 *
 * It runs here, not in the server unit suite (hearsay-tools/squawk#4404): a first Chromium launch
 * on a fresh runner reads the binary from a cold disk, and that read alone took 7–85 s on CI. This
 * lane owns real browser launches and has no per-file duration cap. `session-density.test.ts`
 * keeps the density rules against a fake browser.
 *
 * Every wait below ends on Chromium's own signal: the launch's first DevTools answer, a CDP reply
 * or event, or a streamed frame of the size the step names.
 */

// bound: a hung launch, CDP step or stream. The launch ends on its own limits first (30 s of
// silence, one retry, the 120 s hang guard in chromium-launch-progress.ts).
const BUDGET_MS = 120_000

let cleanups: Array<() => Promise<void> | void> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function jpegSize(frame: Buffer): string | undefined {
  for (let at = 2; at + 9 <= frame.length; at += 2 + frame.readUInt16BE(at + 2)) {
    const marker = frame[at + 1]!
    if (marker >= 0xc0 && marker <= 0xc2) return `${frame.readUInt16BE(at + 7)}x${frame.readUInt16BE(at + 5)}`
  }
  return undefined
}

/** A real Chromium on a fresh profile, closed and removed after the test. */
async function launch(prefix: string): Promise<BrowserHandle> {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  let browser: BrowserHandle | undefined
  cleanups.push(async () => {
    if (browser) {
      browser.close()
      await waitForExit(browser)
    }
    rmSync(dir, { recursive: true, force: true })
  })
  const homeDir = join(dir, 'home')
  mkdirSync(homeDir)
  // Whether the resolved Chromium can use its sandbox depends on the host (live-preview.e2e.ts).
  browser = await launchBrowser(join(dir, 'profile'), { ...process.env, HSQ_PREVIEW_NO_SANDBOX: '1' }, Home.sandbox(homeDir))
  return browser
}

/** A viewer that acks every frame at once; `frameOf(size)` settles on the first frame of that size. */
function sizedViewer(session: () => PreviewSession) {
  const waiters: Array<{ size: string; resolve(): void }> = []
  const viewer: Viewer = {
    sendFrame(buf) {
      const size = jpegSize(buf)
      for (const waiter of waiters.splice(0)) {
        if (waiter.size === size) waiter.resolve()
        else waiters.push(waiter)
      }
      void session().handle({ t: 'ack' })
    },
    send() {},
    close() {},
    userAgent: 'test',
  }
  const frameOf = (size: string) => new Promise<void>(resolve => waiters.push({ size, resolve }))
  return { viewer, frameOf }
}

describe('Ultra streams at the viewer pixel ratio in a real Chromium (hearsay-tools/cezarion#2069)', () => {
  it('streams 2x frames at ratio 2 and CSS-size frames back in High, keeping the page', async () => {
    const browser = await launch('cez-density-')
    let quality: 'ultra' | 'high' = 'ultra'
    const session = await PreviewSession.create(browser.cdp, { quality: () => quality })
    cleanups.push(() => session.close())
    const { viewer, frameOf } = sizedViewer(() => session)

    const evaluate = async (expression: string) => {
      const reply = await browser.cdp.send<{ result: { value: unknown } }>('Runtime.evaluate', { expression, returnByValue: true })
      return reply.result.value
    }
    // A page that paints all the time, so a restarted stream always has a next frame. `Page.navigate`
    // answers before the new document loads, so the field is filled only after its load event.
    const loaded = new Promise<void>(resolve => {
      const off = browser.cdp.on('Page.loadEventFired', () => {
        off()
        resolve()
      })
    })
    await session.navigate('data:text/html,<input id=field><script>setInterval(()=>document.title=Date.now(),16)</script>')
    await loaded
    expect(await evaluate('document.getElementById("field").value = "kept"')).toBe('kept')

    const ultra = frameOf('1600x1200')
    session.attach(viewer)
    await session.handle({ t: 'resize', w: 800, h: 600, dpr: 2 })
    await ultra
    expect(await evaluate('devicePixelRatio')).toBe(2)

    const high = frameOf('800x600')
    quality = 'high'
    await session.refreshQuality()
    await high
    expect(await evaluate('devicePixelRatio')).toBe(1)
    expect(await evaluate('document.getElementById("field").value')).toBe('kept')

    const fractional = frameOf('1200x900')
    quality = 'ultra'
    await session.handle({ t: 'resize', w: 800, h: 600, dpr: 1.5 })
    await fractional
  }, BUDGET_MS)

  it('streams 2x frames from a tab an agent created, and leaves it at ratio 1 when the pane switches away', async () => {
    const browser = await launch('cez-density-tab-')
    // As an agent does through the CDP proxy: a new target, then a flat page session on it.
    const root = browser.connection.session(undefined)
    const { targetId } = await root.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })
    const { sessionId } = await root.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
    const page = browser.connection.session(sessionId)
    const session = await PreviewSession.create(page, { quality: () => 'ultra' })
    cleanups.push(() => session.close())
    const { viewer, frameOf } = sizedViewer(() => session)
    const ultra = frameOf('1600x1200')
    const loaded = new Promise<void>(resolve => {
      const off = page.on('Page.loadEventFired', () => {
        off()
        resolve()
      })
    })
    await session.navigate('data:text/html,<p>agent tab</p><script>setInterval(()=>document.title=Date.now(),16)</script>')
    await loaded
    session.attach(viewer)
    await session.handle({ t: 'resize', w: 800, h: 600, dpr: 2 })
    await ultra
    const reply = await page.send<{ result: { value: unknown } }>('Runtime.evaluate', { expression: 'devicePixelRatio', returnByValue: true })
    expect(reply.result.value).toBe(2)

    // The pane switches away, as the host drops a followed tab: detach, then close at once. The
    // window position outlives the session, so a fresh session on the tab must find it at ratio 1.
    const detached = new Promise<void>(resolve => {
      const off = browser.connection.onEvent(msg => {
        if (msg.method !== 'Target.detachedFromTarget' || (msg.params as { sessionId?: string }).sessionId !== sessionId) return
        off()
        resolve()
      })
    })
    session.detach(viewer)
    session.close()
    await detached
    const again = await root.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })
    const after = await browser.connection.session(again.sessionId).send<{ result: { value: unknown } }>('Runtime.evaluate', { expression: 'devicePixelRatio', returnByValue: true })
    expect(after.result.value).toBe(1)
  }, BUDGET_MS)
})
