/**
 * A route table for mocked API requests (hearsay-tools/cezarion#1615). Each route names a method
 * and a path; the first route that matches a request answers it, in table order. Callers can drive
 * `answerFromRoutes` directly or install a transport via `installApiRoutes`.
 */

import { setApiTransport, type ApiTransport } from '@/api/transport'

/** What a route sees of one request. A test passes its own record, which may carry more. */
export type RoutedRequest = { method: string; url: string }

/** Request record captured and routed by `createRouteTransport` / `installApiRoutes`. */
export type ApiRequest = RoutedRequest & {
  body?: unknown
  headers: Headers
  signal: AbortSignal | null
}

/** A route's answer. `undefined` passes the request on to the next route. */
export type RouteAnswer = Response | Promise<Response> | undefined

export type FetchRoute<Request extends RoutedRequest = RoutedRequest> = {
  /** Absent matches every method. */
  method?: string | undefined
  /** A string matches the whole URL, query string included; a RegExp is executed against it. */
  path: string | RegExp
  /** `match` is the RegExp's result, and `null` for a string path. */
  respond: (request: Request, match: RegExpExecArray | null) => RouteAnswer
}

export type UnmatchedHandler = (request: ApiRequest) => Response | Promise<Response>

export type ApiRoutesOptions = {
  unmatched?: UnmatchedHandler | undefined
}

export type InstalledApiRoutes = {
  readonly requests: readonly ApiRequest[]
  prepend: (...routes: FetchRoute<ApiRequest>[]) => void
  restore: () => void
}

export function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

/** Unmatched handler that leaves unexpected requests pending forever. */
export const pendingResponse: UnmatchedHandler = () => new Promise<never>(() => {})

/** Default unmatched handler returning a 404 naming the unmocked method and URL. */
export const unmockedResponse: UnmatchedHandler = ({ method, url }) =>
  jsonResponse({ error: `unmocked ${method} ${url}` }, 404)

/** A route's fixture: a payload answered as JSON, or a handler for a delayed or failing answer. */
export type JsonFixture<T> = T | (() => Promise<Response>)

/** Call `fixture` when it is a handler; otherwise send it as JSON with `status`. */
export function answerFixture<T>(fixture: JsonFixture<T>, status = 200): Response | Promise<Response> {
  return typeof fixture === 'function' ? (fixture as () => Promise<Response>)() : jsonResponse(fixture, status)
}

/** Execute `path` from the start of `url`: a global or sticky RegExp would resume at its `lastIndex`. */
function execFromStart(path: RegExp, url: string): RegExpExecArray | null {
  path.lastIndex = 0
  return path.exec(url)
}

/** Answer `request` from the first matching route that answers, or from `unmatched`. */
export function answerFromRoutes<Request extends RoutedRequest>(
  routes: readonly FetchRoute<Request>[],
  request: Request,
  unmatched: (request: Request) => Response | Promise<Response>,
): Response | Promise<Response> {
  for (const route of routes) {
    if (route.method !== undefined && route.method !== request.method) continue
    const match = typeof route.path === 'string' ? null : execFromStart(route.path, request.url)
    if (typeof route.path === 'string' ? route.path !== request.url : match === null) continue
    const answer = route.respond(request, match)
    if (answer !== undefined) return answer
  }
  return unmatched(request)
}

function parseRequestBody(body: BodyInit | null | undefined): unknown {
  if (body === undefined || body === null) return undefined
  if (typeof body !== 'string') return body
  try {
    return JSON.parse(body) as unknown
  } catch {
    return body
  }
}

/** Build an `ApiTransport` backed by a declarative route table and recorded request log. */
export function createRouteTransport(
  routes: readonly FetchRoute<ApiRequest>[],
  options?: ApiRoutesOptions,
): {
  transport: ApiTransport
  requests: readonly ApiRequest[]
  prepend: (...routes: FetchRoute<ApiRequest>[]) => void
} {
  const table: FetchRoute<ApiRequest>[] = [...routes]
  const requests: ApiRequest[] = []
  const unmatched = options?.unmatched ?? unmockedResponse

  const transport: ApiTransport = (url, init) => {
    const request: ApiRequest = {
      method: (init?.method ?? 'GET').toUpperCase(),
      url,
      body: parseRequestBody(init?.body),
      headers: new Headers(init?.headers),
      signal: init?.signal ?? null,
    }
    requests.push(request)
    return Promise.resolve(answerFromRoutes(table, request, unmatched))
  }

  return {
    transport,
    requests,
    prepend: (...extra) => {
      table.unshift(...extra)
    },
  }
}

/** Install a declarative route-table transport on the active web API transport seam. */
export function installApiRoutes(
  routes: readonly FetchRoute<ApiRequest>[],
  options?: ApiRoutesOptions,
): InstalledApiRoutes {
  const { transport, requests, prepend } = createRouteTransport(routes, options)
  const restore = setApiTransport(transport)
  return { requests, prepend, restore }
}
