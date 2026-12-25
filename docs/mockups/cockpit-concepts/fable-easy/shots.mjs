// Renders every screen to screenshots/<nn>-<screen>-<desktop|phone>-<dark|light>.webp (WebP quality 55).
// Usage: CHROME=<path to chrome or chrome-headless-shell> node shots.mjs [screen ...]
// Needs a Chromium binary and ffmpeg with libwebp. No network.
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const chrome = process.env.CHROME ?? 'google-chrome'
// [number, screen, page, themes]
const SCREENS = [
  ['01', 'bar', 'bar', ['dark', 'light']],
  ['02', 'tower-alert', 'index', ['dark', 'light']],
  ['03', 'tower-calm', 'index', ['dark']],
  ['04', 'tower-arrival', 'thread', ['dark']],
  ['05', 'flight', 'index', ['dark', 'light']],
  ['06', 'flight-30', 'index', ['dark']],
  ['07', 'thread', 'thread', ['dark', 'light']],
  ['08', 'thread-closed', 'thread', ['dark']],
  ['09', 'settings', 'ground', ['dark']],
  ['10', 'ground-menu', 'ground', ['dark']],
  ['11', 'switch', 'index', ['dark']],
  ['12', 'hangar', 'index', ['dark']],
  ['13', 'intake', 'index', ['dark']],
  ['14', 'phone-tower', 'phone', ['dark']],
  ['15', 'phone-thread', 'phone', ['dark']],
  ['16', 'palette', 'index', ['dark']],
]

const only = process.argv.slice(2)
const tmp = mkdtempSync(join(tmpdir(), 'fable-easy-'))
try {
  for (const [nn, screen, page, themes] of SCREENS) {
    if (only.length && !only.includes(screen)) continue
    const phone = screen.startsWith('phone-')
    for (const theme of themes) {
      const url = new URL(pathToFileURL(join(here, `${page}.html`)))
      url.search = theme === 'light' ? '?theme=light&shot=1' : '?shot=1'
      url.hash = screen
      const png = join(tmp, `${screen}-${theme}.png`)
      const out = join(here, 'screenshots', `${nn}-${screen}-${phone ? 'phone' : 'desktop'}-${theme}.webp`)
      execFileSync(chrome, [
        '--headless', '--no-sandbox', '--disable-gpu', '--hide-scrollbars', '--no-proxy-server',
        `--window-size=${phone ? '390,844' : '1440,900'}`, `--force-device-scale-factor=${phone ? 2 : 1}`,
        '--virtual-time-budget=2500', `--screenshot=${png}`, url.href,
      ], { stdio: 'ignore' })
      execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', png, '-c:v', 'libwebp', '-quality', '55', out])
      console.log(out.slice(here.length + 1))
    }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
