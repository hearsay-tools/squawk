// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { ApiError, fetchOrThrow } from './client-core'
import {
  getHostConnectionSnapshot,
  observeGateway,
  onHostStateCheckNeeded,
  resetHostConnectionForTests,
} from './host-connection'
import {
  UnhandledApiRequestError,
  addApiTransportInterceptor,
  isTransportPassthroughError,
  markTransportPassthroughError,
  performTransportFetch,
  resetApiTransport,
  setApiTransport,
} from './transport'

afterEach(() => {
  vi.restoreAllMocks()
  resetHostConnectionForTests()
  resetHostContextForTests()
})

describe('web client transport seam', () => {
  it('dispatches interceptors in LIFO order and forwards channels', async () => {
    const trace: string[] = []
    addApiTransportInterceptor(async (req, next) => {
      trace.push(`outer:${req.channel}`)
      return next()
    })
    addApiTransportInterceptor(async (req, next) => {
      trace.push(`inner:${req.channel}`)
      if (req.channel === 'plugin') return Response.json({ from: 'plugin' })
      return next()
    })
    setApiTransport(async (url) => {
      trace.push(`base:${url}`)
      return Response.json({ from: 'base' })
    })
    addApiTransportInterceptor(async (req, next) => {
      trace.push(`top:${req.channel}`)
      if (req.channel === 'live') return Response.json({ from: 'live' })
      return next()
    })

    expect(await (await performTransportFetch('/api/v1/live', undefined, 'live')).json()).toEqual({ from: 'live' })
    expect(await (await performTransportFetch('/api/v1/cockpit', undefined, 'cockpit')).json()).toEqual({ from: 'base' })
    expect(trace).toEqual(['top:live', 'top:cockpit', 'base:/api/v1/cockpit'])
  })

  it('supports idempotent out-of-order teardown and resetApiTransport', async () => {
    const first = addApiTransportInterceptor(async () => Response.json({ who: 'first' }))
    const second = addApiTransportInterceptor(async () => Response.json({ who: 'second' }))
    const third = addApiTransportInterceptor(async (_req, next) => next())

    second()
    second() // idempotent repeat
    expect(await (await performTransportFetch('/api/v1/x')).json()).toEqual({ who: 'first' })

    resetApiTransport()
    // Calling disposers after resetApiTransport must remain a safe no-op.
    first()
    third()

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ who: 'global' }))
    expect(await (await performTransportFetch('/api/v1/fallback')).json()).toEqual({ who: 'global' })
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('passes passthrough errors through fetchOrThrow verbatim while wrapping network errors into ApiError(0)', async () => {
    setApiTransport(async () => {
      throw new UnhandledApiRequestError('Unhandled plugin request: GET /api/v1/x')
    })
    await expect(fetchOrThrow('/api/v1/x', undefined, undefined, 'plugin')).rejects.toBeInstanceOf(
      UnhandledApiRequestError,
    )

    const marked = markTransportPassthroughError(new Error('handler exploded'))
    expect(isTransportPassthroughError(marked)).toBe(true)
    setApiTransport(async () => {
      throw marked
    })
    await expect(fetchOrThrow('/api/v1/x')).rejects.toBe(marked)

    setApiTransport(async () => {
      throw markTransportPassthroughError('offline')
    })
    await expect(fetchOrThrow('/api/v1/x')).rejects.toBe('offline')

    const abortErr = new DOMException('aborted', 'AbortError')
    setApiTransport(async () => {
      throw abortErr
    })
    await expect(fetchOrThrow('/api/v1/x')).rejects.toBe(abortErr)

    const networkErr = new TypeError('Failed to fetch')
    setApiTransport(async () => {
      throw networkErr
    })
    await expect(fetchOrThrow('/api/v1/x')).rejects.toMatchObject({
      name: 'ApiError',
      status: 0,
      cause: networkErr,
    })
    await expect(fetchOrThrow('/api/v1/x')).rejects.toBeInstanceOf(ApiError)
  })

  it('deduplicates observeGateway for 409 and 502 responses on the active host', async () => {
    initHostContext({ pathname: '/h/remote-1' })
    const checks: string[] = []
    const unsub = onHostStateCheckNeeded((hostId) => checks.push(hostId))
    try {
      const url = '/api/v1/hosts/remote-1/api/v1/runs'

      // Same 502 Response observed twice counts only once (must not flip offline).
      const first502 = new Response(JSON.stringify({ error: 'down', code: 'host-unreachable' }), { status: 502 })
      await observeGateway(url, first502)
      await observeGateway(url, first502)
      expect(getHostConnectionSnapshot().offline).toBe(false)
      expect(checks).toEqual(['remote-1'])

      // A remote 404 proves the tunnel reached the host and clears transient 502 count.
      await observeGateway(url, new Response(JSON.stringify({ error: 'missing' }), { status: 404 }))
      const second502 = new Response(JSON.stringify({ error: 'down', code: 'host-unreachable' }), { status: 502 })
      await observeGateway(url, second502)
      expect(getHostConnectionSnapshot().offline).toBe(false)

      // A 409 gateway error marks offline immediately and deduplicates on repeat.
      const res409 = new Response(JSON.stringify({ error: 'paused', code: 'host-paused' }), { status: 409 })
      await observeGateway(url, res409)
      await observeGateway(url, res409)
      expect(getHostConnectionSnapshot()).toMatchObject({
        hostId: 'remote-1',
        gatewayCode: 'host-paused',
        offline: true,
      })
      expect(checks).toEqual(['remote-1', 'remote-1', 'remote-1'])
    } finally {
      unsub()
    }
  })
})
