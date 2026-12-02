import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describeError } from './describe-error'

/**
 * Live-topic evidence for failure bundles (hearsay-tools/squawk#4660). A wait on a live topic
 * that times out cannot tell whether the server never published the value or the page never
 * applied it. A test names the topics it depends on with `browser.watchLiveTopic(...)`; when it
 * fails, its bundle gains `live-topics.json` with three views of each topic:
 *
 *   rest    the server's REST answer for the topic, read from the test process
 *   page    the page's own `fetch` of the same URL (read only: a GET, nothing applied)
 *   trace   the hub's last attach / snapshot / publish lines for the topic, in order, from the
 *           opt-in trace the e2e servers write (`HSQ_LIVE_TRACE`)
 *
 * Compare the three: a trace that published the value while the page shows the old one points
 * at the page; a trace that sent an older snapshot after the publish points at the hub.
 */
export interface LiveTopicWatch {
  /** The hub topic, for example `home:recovery`. */
  topic: string
  /** The REST route that answers the same state, as an absolute URL. */
  restUrl: string
  /** The server's `HSQ_LIVE_TRACE` file. Defaults to the shared test env's. */
  traceFile?: string | undefined
}

/** The trace file test-env-up.sh gives the shared server. */
export const sharedLiveTrace = resolve(import.meta.dirname, '../../../.ai/qa/live-trace.ndjson')
const TRACE_LINES = 100
const BODY_CHARS = 4_000

/** The last `limit` trace lines for `topic`, merged from both trace files and ordered by `seq`. */
export function liveTraceTail(traceFile: string, topic: string, limit = TRACE_LINES): { file: string; lines: unknown[] } | { file: string; error: string } {
  const files = [traceFile, `${traceFile}.1`].filter(file => existsSync(file))
  if (!files.length) return { file: traceFile, error: 'no trace file: the server ran without HSQ_LIVE_TRACE' }
  const lines: Array<{ seq: number; topic?: unknown }> = []
  for (const file of files) {
    let content: string
    try {
      content = readFileSync(file, 'utf8')
    } catch (error) {
      return { file: traceFile, error: describeError(error) }
    }
    for (const text of content.split('\n')) {
      if (!text.trim()) continue
      try {
        const line = JSON.parse(text) as { seq: number; topic?: unknown }
        // A `dropped` line (no topic) says the trace lost lines of any topic around it.
        if (line.topic === topic || (line as { event?: unknown }).event === 'dropped') lines.push(line)
      } catch { /* a line the server is still writing */ }
    }
  }
  return { file: traceFile, lines: lines.sort((a, b) => a.seq - b.seq).slice(-limit) }
}

const parsedBody = `const text = await response.text()
  let body
  try { body = JSON.parse(text) } catch { body = text.slice(0, ${BODY_CHARS}) }`

/** The server's REST answer, read synchronously: the seam captures a bundle from sync code. */
export function restAnswer(url: string, timeoutMs = 5_000): unknown {
  try {
    const script = `const response = await fetch(process.argv[1], { headers: { connection: 'close' } })
  ${parsedBody}
  process.stdout.write(JSON.stringify({ status: response.status, body }))`
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script, url], { encoding: 'utf8', timeout: timeoutMs })) as unknown
  } catch (error) {
    return { error: describeError(error) }
  }
}

/** A page expression that fetches `url` as the page and returns the answer. It changes nothing. */
export function pageFetchScript(url: string): string {
  return `(async () => {
  try {
    const response = await fetch(${JSON.stringify(url)}, { cache: 'no-store', credentials: 'same-origin' })
    ${parsedBody}
    return { status: response.status, body }
  } catch (error) {
    return { error: String(error) }
  }
})()`
}

/** The live topics the running test depends on; each test starts with none. */
const watches: LiveTopicWatch[] = []
export function addLiveTopicWatch(watch: LiveTopicWatch): void { watches.push(watch) }
export function clearLiveTopicWatches(): void { watches.length = 0 }

/** The `live-topics.json` content, or `undefined` when the test watches no topic. Never throws:
 *  a read that fails is recorded in place of its answer. `pageEval` runs an expression in the page. */
export function liveTopicEvidence(pageEval: (expression: string) => unknown): unknown[] | undefined {
  if (!watches.length) return undefined
  return watches.map(({ topic, restUrl, traceFile = sharedLiveTrace }) => {
    let page: unknown
    try {
      page = pageEval(pageFetchScript(restUrl))
    } catch (error) {
      page = { error: describeError(error) }
    }
    return { topic, restUrl, capturedAt: new Date().toISOString(), rest: restAnswer(restUrl), page, trace: liveTraceTail(traceFile, topic) }
  })
}
