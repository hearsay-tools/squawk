import { projectPaths } from '../../cezar/src/project-paths.ts'
import { execFileSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { waitForSettledSample } from './visual-ready'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { AgentBrowser, bootProjectId, squawkCli, fixtureServeEnv } from './agent-browser'
import { waitForStatus } from './poll'
import { focusWithKeyboard } from './contrast'
import { pathShown, searchShown } from './route-shown'
// fixture-server starts: 1

/**
 * The Files tab (R5 Step 1.6) end-to-end against a LIVE dry run, same doctrine as
 * task-changes.e2e.ts: a real fixture repo, a real dry-run worktree, real
 * `GET /api/v1/runs/:id/files` answers. The fixture commits a subdirectory (lazy expansion is
 * observable as a click, not a mock), a TypeScript file (Shiki tokens must actually render),
 * and a REAL 1×1 PNG — so the inline-image path, including the server's `raw=1` byte mode,
 * IS honestly reachable here and covered below (naturalWidth is the proof the bytes decoded).
 *
 * Not covered here, on purpose: the too-large and binary-non-image states (they would need a
 * >512 kB / NUL-byte fixture commit for one CenteredState each — pinned in
 * task-files.test.tsx and git-changes.test.ts instead), and the no-worktree 409 (a dry run
 * always has a worktree; unit-tested).
 */

const artifactsDir = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e')
const sessionId = `e2e-files-${process.pid}`

// 1×1 transparent PNG — real bytes so the <img> decode is a real test.
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

let browser: AgentBrowser
let server: ChildProcess
let dataRoot: string
let baseUrl: string
let bootProject: string

/** A flat route target under this server's own project prefix (multi-project spec, step 3.2):
 *  every project link is scoped. */
const scoped = (path: string) => `/p/${bootProject}${path}`

let runId: string

beforeAll(async () => {
  dataRoot = mkdtempSync(join(tmpdir(), 'cezar-e2e-files-'))
  const git = (...args: string[]) => execFileSync('git', ['-C', dataRoot, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  writeFileSync(join(dataRoot, 'README.md'), '# files-tab e2e fixture repo\n', 'utf8')
  mkdirSync(join(dataRoot, 'src'))
  writeFileSync(join(dataRoot, 'src', 'hello.ts'), "export const greeting = 'hello from the files tab'\n", 'utf8')
  writeFileSync(join(dataRoot, 'logo.png'), PNG)
  // Taller than the side pane and its tree (hearsay-tools/squawk#4729): both scroll.
  writeFileSync(join(dataRoot, 'src', 'long.ts'), Array.from({ length: 300 }, (_, n) => `export const longLine${n} = ${n}`).join('\n') + '\n', 'utf8')
  mkdirSync(join(dataRoot, 'many'))
  for (let n = 0; n < 60; n += 1) writeFileSync(join(dataRoot, 'many', `file-${String(n).padStart(2, '0')}.txt`), `file ${n}\n`, 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')

  server = spawnFixtureServer([squawkCli, 'serve', '--repo', dataRoot, '--port', '0', '--no-open'],
    // HSQ_REVIEW_GATE=1 because this spec is ABOUT the gate: it is opt-in (#489, default OFF),
    // so pinning it here is what makes the parked-at-review fixture reproducible instead of
    // depending on whatever the operator happens to export.
    { env: fixtureServeEnv(dataRoot, { HSQ_REVIEW_GATE: '1' }), stdio: 'ignore' },
  )
  baseUrl = await waitForFixtureServer(server)
  bootProject = await bootProjectId(baseUrl)

  const created = (await (
    await fetch(`${baseUrl}/api/v1/runs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ task: `Improve the project notes. [Review ADR](${join(dataRoot, 'README.md')}#files-tab-e2e-fixture-repo)`, workflow: 'quick-task' }),
    })
  ).json()) as { id: string }
  runId = created.id

  // Park the run at review — the worktree then holds the fixture tree plus the mock's edit.
  await waitForStatus(baseUrl, runId, ['waiting'])
  await fetch(`${baseUrl}/api/v1/runs/${runId}/finish`, { method: 'POST' })
  const parked = await waitForStatus(baseUrl, runId, ['review', 'done'])
  if (parked !== 'review') throw new Error('cezar e2e: the dry run settled as done — no worktree to browse?')

  browser = AgentBrowser.open(sessionId)
  browser.setViewport(1440, 900)
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (dataRoot) rmSync(dataRoot, { recursive: true, force: true })
})

const transcriptLink = '[data-slot="user-bubble"] a[data-streamdown="link"]'

// #664: programmatic scroll leaves follow-tail armed, so a resize can invalidate
// the native click's coordinates. Scroll upward as a reader before resolving the link.
// Failure trace and controlled resize reproduction:
// https://github.com/hearsay-tools/cezarion/issues/664#issuecomment-5873034765
async function scrollToTranscriptLink() {
  const scroller = waitForSettledSample<{ x: number; y: number; height: number }>(browser, `(() => {
    const transcript = document.querySelector('[data-slot="thread-transcript"]') ?? document.querySelector('[data-slot="main"]');
    if (!transcript || !document.querySelector(${JSON.stringify(transcriptLink)})) return null;
    const rect = transcript.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, height: transcript.scrollHeight };
  })()`)
  browser.evaluate(`window.__fileLinkWheel = null; window.addEventListener('wheel', event => {
    const transcript = document.querySelector('[data-slot="thread-transcript"]') ?? document.querySelector('[data-slot="main"]');
    window.__fileLinkWheel = {
      trusted: event.isTrusted,
      inMain: transcript.contains(event.target),
      deltaY: event.deltaY,
    };
  }, { once: true, capture: true })`)
  await browser.wheelAt(scroller.x, scroller.y, -scroller.height)
  const wheel = browser.waitForValue<{ trusted: boolean; inMain: boolean; deltaY: number }>('window.__fileLinkWheel')
  expect(wheel.trusted).toBe(true)
  expect(wheel.inMain).toBe(true)
  expect(wheel.deltaY).toBeLessThan(0)
  browser.evaluate(`document.querySelector(${JSON.stringify(transcriptLink)}).scrollIntoView({ block: 'center', behavior: 'instant' })`)
  return waitForTranscriptLink()
}

function waitForTranscriptLink() {
  return browser.waitForStable<{ x: number; y: number; top: number } | null>(`(() => {
    const link = document.querySelector(${JSON.stringify(transcriptLink)});
    const transcript = document.querySelector('[data-slot="thread-transcript"]') ?? document.querySelector('[data-slot="main"]');
    if (!link || !transcript) return null;
    const rect = link.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(x, y);
    return rect.width > 0 && rect.height > 0 && hit && link.contains(hit)
      ? { x, y, top: transcript.scrollTop } : null;
  })()`, { holdMs: 150 })!
}

describe('the Files tab against a live dry-run worktree', () => {
  it('deep-linking /tasks/:id/files renders the root listing and the select-a-file prompt', () => {
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/files`)}`)
    browser.waitForFunction(`document.querySelector('[data-slot="files-tree"]') !== null`)

    expect(
      browser.evaluate(
        `document.querySelector('[data-slot="run-tabs"] a[aria-current="page"]').textContent`,
      ),
    ).toBe('Files')
    // The real worktree root: the committed fixture files plus the src dir.
    expect(browser.count('[data-slot="files-file"][data-path="README.md"]')).toBe(1)
    expect(browser.count('[data-slot="files-file"][data-path="logo.png"]')).toBe(1)
    expect(browser.count('[data-slot="files-dir"][data-path="src"]')).toBe(1)
    // Nothing selected yet — the pane is honest about it.
    expect(browser.text('[data-slot="file-preview"]')).toContain('Select a file')
  })

  it('a directory expands lazily and its TypeScript file previews with Shiki tokens', () => {
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/files`)}`)
    browser.waitForFunction(`document.querySelector('[data-slot="files-dir"][data-path="src"]') !== null`)
    // src starts closed — its listing is a second request the click triggers.
    expect(
      browser.evaluate(`document.querySelector('[data-slot="files-dir"][data-path="src"]').dataset.state`),
    ).toBe('closed')
    browser.click('[data-slot="files-dir"][data-path="src"]')
    browser.waitForFunction(`document.querySelector('[data-slot="files-file"][data-path="src/hello.ts"]') !== null`)

    browser.click('[data-slot="files-file"][data-path="src/hello.ts"]')
    browser.waitForFunction(`document.querySelector('[data-slot="file-preview-code"]') !== null`)
    expect(
      browser.evaluate(`document.querySelector('[data-slot="file-preview-code"]').dataset.lang`),
    ).toBe('typescript')
    expect(browser.text('[data-slot="file-preview-code"]')).toContain(
      "export const greeting = 'hello from the files tab'",
    )
    // Highlighted for real: the singleton's grammar chunk loads, then tokens carry --syn-* colors.
    browser.waitForFunction(
      `[...document.querySelectorAll('[data-slot="file-preview-code"] span[style]')]
        .some((el) => (el.getAttribute('style') ?? '').includes('var(--syn'))`,
    )
    // The header names the file; the selected row is marked.
    expect(browser.text('[data-slot="file-preview-head"]')).toContain('src/hello.ts')
    expect(browser.count('[data-slot="files-file"][aria-current="true"]')).toBe(1)

    browser.screenshot(`${artifactsDir}/files-desktop.png`)
  })

  it('an image previews inline — the raw=1 bytes really decode', () => {
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/files`)}`)
    browser.click('[data-slot="files-dir"][data-path="src"]')
    browser.waitForFunction(`document.querySelector('[data-slot="files-file"][data-path="src/hello.ts"]') !== null`)
    browser.click('[data-slot="files-file"][data-path="src/hello.ts"]')
    browser.waitForFunction(`document.querySelector('[data-slot="file-preview-code"]') !== null`)
    browser.click('[data-slot="files-file"][data-path="logo.png"]')
    browser.waitForFunction(`document.querySelector('[data-slot="file-preview-image"]') !== null`)
    expect(
      browser.evaluate(`document.querySelector('[data-slot="file-preview-image"]').getAttribute('src')`),
    ).toBe(`/api/v1/p/${bootProject}/runs/${runId}/file-link?path=logo.png&raw=1`)
    // naturalWidth is only non-zero once the browser has fetched AND decoded the bytes.
    browser.waitForFunction(
      `document.querySelector('[data-slot="file-preview-image"]').naturalWidth === 1`,
    )
    browser.screenshot(`${artifactsDir}/files-image.png`)
    browser.evaluate('history.back()')
    browser.waitForFunction(`document.querySelector('[data-slot="file-preview-code"]')?.textContent.includes('hello from the files tab')`)
    expect(browser.evaluate(`document.querySelector('input[aria-label="File path in the worktree"]').value`)).toBe('src/hello.ts')
    browser.evaluate('history.forward()')
    browser.waitForFunction(`document.querySelector('[data-slot="file-preview-image"]')?.naturalWidth === 1`)
  })

  it('follows a transcript file link into a bookmarkable Markdown preview', async () => {
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}`)}`)
    await scrollToTranscriptLink()
    browser.click(transcriptLink)
    searchShown(browser, search => new URLSearchParams(search).has('path'))
    pathShown(browser, scoped(`/tasks/${runId}/files`))
    const url = browser.evaluate('location.href') as string
    expect(url).toContain('#files-tab-e2e-fixture-repo')
    const text = browser.waitForValue(`document.querySelector('[data-slot="file-preview"]')?.textContent`, value => typeof value === 'string' && value.includes('files-tab e2e fixture repo'))
    expect(text).toContain('files-tab e2e fixture repo')
    browser.goto(url)
    browser.waitForFunction(`document.querySelector('[data-slot="file-preview"]')?.textContent.includes('files-tab e2e fixture repo')`)
  })

  it('opens an external CLI-published snapshot after its source is removed, in both themes on mobile', () => {
    const outside = mkdtempSync(join(tmpdir(), 'cezar-e2e-published-'))
    try {
      const source = join(outside, 'decision.md')
      writeFileSync(source, '# Published ADR\n\nSnapshot survives source removal.\n![blocked](https://example.invalid/tracker.png)\n')
      const artifact = JSON.parse(execFileSync(process.execPath, [squawkCli, 'artifact', 'publish', source], {
        env: { ...fixtureServeEnv(dataRoot), HSQ_PROJECT_ID: bootProject, HSQ_TASK_ID: runId, HSQ_ARTIFACTS_DIR: join(projectPaths(dataRoot).write, 'runs', `${runId}-artifacts`) }, encoding: 'utf8',
      })) as { id: string; link: string }
      rmSync(outside, { recursive: true, force: true })
      browser.setViewport(360, 640)
      for (const theme of ['light', 'dark']) {
        browser.goto(`${baseUrl}${artifact.link}`)
        browser.waitForFunction(`document.querySelector('[data-slot="file-preview"]')?.textContent.includes('Snapshot survives source removal.')`)
        browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'}); document.documentElement.classList.toggle('dark', ${theme === 'dark'})`)
        const evidence = waitForSettledSample(browser, `(() => { const pane = document.querySelector('[data-slot="file-preview"]'); if (!pane) return null; pane.scrollIntoView({ block: 'start' }); return { text: pane.textContent, images: pane.querySelectorAll('img').length, overflow: document.documentElement.scrollWidth > innerWidth, download: pane.querySelector('a[href$="/download"]')?.getAttribute('href') } })()`)
        expect(evidence).toMatchObject({ images: 0, overflow: false, download: `/api/v1/p/${bootProject}/runs/${runId}/artifacts/${artifact.id}/download` })
        browser.screenshot(`${artifactsDir}/published-${theme}-360.png`)
      }
      focusWithKeyboard(browser, '[data-slot="file-preview"] button')
      browser.press('Enter')
      browser.waitForFunction(`document.querySelector('[data-slot="file-preview-code"]')?.textContent.includes('# Published ADR')`)
      browser.press('Enter')
      browser.waitForFunction(`document.querySelector('[data-slot="file-preview"] h1')?.textContent === 'Published ADR'`)
    } finally {
      rmSync(outside, { recursive: true, force: true })
      browser.setViewport(1440, 900)
    }
  })

  // hearsay-tools/squawk#4729: beside Session the pane scrolls on its own (`data-scroll-root`), the
  // shell's main does not, and the Files scroll memory reads the pane as it reads the main.
  it('in the side pane: the pane scrolls while the main does not, the tree stays in view, and Back restores both offsets', () => {
    const PANE = `document.querySelector('aside[data-slot="preview-pane"] [data-slot="side-pane"][data-tab="files"]')`
    const TREE = `(${PANE}).querySelector('[data-slot="files-tree-pane"]')`
    const MAIN = `document.querySelector('[data-slot="main"]')`
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/files`)}`)
    browser.evaluate(`localStorage.setItem('cez-side-pane', 'on')`)
    try {
      browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/files`)}`)
      browser.waitForFunction(`(${PANE})?.querySelector('[data-slot="files-dir"][data-path="many"]') != null`)
      // One folder at a time: an open folder's listing moves the rows below it.
      browser.click('[data-slot="side-pane"] [data-slot="files-dir"][data-path="src"]')
      browser.waitForFunction(`(${PANE}).querySelector('[data-slot="files-file"][data-path="src/long.ts"]') != null`)
      browser.click('[data-slot="side-pane"] [data-slot="files-dir"][data-path="many"]')
      browser.waitForFunction(`(${PANE}).querySelector('[data-slot="files-file"][data-path="many/file-59.txt"]') != null`)
      browser.evaluate(`(${PANE}).querySelector('[data-slot="files-file"][data-path="src/long.ts"]').click()`)
      browser.waitForFunction(`(${PANE}).querySelector('[data-slot="file-preview-code"]')?.textContent.includes('longLine299') ?? false`)

      browser.waitForFunction(`(() => {
        const pane = ${PANE}, tree = ${TREE}
        if (Math.abs(tree.scrollTop - 120) > 1) { tree.scrollTop = 120; tree.dispatchEvent(new Event('scroll')); return false }
        if (Math.abs(pane.scrollTop - 900) > 1) { pane.scrollTop = 900; pane.dispatchEvent(new Event('scroll')); return false }
        return true
      })()`)
      const view = browser.waitForStable<{ treeTop: number; treeInPane: boolean; main: number; mainOverflowY: string }>(`(() => {
        const pane = (${PANE}).getBoundingClientRect(), tree = (${TREE}).getBoundingClientRect()
        return { treeTop: Math.round(tree.top - pane.top), treeInPane: tree.bottom <= pane.bottom + 1, main: ${MAIN}.scrollTop, mainOverflowY: getComputedStyle(${MAIN}).overflowY }
      })()`, { holdMs: 200 })
      // At 1440px the pane is narrower than 900px, so the tree stacks above the preview and stays
      // pinned to the pane's top while the preview scrolls under it.
      expect(view).toEqual({ treeTop: 0, treeInPane: true, main: 0, mainOverflowY: 'hidden' })

      // A file pick pushes history; Back reopens the previous file at both offsets.
      browser.evaluate(`(${TREE}).querySelector('[data-slot="files-file"][data-path="README.md"]').click()`)
      searchShown(browser, '?path=README.md')
      browser.evaluate('history.back()')
      browser.waitForFunction(`location.search === '?path=src%2Flong.ts' && ((${PANE})?.querySelector('[data-slot="file-preview-code"]')?.textContent.includes('longLine299') ?? false)`)
      const restored = browser.waitForStable<{ tree: number; pane: number }>(`(() => ({ tree: Math.round((${TREE}).scrollTop), pane: Math.round((${PANE}).scrollTop) }))()`, { holdMs: 200, matcher: (value) => value.pane > 0 })
      expect(restored).toEqual({ tree: 120, pane: 900 })
    } finally {
      browser.evaluate(`localStorage.removeItem('cez-side-pane')`)
    }
  })

  it('below md the columns stack, the tree stays open until a pick folds it, and nothing overflows sideways', () => {
    browser.setViewport(390, 844)
    browser.goto(`${baseUrl}${scoped(`/tasks/${runId}/files`)}`)
    browser.waitForFunction(`document.querySelector('[data-slot="files-tree"]') !== null`)

    // With no file open the tree stays visible on phones — it is the only navigation.
    expect(
      waitForSettledSample(browser,
        `document.querySelector('[data-slot="files-tree"]').offsetParent !== null`,
      ),
    ).toBe(true)
    expect(waitForSettledSample(browser, `document.documentElement.scrollWidth <= window.innerWidth`)).toBe(true)

    browser.screenshot(`${artifactsDir}/files-mobile.png`)

    // A pick folds the tree into a 44px bar that names the file, above the preview
    // (hearsay-tools/squawk#4852); a tap opens the tree again.
    browser.click('[data-slot="files-file"][data-path="README.md"]')
    browser.waitForFunction(`document.querySelector('[data-slot="file-preview-head"]')?.textContent.includes('README.md') ?? false`)
    expect(
      waitForSettledSample(browser,
        `(() => { const bar = document.querySelector('[data-slot="files-tree-toggle"]'); const tree = document.querySelector('[data-slot="files-tree"]'); const preview = document.querySelector('[data-slot="file-preview-head"]'); const box = bar.getBoundingClientRect(); return bar.checkVisibility() && box.height >= 44 && box.right <= innerWidth && box.bottom <= preview.getBoundingClientRect().top && preview.getBoundingClientRect().top < innerHeight && bar.getAttribute('aria-expanded') === 'false' && bar.textContent.includes('README.md') && !tree.checkVisibility() })()`,
      ),
    ).toBe(true)
    browser.click('[data-slot="files-tree-toggle"]')
    browser.waitForFunction(`document.querySelector('[data-slot="files-tree"]').checkVisibility()`)
    browser.setViewport(1440, 900)
  })
})
