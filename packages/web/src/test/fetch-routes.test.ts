// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { performTransportFetch } from '@/api/transport'
import {
  answerFixture,
  answerFromRoutes,
  createRouteTransport,
  installApiRoutes,
  jsonResponse,
  pendingResponse,
  unmockedResponse,
  type FetchRoute,
} from './fetch-routes'

const notFound = ({ method, url }: { method: string; url: string }) =>
  jsonResponse({ error: `unmocked ${method} ${url}` }, 404)

async function read(answer: Response | Promise<Response>) {
  const response = await answer
  return { status: response.status, body: (await response.json()) as unknown }
}

describe('answerFromRoutes', () => {
  it('answers from the first route that matches, in table order', async () => {
    const routes: FetchRoute[] = [
      { path: '/api/v1/repo', respond: () => jsonResponse('first') },
      { path: '/api/v1/repo', respond: () => jsonResponse('second') },
    ]
    expect(await read(answerFromRoutes(routes, { method: 'GET', url: '/api/v1/repo' }, notFound))).toEqual({ status: 200, body: 'first' })
  })

  it('matches every method when a route names none, and only its own method when it names one', async () => {
    const routes: FetchRoute[] = [
      { method: 'PUT', path: '/api/v1/config', respond: () => jsonResponse('put') },
      { path: '/api/v1/health', respond: ({ method }) => jsonResponse(method) },
    ]
    expect(await read(answerFromRoutes(routes, { method: 'POST', url: '/api/v1/health' }, notFound))).toEqual({ status: 200, body: 'POST' })
    expect(await read(answerFromRoutes(routes, { method: 'PUT', url: '/api/v1/config' }, notFound))).toEqual({ status: 200, body: 'put' })
    expect(await read(answerFromRoutes(routes, { method: 'GET', url: '/api/v1/config' }, notFound))).toEqual({
      status: 404,
      body: { error: 'unmocked GET /api/v1/config' },
    })
  })

  it('compares a string path with the whole URL, query string included', async () => {
    const routes: FetchRoute[] = [{ path: '/api/v1/models?runner=codex', respond: () => jsonResponse('codex') }]
    expect(await read(answerFromRoutes(routes, { method: 'GET', url: '/api/v1/models?runner=codex' }, notFound))).toEqual({ status: 200, body: 'codex' })
    expect((await answerFromRoutes(routes, { method: 'GET', url: '/api/v1/models' }, notFound)).status).toBe(404)
    expect((await answerFromRoutes(routes, { method: 'GET', url: '/api/v1/models?runner=claude' }, notFound)).status).toBe(404)
  })

  it('hands a RegExp route its match, and a string route none', async () => {
    const seen: Array<RegExpExecArray | null> = []
    const routes: FetchRoute[] = [
      {
        path: '/api/v1/projects',
        respond: (_request, match) => {
          seen.push(match)
          return jsonResponse('list')
        },
      },
      {
        method: 'POST',
        path: /^\/api\/v1\/p\/([^/]+)\/runs\/([^/]+)\/archive$/,
        respond: (_request, match) => {
          seen.push(match)
          return jsonResponse({ projectId: match?.[1], id: match?.[2] })
        },
      },
    ]
    expect(await read(answerFromRoutes(routes, { method: 'POST', url: '/api/v1/p/web/runs/r1/archive' }, notFound))).toEqual({
      status: 200,
      body: { projectId: 'web', id: 'r1' },
    })
    await answerFromRoutes(routes, { method: 'GET', url: '/api/v1/projects' }, notFound)
    expect(seen.map((match) => match?.[0] ?? null)).toEqual(['/api/v1/p/web/runs/r1/archive', null])
    expect((await answerFromRoutes(routes, { method: 'POST', url: '/api/v1/p/web/runs/r1/archive/extra' }, notFound)).status).toBe(404)
  })

  it.each(['g', 'y'])('matches a RegExp with the %s flag from the start of every request', async (flags) => {
    const routes: FetchRoute[] = [
      { path: new RegExp('^/api/v1/p/([^/]+)/runs$', flags), respond: (_request, match) => jsonResponse(match?.[1]) },
    ]
    for (const projectId of ['web', 'web', 'api']) {
      expect(await read(answerFromRoutes(routes, { method: 'GET', url: `/api/v1/p/${projectId}/runs` }, notFound))).toEqual({
        status: 200,
        body: projectId,
      })
    }
  })

  it('passes the request on when a route answers undefined, down to the unmatched answer', async () => {
    let projects: unknown
    const routes: FetchRoute[] = [
      { method: 'GET', path: '/api/v1/projects', respond: () => (projects ? jsonResponse(projects) : undefined) },
      { path: /^\/api\/v1\/projects/, respond: () => jsonResponse('fallthrough') },
    ]
    expect(await read(answerFromRoutes(routes, { method: 'GET', url: '/api/v1/projects' }, notFound))).toEqual({ status: 200, body: 'fallthrough' })
    projects = { projects: [] }
    expect(await read(answerFromRoutes(routes, { method: 'GET', url: '/api/v1/projects' }, notFound))).toEqual({ status: 200, body: { projects: [] } })
    projects = undefined
    expect(await read(answerFromRoutes(routes.slice(0, 1), { method: 'GET', url: '/api/v1/projects' }, notFound))).toEqual({
      status: 404,
      body: { error: 'unmocked GET /api/v1/projects' },
    })
  })
})

