/**
 * Injectable HTTP transport seam for the web client.
 *
 * Zero imports by design: loaded by `vitest.setup.ts` and every transport boundary
 * (`client-core`, `live-coordinator`, `live-fallback`, `plugin-kit/test`).
 * Falls through to a dynamically resolved `globalThis.fetch` so unmigrated tests
 * that stub `globalThis.fetch` continue to work unchanged.
 */

export type ApiTransportChannel = 'cockpit' | 'live' | 'plugin'

export interface ApiTransportRequest {
  readonly url: string
  readonly init: RequestInit | undefined
  readonly channel: ApiTransportChannel
}

export type ApiTransport = (url: string, init?: RequestInit) => Promise<Response>

export type ApiTransportInterceptor = (
  request: ApiTransportRequest,
  next: () => Promise<Response>,
) => Promise<Response>

export class UnhandledApiRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UnhandledApiRequestError'
  }
}

const passthroughErrors = new WeakSet<object>()

class TransportPassthroughBox {
  constructor(readonly value: unknown) {}
}

export function markTransportPassthroughError<T extends object>(error: T): T
export function markTransportPassthroughError(error: unknown): unknown
export function markTransportPassthroughError(error: unknown): unknown {
  if (error !== null && (typeof error === 'object' || typeof error === 'function')) {
    passthroughErrors.add(error as object)
    return error
  }
  return new TransportPassthroughBox(error)
}

export function isTransportPassthroughError(error: unknown): boolean {
  if (error instanceof TransportPassthroughBox) return true
  if (error instanceof DOMException && error.name === 'AbortError') return true
  if (error instanceof UnhandledApiRequestError) return true
  return (
    error !== null &&
    (typeof error === 'object' || typeof error === 'function') &&
    passthroughErrors.has(error as object)
  )
}

export function unwrapTransportPassthroughError(error: unknown): unknown {
  return error instanceof TransportPassthroughBox ? error.value : error
}

const defaultTransport: ApiTransport = (url, init) => globalThis.fetch(url, init)

const interceptors: ApiTransportInterceptor[] = []

/** Register a LIFO transport interceptor. Returns an idempotent disposer. */
export function addApiTransportInterceptor(interceptor: ApiTransportInterceptor): () => void {
  interceptors.push(interceptor)
  let removed = false
  return () => {
    if (removed) return
    removed = true
    const idx = interceptors.lastIndexOf(interceptor)
    if (idx !== -1) interceptors.splice(idx, 1)
  }
}

/** Register a LIFO transport handler replacing lower interceptors and `globalThis.fetch`. */
export function setApiTransport(transport: ApiTransport): () => void {
  return addApiTransportInterceptor((req) => transport(req.url, req.init))
}

/** Remove every registered transport interceptor and restore `globalThis.fetch` fallback. */
export function resetApiTransport(): void {
  interceptors.length = 0
}

/** Dispatch a request through the active LIFO interceptor stack down to `globalThis.fetch`. */
export function performTransportFetch(
  url: string,
  init?: RequestInit,
  channel: ApiTransportChannel = 'cockpit',
): Promise<Response> {
  const request: ApiTransportRequest = { url, init, channel }
  const stack = interceptors.slice()
  const dispatch = (index: number): Promise<Response> => {
    try {
      if (index < 0) return defaultTransport(request.url, request.init)
      return stack[index]!(request, () => dispatch(index - 1))
    } catch (error) {
      return Promise.reject(error)
    }
  }
  return dispatch(stack.length - 1)
}
