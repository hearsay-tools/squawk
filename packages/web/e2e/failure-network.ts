import { execFileSync } from 'node:child_process'
import { describeError } from './describe-error'

/**
 * Network evidence for failure bundles. A page that waits for its first `/projects` answer looks
 * the same whether the server stalled or the browser never finished the request. Compare:
 *
 *   unanswered   the document's requests that have no response, from the browser's own log. A
 *                request the page cancelled has none either
 *   server       `/projects` and `/health` read from the test process
 *   page         the same two reads made by the page, over the same seconds: a stall that ends
 *                between two separate samples would look like a fault of one side
 */
export interface NetworkEvidence {
  unanswered: Array<{ method: string; url: string; type: string; ageMs: number }> | { error: string }
  server: unknown
  page: unknown
}

/** The probe fields this evidence reads (`probeScript`). */
export interface ProbedPage { url: string; timeOrigin: number }

interface TrackedRequest { url: string; method: string; resourceType: string; timestamp: number; status?: number }

const READ_PATHS = ['/api/v1/projects', '/api/v1/health']
const READ_TIMEOUT_MS = 3_000
const PAGE_READS = 'window.__cezFailureReads'

/** Reads each path once, all at the same time, and reports its start (epoch ms), its status or
 *  error and its duration. */
function readsExpression(origin: string): string {
  return `Promise.all(${JSON.stringify(READ_PATHS)}.map(async (path) => {
    const at = Date.now()
    const startedAt = performance.now()
    const ms = () => Math.round(performance.now() - startedAt)
    try {
      const response = await fetch(${JSON.stringify(origin)} + path, { cache: 'no-store', signal: AbortSignal.timeout(${READ_TIMEOUT_MS}) })
      await response.text()
      return { path, at, status: response.status, ms: ms() }
    } catch (error) {
      return { path, at, error: String(error), ms: ms() }
    }
  }))`
}

function serverReads(origin: string): unknown {
  const script = `process.stdout.write(JSON.stringify(await ${readsExpression(origin)}))`
  return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', timeout: READ_TIMEOUT_MS + 2_000,
  }))
}

function orError<T>(read: () => T): T | { error: string } {
  try {
    return read()
  } catch (error) {
    return { error: describeError(error) }
  }
}

/** The origin of a page a local server serves, or undefined: only such a page has these routes. */
function localOrigin(url: string): string | undefined {
  if (!URL.canParse(url)) return undefined
  const { hostname, origin, protocol } = new URL(url)
  return protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(hostname) ? origin : undefined
}

/** The `network.json` content, or undefined for a page without a local server. Never throws: a
 *  read that fails is recorded in place of its answer. */
export function networkEvidence(
  probed: ProbedPage,
  browser: { requests: () => unknown; evaluate: (expression: string) => unknown },
): NetworkEvidence | undefined {
  const origin = localOrigin(probed.url)
  if (origin === undefined) return undefined
  const now = Date.now()
  // Before the page's own reads, which the log would list too.
  const unanswered = orError(() => (browser.requests() as TrackedRequest[])
    .filter((request) => request.status === undefined && request.timestamp >= probed.timeOrigin)
    .map(({ method, url, resourceType, timestamp }) => ({ method, url, type: resourceType, ageMs: now - timestamp })))
  const started = orError(() => { browser.evaluate(`${PAGE_READS} = ${readsExpression(origin)}; true`) })
  const server = orError(() => serverReads(origin))
  const page = started ?? orError(() => browser.evaluate(PAGE_READS))
  return { unanswered, server, page }
}