describe('answerFixture', () => {
  it('sends a payload as JSON with the given status', async () => {
    const response = await answerFixture({ id: 'r1' }, 201)
    expect(response.headers.get('content-type')).toBe('application/json')
    expect(await read(response)).toEqual({ status: 201, body: { id: 'r1' } })
    expect(await read(answerFixture(['main']))).toEqual({ status: 200, body: ['main'] })
  })

  it('calls a handler for its own delayed or failing answer and ignores the status', async () => {
    let release!: () => void
    const answer = answerFixture(() => new Promise<Response>((resolve) => {
      release = () => resolve(jsonResponse({ error: 'no repo' }, 404))
    }), 201)
    release()
    expect(await read(answer)).toEqual({ status: 404, body: { error: 'no repo' } })
  })
})

describe('installApiRoutes and createRouteTransport', () => {
  it('normalizes methods, parses JSON/non-JSON bodies, and logs requests', async () => {
    const api = installApiRoutes([
      { method: 'POST', path: '/api/v1/items', respond: ({ body }) => jsonResponse({ echoed: body }, 201) },
      { method: 'PUT', path: /^\/api\/v1\/raw\/(.+)$/, respond: ({ body }, m) => jsonResponse({ id: m?.[1], raw: body }) },
    ])

    const jsonRes = await performTransportFetch('/api/v1/items', {
      method: 'post',
      headers: { 'x-test': '1' },
      body: JSON.stringify({ name: 'alpha' }),
    })
    expect(await read(jsonRes)).toEqual({ status: 201, body: { echoed: { name: 'alpha' } } })

    const textRes = await performTransportFetch('/api/v1/raw/42', { method: 'PUT', body: 'plain text' })
    expect(await read(textRes)).toEqual({ status: 200, body: { id: '42', raw: 'plain text' } })

    const blob = new Blob(['bin'])
    const controller = new AbortController()
    await performTransportFetch('/api/v1/raw/bin', { method: 'PUT', body: blob, signal: controller.signal })

    expect(api.requests).toHaveLength(3)
    expect(api.requests[0]).toMatchObject({ method: 'POST', url: '/api/v1/items', body: { name: 'alpha' } })
    expect(api.requests[0]!.headers.get('x-test')).toBe('1')
    expect(api.requests[2]!.body).toBe(blob)
    expect(api.requests[2]!.signal).toBe(controller.signal)
    api.restore()
  })

  it('checks prepended routes first and defaults unmatched requests to unmockedResponse', async () => {
    const { transport, requests, prepend } = createRouteTransport([
      { method: 'GET', path: '/api/v1/config', respond: () => jsonResponse({ v: 1 }) },
    ])

    expect(await read(transport('/api/v1/config'))).toEqual({ status: 200, body: { v: 1 } })
    prepend({ method: 'GET', path: '/api/v1/config', respond: () => jsonResponse({ v: 2 }) })
    expect(await read(transport('/api/v1/config'))).toEqual({ status: 200, body: { v: 2 } })
    expect(await read(transport('/api/v1/missing', { method: 'DELETE' }))).toEqual({
      status: 404,
      body: { error: 'unmocked DELETE /api/v1/missing' },
    })
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET /api/v1/config',
      'GET /api/v1/config',
      'DELETE /api/v1/missing',
    ])
  })

  it('supports pendingResponse and unmockedResponse unmatched handlers', async () => {
    const { transport } = createRouteTransport([], { unmatched: pendingResponse })
    let settled = false
    void transport('/api/v1/slow').then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)

    expect(await read(unmockedResponse({ method: 'GET', url: '/api/v1/x', headers: new Headers(), signal: null }))).toEqual({
      status: 404,
      body: { error: 'unmocked GET /api/v1/x' },
    })
  })
})
