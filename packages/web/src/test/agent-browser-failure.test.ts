// @vitest-environment node
import { chmodSync, existsSync, mkdirSync, mkdtempDisposableSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  AgentBrowser,
  configureFailureCapture,
  beginFailureSpec,
  beginFailureTest,
  lastAttachedBrowser,
} from '../../e2e/agent-browser'
import { networkEvidence } from '../../e2e/failure-network'

/**
 * A stand-in `agent-browser` that records every invocation, fails `wait`, and answers the
 * capture commands the way the real CLI does: `screenshot` writes a file at the path it was
 * given, `snapshot -i` returns a tree, `eval` returns the probe object. Only the seam runs, so
 * what these pin is the capture sequence a failed wait triggers (#408) — the evidence every red
 * shard used to leave behind as nothing but `Wait timed out after 25000ms`.
 */
function fakeBrowser(pageScript?: string, evalError = false, page: object = { url: 'http://fake/p/x', target: { count: 0 } }) {
  const dir = mkdtempSync(join(tmpdir(), 'cez-fake-agent-browser-failure-'))
  const log = join(dir, 'calls.ndjson')
  const script = join(dir, 'fake.mjs')
  writeFileSync(script, `
    import { appendFileSync, writeFileSync } from 'node:fs'
    ${pageScript ? `import { JSDOM } from ${JSON.stringify(import.meta.resolve('jsdom'))}` : ''}
    const rawArgs = process.argv.slice(2)
    // Every attached session launches with Chrome flags; the log keeps the command alone.
    const args = rawArgs[0] === '--args' ? rawArgs.slice(2) : rawArgs
    appendFileSync(process.env.FAKE_LOG, JSON.stringify(args) + '\\n')
    const command = args[2]
    if (command === 'wait') {
      process.stdout.write(JSON.stringify({ success: false, error: 'Wait timed out after 25000ms' }))
    } else if (command === 'screenshot') {
      writeFileSync(args[3], 'PNG')
      process.stdout.write(JSON.stringify({ success: true, data: { path: args[3] } }))
    } else if (command === 'snapshot') {
      process.stdout.write(JSON.stringify({ success: true, data: { snapshot: '- button "Tools"' } }))
    } else if (command === 'eval' && ${evalError}) {
      process.stdout.write(JSON.stringify({ success: false, error: 'tab closed' }))
    } else if (command === 'eval') {
      process.stdout.write(JSON.stringify({ success: true, data: { result: ${pageScript ? `(() => { const dom = new JSDOM('<body><div id=clip style="overflow-x:hidden;overflow-y:visible"><span class=target></span><span class=target></span></div></body>', { url: 'http://fake/p/x', runScripts: 'outside-only' }); dom.window.eval(${JSON.stringify(pageScript)}); return dom.window.eval(args[3]); })()` : JSON.stringify(page)} } }))
    } else if (command === 'network') {
      process.stdout.write(JSON.stringify({ success: true, data: { requests: [
        { url: 'http://127.0.0.1:1/old', method: 'GET', resourceType: 'Fetch', timestamp: 999 },
        { url: 'http://127.0.0.1:1/api/v1/projects', method: 'GET', resourceType: 'Fetch', timestamp: 1001 },
        { url: 'http://127.0.0.1:1/api/v1/health', method: 'GET', resourceType: 'Fetch', timestamp: 1002, status: 200 },
      ] } }))
    } else if (command === 'get') {
      process.stdout.write(JSON.stringify({ success: true, data: { url: 'http://fake/p/x' } }))
    } else {
      process.stdout.write(JSON.stringify({ success: true, data: {} }))
    }
  `)
  const bin = join(dir, 'agent-browser')
  writeFileSync(bin, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`)
  chmodSync(bin, 0o755)
  const failures = join(dir, 'failures')
  configureFailureCapture({ root: failures })
  beginFailureTest({ spec: 'quick-list', test: 'pencil shows on hover' })
  const browser = AgentBrowser.attach(
    { installed: true, command: bin, version: 'fake', notes: '', runtimeEnv: { FAKE_LOG: log } },
    'failure-test',
  )
  /** Each invocation's command, with the `--session <id>` prefix and `--json` suffix stripped. */
  const commands = () =>
    readFileSync(log, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as string[]).slice(2, -1))
  return { browser, commands, failures, dispose: () => rmSync(dir, { recursive: true, force: true }) }
}

const fakes: Array<{ browser: AgentBrowser; dispose: () => void }> = []
beforeEach(() => {
  vi.stubEnv('AGENT_BROWSER_ARGS', '')
  vi.stubEnv('AGENT_BROWSER_CONFIG', undefined)
})
afterEach(() => {
  // Close before disposing: a seam left open stays on the attached stack and would be what the
  // next test's `lastAttachedBrowser()` finds.
  for (const fake of fakes.splice(0)) {
    fake.browser.close()
    fake.dispose()
  }
  configureFailureCapture({ root: undefined, spec: undefined, test: undefined })
  vi.unstubAllEnvs()
})
function open(...options: Parameters<typeof fakeBrowser>) {
  const fake = fakeBrowser(...options)
  fakes.push(fake)
  return fake
}

function bundleFrom(error: unknown): string {
  const match = /\(failure bundle: (.+)\)$/.exec(String((error as Error).message))
  if (!match?.[1]) throw new Error(`no bundle in: ${String((error as Error).message)}`)
  return match[1]
}

describe('AgentBrowser failure bundles (#408)', () => {
  it('a page of a local server gets network.json: its unanswered requests and both reads', () => {
    // Port 1 refuses: the server read is recorded as an error, never thrown over the failure.
    const { browser } = open(undefined, false, { url: 'http://127.0.0.1:1/p/x', timeOrigin: 1000 })
    const bundle = browser.captureTestFailure([new Error('still loading')])!
    expect(readdirSync(bundle)).toContain('network.json')
    const network = JSON.parse(readFileSync(join(bundle, 'network.json'), 'utf8'))
    // Not the earlier document's request, and not the answered one.
    expect(network.unanswered).toEqual([{ method: 'GET', url: 'http://127.0.0.1:1/api/v1/projects', type: 'Fetch', ageMs: expect.any(Number) }])
    expect(network.server).toEqual(['/api/v1/projects', '/api/v1/health'].map(path => ({ path, at: expect.any(Number), error: expect.any(String), ms: expect.any(Number) })))
    expect(network.page).toBeDefined()
    expect(JSON.parse(readFileSync(join(bundle, 'probe.json'), 'utf8')).captureErrors).toBeUndefined()
  })

  it('network evidence reports each server answer, and a browser that fails to answer as an error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-network-evidence-'))
    const hits = join(dir, 'hits')
    // Its own process: the read blocks this one.
    const server = spawn(process.execPath, ['-e', `
      const server = require('node:http').createServer((req, res) => { require('node:fs').appendFileSync(process.argv[1], req.url + '\\n'); res.statusCode = req.url.endsWith('/health') ? 503 : 200; res.end('{}') })
      server.listen(0, '127.0.0.1', () => console.log(server.address().port))
    `, hits], { stdio: ['ignore', 'pipe', 'inherit'] })
    try {
      const [port] = await once(server.stdout, 'data')
      const fail = () => { throw new Error('tab closed') }
      const page = { url: `http://127.0.0.1:${String(port).trim()}/p/x`, timeOrigin: 0 }
      expect(networkEvidence(page, { requests: fail, evaluate: fail })).toEqual({
        unanswered: { error: expect.stringContaining('tab closed') },
        server: [{ path: '/api/v1/projects', at: expect.any(Number), status: 200, ms: expect.any(Number) }, { path: '/api/v1/health', at: expect.any(Number), status: 503, ms: expect.any(Number) }],
        page: { error: expect.stringContaining('tab closed') },
      })
      // The page's reads start before the server's and are collected after them. The log is read
      // first, so it never lists them.
      const steps: string[] = []
      const served = () => readFileSync(hits, 'utf8').split('\n').filter(Boolean).length
      const before = served()
      const evidence = networkEvidence(page, {
        requests: () => { steps.push('requests'); return [] },
        evaluate: () => { steps.push(`evaluate after ${served() - before} server reads`); return 'page answers' },
      })
      expect(steps).toEqual(['requests', 'evaluate after 0 server reads', 'evaluate after 2 server reads'])
      expect(evidence?.page).toBe('page answers')
    } finally {
      server.kill()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['about:blank', 'https://example.test/', ''])('asks nothing for %j, which no local server serves', (url) => {
    const ask = vi.fn()
    expect(networkEvidence({ url, timeOrigin: 0 }, { requests: ask, evaluate: ask })).toBeUndefined()
    expect(ask).not.toHaveBeenCalled()
  })

  it('a selected spec starts clean while unselected evidence and same-run captures survive', () => {
    const { browser, failures } = open()
    for (const spec of ['quick-list', 'unselected']) {
      mkdirSync(join(failures, spec), { recursive: true })
      writeFileSync(join(failures, spec, 'old-evidence'), 'previous revision')
    }
    beginFailureSpec('quick-list')
    expect(existsSync(join(failures, 'quick-list', 'old-evidence'))).toBe(false)
    expect(readFileSync(join(failures, 'unselected', 'old-evidence'), 'utf8')).toBe('previous revision')
    const name = { spec: 'quick-list', test: 'retries' }
    beginFailureTest(name)
    const first = browser.captureTestFailure([new Error('first attempt')])!
    beginFailureTest(name) // A retry has the same test name, but owns a fresh capture.
    const retry = browser.captureTestFailure([new Error('retry')])!
    expect(retry).not.toBeNull()
    expect(readdirSync(join(failures, 'quick-list')).sort()).toEqual(['retries-1', 'retries-2'])
    expect(readFileSync(join(first, 'probe.json'), 'utf8')).toContain('first attempt')
    expect(readFileSync(join(retry, 'probe.json'), 'utf8')).toContain('retry')
  })

  it('cleanup failure stops setup instead of mixing revisions', () => {
    if (process.getuid?.() === 0) return // root bypasses filesystem permissions
    const { failures } = open()
    const specDir = join(failures, 'quick-list')
    mkdirSync(specDir, { recursive: true })
    writeFileSync(join(specDir, 'old-evidence'), 'previous revision')
    chmodSync(specDir, 0o555)
    try {
      expect(() => beginFailureSpec('quick-list')).toThrow(/EACCES/)
    } finally {
      chmodSync(specDir, 0o755)
    }
  })

  it('an assertion bundle retains measured layouts and clears them on a same-name retry', () => {
    const { browser } = open(`
      document.body.insertAdjacentHTML('beforeend', '<div id=yclip style="overflow-y:clip"><span id=y></span></div>');
      for (const el of document.querySelectorAll('#clip, .target, #yclip, #y')) {
        el.getBoundingClientRect = () => ({ x: 10, y: 20, left: 10, top: 20, right: 110, bottom: 50, width: 100, height: 30 });
        Object.defineProperties(el, { scrollWidth: { value: 120 }, clientWidth: { value: 100 }, scrollHeight: { value: 30 }, clientHeight: { value: 30 } });
      }
    `)
    const name = { spec: 'quick-list', test: 'geometry' }
    beginFailureTest(name)
    browser.recordLayout('folded', { meta: '.target', vertical: '#y', absent: '.absent', invalid: '[' })
    browser.recordLayout('expanded', { card: '#clip' })
    // A plain assertion throws after measuring. Capture must persist the earlier samples.
    let assertion: unknown
    try { expect('clipped').toBe('whole') } catch (error) { assertion = error }
    const bundle = browser.captureTestFailure([assertion])!
    const layout = JSON.parse(readFileSync(join(bundle, 'layout.json'), 'utf8'))
    expect(layout.map((sample: { label: string }) => sample.label)).toEqual(['folded', 'expanded'])
    expect(layout[0]).toMatchObject({
      label: 'folded', page: { url: 'http://fake/p/x', viewport: { width: 1024, height: 768 },
        selectors: {
          meta: { selector: '.target', count: 2, matches: [expect.objectContaining({
            rect: { x: 10, y: 20, left: 10, top: 20, right: 110, bottom: 50, width: 100, height: 30 },
            scrollWidth: 120, clientWidth: 100, scrollHeight: 30, clientHeight: 30,
            clippingAncestor: { path: 'div#clip', axes: ['x'], rect: expect.objectContaining({ width: 100 }) },
          }), expect.any(Object)] },
          vertical: { count: 1, matches: [expect.objectContaining({ clippingAncestor: { path: 'div#yclip', axes: ['y'], rect: expect.objectContaining({ height: 30 }) } })] },
          absent: { count: 0, matches: [] }, invalid: { error: expect.any(String) },
        } },
    })
    expect(layout[1].page.selectors.card.matches[0].clippingAncestor).toBeNull()
    expect(readFileSync(join(bundle, 'probe.json'), 'utf8')).toContain('clipped')
    beginFailureTest(name)
    const retry = browser.captureTestFailure([new Error('retry')])!
    expect(existsSync(join(retry, 'layout.json'))).toBe(false)
  }, 30_000) // bound: several real Node processes import jsdom and execute the page probes.

  it('a test that watches a live topic gets live-topics.json; the next test starts without the watch', () => {
    const { browser, commands, failures } = open()
    const trace = join(failures, '..', 'live-trace.ndjson')
    writeFileSync(`${trace}.1`, [
      { seq: 1, event: 'attach', topic: 'home:recovery', client: 1 },
      { seq: 2, event: 'attach', topic: 'health', client: 1 },
      { seq: 5, event: 'dropped', count: 3 },
    ].map(line => JSON.stringify(line)).join('\n') + '\n')
    writeFileSync(trace, [
      { seq: 4, event: 'snapshot-sent', topic: 'home:recovery', client: 1 },
      { seq: 3, event: 'publish', topic: 'home:recovery', sent: [], held: [1] },
    ].map(line => JSON.stringify(line)).join('\n') + '\n{"seq":6,"topic":"home:rec')
    // Port 1 refuses: the REST read is recorded as an error, never thrown over the failure.
    const restUrl = 'http://127.0.0.1:1/api/v1/home/recovery'
    browser.watchLiveTopic({ topic: 'home:recovery', restUrl, traceFile: trace })
    const bundle = browser.captureTestFailure([new Error('banner never showed')])!
    const [evidence] = JSON.parse(readFileSync(join(bundle, 'live-topics.json'), 'utf8')) as Array<Record<string, unknown>>
    expect(evidence).toMatchObject({ topic: 'home:recovery', restUrl, rest: { error: expect.any(String) }, page: expect.any(Object) })
    // A `dropped` line has no topic: it shows every topic that lines may be missing.
    expect((evidence!.trace as { lines: Array<{ seq: number }> }).lines.map(line => line.seq)).toEqual([1, 3, 4, 5])
    expect(commands().some(command => command[0] === 'eval' && command[1]!.includes(JSON.stringify(restUrl)))).toBe(true)
    expect(JSON.parse(readFileSync(join(bundle, 'probe.json'), 'utf8')).error).toContain('banner never showed')

    beginFailureTest({ spec: 'quick-list', test: 'next test' })
    const next = browser.captureTestFailure([new Error('unrelated')])!
    expect(existsSync(join(next, 'live-topics.json'))).toBe(false)
  })

  it('an unreadable trace is recorded for its topic and keeps the other evidence', () => {
    const { browser, failures } = open()
    mkdirSync(join(failures, 'trace-dir'), { recursive: true })
    browser.watchLiveTopic({ topic: 'health', restUrl: 'http://127.0.0.1:1/api/v1/health', traceFile: join(failures, 'trace-dir') })
    const bundle = browser.captureTestFailure([new Error('x')])!
    const [evidence] = JSON.parse(readFileSync(join(bundle, 'live-topics.json'), 'utf8')) as Array<{ trace: { error: string }; rest: unknown; page: unknown }>
    expect(evidence!.trace.error).toMatch(/EISDIR/)
    expect(evidence!.rest).toBeDefined()
    expect(evidence!.page).toBeDefined()
  })

  it('a watched topic without a trace file says the server ran without the trace', () => {
    const { browser, failures } = open()
    browser.watchLiveTopic({ topic: 'health', restUrl: 'http://127.0.0.1:1/api/v1/health', traceFile: join(failures, 'none.ndjson') })
    const bundle = browser.captureTestFailure([new Error('x')])!
    const [evidence] = JSON.parse(readFileSync(join(bundle, 'live-topics.json'), 'utf8')) as Array<{ trace: { error: string } }>
    expect(evidence!.trace.error).toMatch(/without HSQ_LIVE_TRACE/)
  })

  it('a failed layout read is evidence and never replaces the original assertion', () => {
    const { browser } = open(undefined, true)
    beginFailureTest({ spec: 'quick-list', test: 'closed page' })
    expect(() => browser.recordLayout('expanded', { meta: '.target' })).not.toThrow()
    const bundle = browser.captureTestFailure([new Error('original assertion')])!
    const layout = JSON.parse(readFileSync(join(bundle, 'layout.json'), 'utf8'))
    expect(layout).toEqual([expect.objectContaining({ label: 'expanded', error: expect.stringContaining('tab closed') })])
    const probe = JSON.parse(readFileSync(join(bundle, 'probe.json'), 'utf8'))
    expect(probe.error).toContain('original assertion')
    expect(probe.captureErrors).toEqual([expect.stringContaining('tab closed')])
  })

  it('a timed-out click target captures screenshot, snapshot and probe, then names the bundle', () => {
    const { browser, commands, failures } = open()
    let error: unknown
    try {
      browser.click('[data-slot="never"]')
    } catch (caught) {
      error = caught
    }
    expect(String((error as Error).message)).toMatch(/click target never appeared: \[data-slot="never"\]/)
    const bundle = bundleFrom(error)
    expect(bundle.startsWith(join(failures, 'quick-list', 'pencil-shows-on-hover-1'))).toBe(true)

    expect(commands().map(([action, ...rest]) => (action === 'screenshot' ? [action] : [action, ...rest]))).toEqual([
      ['wait', '[data-slot="never"]'],
      ['screenshot'],
      ['snapshot', '-i'],
      ['eval', expect.stringContaining('[data-slot=\\"never\\"]')],
    ])
    expect(readdirSync(bundle).sort()).toEqual(['probe.json', 'screenshot.png', 'snapshot.txt'])
    expect(readFileSync(join(bundle, 'screenshot.png'), 'utf8')).toBe('PNG')
    expect(readFileSync(join(bundle, 'snapshot.txt'), 'utf8')).toBe('- button "Tools"')
    const probe = JSON.parse(readFileSync(join(bundle, 'probe.json'), 'utf8')) as Record<string, unknown>
    expect(probe).toMatchObject({
      kind: 'wait-selector',
      action: 'click',
      selector: '[data-slot="never"]',
      spec: 'quick-list',
      test: 'pencil shows on hover',
      error: expect.stringContaining('Wait timed out after 25000ms'),
      page: { url: 'http://fake/p/x', target: { count: 0 } },
    })
  })

  it('a timed-out waitForFunction records the predicate without re-running it', () => {
    const { browser, commands } = open()
    let error: unknown
    try {
      browser.waitForFunction('document.querySelector("button").click()')
    } catch (caught) {
      error = caught
    }
    const bundle = bundleFrom(error)
    const probe = JSON.parse(readFileSync(join(bundle, 'probe.json'), 'utf8')) as Record<string, unknown>
    expect(probe).toMatchObject({ kind: 'wait-fn', predicate: 'document.querySelector("button").click()' })
    // A predicate can carry a side effect (thread-scroll clicks inside one), so the probe's
    // `eval` must not contain it: the capture reads the page, it never drives it.
    const probeEval = commands().find(([action]) => action === 'eval')
    expect(probeEval?.[1]).not.toContain('.click()')
    expect(probeEval?.[1]).not.toContain('eval(')
  })

  it('a bundle that cannot be created still surfaces the wait error', () => {
    if (process.getuid?.() === 0) return // root ignores directory modes; nothing to prove here
    const { browser, failures } = open()
    const specDir = join(failures, 'quick-list')
    mkdirSync(specDir, { recursive: true })
    chmodSync(specDir, 0o555)
    try {
      expect(() => browser.waitForFunction('false')).toThrow(
        /predicate never became truthy: false \(failure bundle: <none: .*EACCES/,
      )
    } finally {
      chmodSync(specDir, 0o755)
    }
  })

  it('a second capture in the same test gets the next bundle number', () => {
    const { browser, failures } = open()
    const bundles: string[] = []
    for (let i = 0; i < 2; i += 1) {
      try {
        browser.waitForFunction('false')
      } catch (caught) {
        bundles.push(bundleFrom(caught))
      }
    }
    expect(bundles.map((b) => b.slice(failures.length))).toEqual([
      join('/quick-list', 'pencil-shows-on-hover-1'),
      join('/quick-list', 'pencil-shows-on-hover-2'),
    ])
  })

  it('captureTestFailure writes a bundle for an expect failure, once per test', () => {
    const { browser, commands, failures } = open()
    const first = browser.captureTestFailure([new Error('expected 1 to be 2')])
    expect(first).toBe(join(failures, 'quick-list', 'pencil-shows-on-hover-1'))
    expect(existsSync(join(first as string, 'screenshot.png'))).toBe(true)
    const probe = JSON.parse(readFileSync(join(first as string, 'probe.json'), 'utf8')) as Record<string, unknown>
    expect(probe).toMatchObject({ kind: 'test', error: expect.stringContaining('expected 1 to be 2') })
    // The test already has a bundle (a wait failure captured one); the hook must not write a twin.
    expect(browser.captureTestFailure([new Error('again')])).toBeNull()
    expect(commands().filter(([action]) => action === 'screenshot')).toHaveLength(1)
  })

  it('a wait failure followed by the test-failed hook writes one bundle, not two', () => {
    const { browser } = open()
    let bundle = ''
    try {
      browser.waitForFunction('false')
    } catch (caught) {
      bundle = bundleFrom(caught)
    }
    expect(browser.captureTestFailure([new Error('wrapped')])).toBeNull()
    expect(readdirSync(join(bundle, '..'))).toEqual(['pencil-shows-on-hover-1'])
  })

  it('closing a per-test browser hands the hook back to the one the spec still holds', () => {
    // github.e2e.ts keeps its main browser open and attaches a short-lived one per state; its
    // `finally` closes that one before `onTestFailed` runs, so the hook must still find the
    // main browser rather than nothing.
    const main = open().browser
    const perTest = open().browser
    expect(lastAttachedBrowser()).toBe(perTest)
    perTest.close()
    expect(lastAttachedBrowser()).toBe(main)
    main.close()
    expect(lastAttachedBrowser()).toBeNull()
  })

  it('a wait failure in a closed per-test browser leaves the hook nothing to capture from the main one', () => {
    const main = open()
    const perTest = open()
    let bundle = ''
    try {
      perTest.browser.waitForFunction('false')
    } catch (caught) {
      bundle = bundleFrom(caught)
    }
    perTest.browser.close()
    expect(lastAttachedBrowser()).toBe(main.browser)
    expect(main.browser.captureTestFailure([new Error('wrapped')])).toBeNull()
    expect(readdirSync(join(bundle, '..'))).toEqual(['pencil-shows-on-hover-1'])
    // The next attempt of the same test is a new failure.
    beginFailureTest({ spec: 'quick-list', test: 'pencil shows on hover' })
    expect(main.browser.captureTestFailure([new Error('again')])).not.toBeNull()
  })

  it('closing browsers out of order forgets only the one closed', () => {
    const first = open().browser
    const second = open().browser
    first.close()
    expect(lastAttachedBrowser()).toBe(second)
    second.close()
    expect(lastAttachedBrowser()).toBeNull()
  })

  it('the bundle root falls back to .ai/qa/failures under the repo root', ({ onTestFinished }) => {
    const { browser } = open()
    const root = join(import.meta.dirname, '../../../../.ai/qa/failures')
    if (mkdirSync(root, { recursive: true })) {
      onTestFinished(() => {
        // The disposable spec is gone. Another capture may have claimed or removed the root.
        try {
          rmdirSync(root)
        } catch (error) {
          const { code } = error as NodeJS.ErrnoException
          if (code !== 'ENOTEMPTY' && code !== 'EEXIST' && code !== 'ENOENT') throw error
        }
      })
    }
    // Reserve a spec of our own: quick-list may hold evidence from a real browser run.
    using specDir = mkdtempDisposableSync(join(root, 'fallback-'))
    configureFailureCapture({ root: undefined })
    beginFailureTest({ spec: basename(specDir.path), test: 'pencil shows on hover' })
    let error: unknown
    try {
      browser.waitForFunction('false')
    } catch (caught) {
      error = caught
    }
    expect(bundleFrom(error)).toBe(join(specDir.path, 'pencil-shows-on-hover-1'))
  })
})
