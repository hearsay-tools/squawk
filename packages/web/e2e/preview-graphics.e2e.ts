import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { Home } from '../../cezar/src/home/home.ts'
import { launchBrowser } from '../../cezar/src/features/preview/browser-launch.ts'

/**
 * Preview graphics with a real Chromium: the browser paints a canvas and streams a JPEG frame of
 * it, with the host's graphics and with Mesa's software renderer.
 *
 * It runs here, not in the server unit suite (hearsay-tools/squawk#4404): a first Chromium launch
 * on a fresh runner reads the binary from a cold disk, and that read alone took 7–85 s on CI. This
 * lane owns real browser launches and has no per-file duration cap. The unit suite keeps the
 * launch arguments (`chromium.test.ts`) and the launch path with a fake browser
 * (`browser-launch.test.ts`).
 *
 * Every wait below ends on Chromium's own signal: the launch's first DevTools answer, a CDP reply,
 * `Page.loadEventFired` or `Page.screencastFrame`.
 */

// bound: a hung launch or CDP step. The launch ends on its own limits first (30 s of silence,
// one retry, the 120 s hang guard in chromium-launch-progress.ts).
const BUDGET_MS = 120_000

afterEach(() => vi.unstubAllEnvs())

describe('Preview graphics with real Chromium', () => {
  // Mesa's software override is Linux-specific; other hosts exercise their default backend.
  const modes = process.platform === 'linux' ? ['host', 'software'] as const : ['host'] as const
  it.each(modes)('streams a painted page with %s graphics', async mode => {
    if (mode === 'software') {
      // Remove display access and force Mesa's CPU renderer, including on GPU-equipped hosts.
      vi.stubEnv('DISPLAY', undefined)
      vi.stubEnv('WAYLAND_DISPLAY', undefined)
      vi.stubEnv('LIBGL_ALWAYS_SOFTWARE', '1')
    }
    const dir = mkdtempSync(join(tmpdir(), 'cez-preview-gpu-'))
    try {
      const homeDir = join(dir, 'home')
      mkdirSync(homeDir)
      // Whether the resolved Chromium can use its sandbox depends on the host (live-preview.e2e.ts).
      const browser = await launchBrowser(join(dir, 'profile'), { ...process.env, HSQ_PREVIEW_NO_SANDBOX: '1' }, Home.sandbox(homeDir))
      try {
        const { cdp } = browser
        await cdp.send('Page.enable')
        const loaded = new Promise<void>(resolve => {
          const off = cdp.on('Page.loadEventFired', () => { off(); resolve() })
        })
        await cdp.send('Page.navigate', { url: 'data:text/html,<body style="background:rgb(20,100,200)"><canvas id="c"></canvas>' })
        await loaded
        const { result } = await cdp.send<{ result: { value: number[] } }>('Runtime.evaluate', {
          expression: `(() => {
            const ctx = document.getElementById('c').getContext('2d');
            ctx.fillStyle = 'rgb(20,100,200)'; ctx.fillRect(0,0,10,10);
            return Array.from(ctx.getImageData(0,0,1,1).data);
          })()`,
          returnByValue: true,
        })
        expect(result.value).toEqual([20, 100, 200, 255])
        const frame = new Promise<string>(resolve => {
          const off = cdp.on<{ data: string; sessionId: number }>('Page.screencastFrame', event => {
            off()
            void cdp.send('Page.screencastFrameAck', { sessionId: event.sessionId })
            resolve(event.data)
          })
        })
        await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60 })
        expect(Buffer.from(await frame, 'base64').subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
        await cdp.send('Page.stopScreencast')
        if (mode === 'software') {
          const info = await browser.connection.session(undefined).send<{ gpu: { featureStatus: Record<string, string> } }>('SystemInfo.getInfo')
          expect(info.gpu.featureStatus.gpu_compositing).not.toBe('enabled')
        }
      } finally {
        browser.close()
        await browser.exited
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, BUDGET_MS)
})
