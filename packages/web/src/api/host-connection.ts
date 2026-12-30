import { onlineManager } from '@tanstack/react-query'
import { useEffect, useRef, useSyncExternalStore } from 'react'

import type { HostGatewayErrorCode, HostState } from '@open-mercato/cezar-api-client'
import { hostGatewayErrorResponseSchema } from '@open-mercato/cezar-api-client/contract/hosts'
import { deriveHostIdFromApiBase, getActiveHostId } from '@/lib/host-context'
import { hostStateFromGatewayError } from '@/lib/host-state'

/**
 * Tracks live connection state for the active remote host (spec § Architecture 4,
 * hearsay-tools/squawk#4540).
 *
 * Single source of truth: the main server's host state (`GET /api/v1/hosts`).
 * - A `409` host-state error from the gateway carries that state directly and marks the host
 *   offline at once.
 * - A `502 host-unreachable` triggers an immediate main-server state read; it marks the host
 *   offline on its own only after two consecutive failures (so one upstream blip followed by a
 *   `200` never flashes the banner or triggers a recovery invalidation storm).
 * - Protocol errors (`host-unexpected-redirect`, `host-nested-gateway-unsupported`) and remote
 *   application errors (e.g. `404`) never mark the host offline.
 */

export interface HostConnectionSnapshot {
  hostId: string | null
  gatewayCode: HostGatewayErrorCode | null
  reportedState: HostState | null
  offline: boolean
}

const CONNECTED_SNAPSHOT: HostConnectionSnapshot = {
  hostId: null,
  gatewayCode: null,
  reportedState: null,
  offline: false,
}

let currentHostId: string | null = null
let currentGateway409Code: HostGatewayErrorCode | null = null
let currentGatewayErrorAt = 0
let startedHostsFetchGen = 0
let gatewayErrorAtHostsGen = 0
let consecutiveUnreachable = 0
let currentReportedState: HostState | null = null
let cachedSnapshot: HostConnectionSnapshot = CONNECTED_SNAPSHOT

const listeners = new Set<() => void>()
const stateCheckListeners = new Set<(hostId: string) => void>()
const recoveryListeners = new Set<() => void>()
const observedResponses = new WeakSet<Response>()

function readBrowserOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false
}

let browserOnline = readBrowserOnline()
let mainServerAnswers = false
let onlineManagerSetter: ((online: boolean) => void) | null = null
let onlineManagerInstalled = false

function syncOnlineManager(): void {
  const next = (browserOnline || mainServerAnswers) && !cachedSnapshot.offline
  if (onlineManagerSetter) {
    onlineManagerSetter(next)
  } else if (onlineManagerInstalled) {
    onlineManager.setOnline(next)
  }
}

/**
 * Whether the last main-server health check got an answer. It keeps reads and sends running in an
 * offline browser that still reaches a server on the same computer. It says nothing about a remote host.
 */
export function reportMainServerAnswer(answers: boolean): void {
  if (mainServerAnswers === answers) return
  mainServerAnswers = answers
  syncOnlineManager()
}

/**
 * Connect TanStack Query's `onlineManager` to real browser online/offline events, the main
 * server's answer and the active remote host's offline state
 * (`online = (browserOnline || mainServerAnswers) && !activeHostOffline`). Idempotent.
 */
export function installHostOnlineManager(): void {
  if (onlineManagerInstalled) return
  onlineManagerInstalled = true
  onlineManager.setEventListener((setOnline) => {
    browserOnline = readBrowserOnline()
    mainServerAnswers = false
    onlineManagerSetter = setOnline
    const onBrowserOnline = () => {
      browserOnline = true
      syncOnlineManager()
    }
    const onBrowserOffline = () => {
      // A repeated event is not a new loss: the last answer still holds.
      if (browserOnline) mainServerAnswers = false
      browserOnline = false
      syncOnlineManager()
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', onBrowserOnline, false)
      window.addEventListener('offline', onBrowserOffline, false)
    }
    syncOnlineManager()
    return () => {
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', onBrowserOnline)
        window.removeEventListener('offline', onBrowserOffline)
      }
      if (onlineManagerSetter === setOnline) onlineManagerSetter = null
    }
  })
}

function recompute(): void {
  const activeHostId = getActiveHostId()
  if (activeHostId === null) {
    currentHostId = null
    currentGateway409Code = null
    currentGatewayErrorAt = 0
    gatewayErrorAtHostsGen = 0
    consecutiveUnreachable = 0
    currentReportedState = null
    cachedSnapshot = CONNECTED_SNAPSHOT
    return
  }
  if (currentHostId !== activeHostId) {
    currentHostId = activeHostId
    currentGateway409Code = null
    currentGatewayErrorAt = 0
    gatewayErrorAtHostsGen = 0
    consecutiveUnreachable = 0
    currentReportedState = null
  }
  const stateOffline = currentReportedState !== null && currentReportedState !== 'connected'
  const code409Offline = currentGateway409Code !== null
  const unreachableOffline = consecutiveUnreachable >= 2
  const gatewayCode = currentGateway409Code ?? (unreachableOffline ? 'host-unreachable' : null)
  cachedSnapshot = {
    hostId: activeHostId,
    gatewayCode,
    reportedState: currentReportedState,
    offline: stateOffline || code409Offline || unreachableOffline,
  }
}

function emit(): void {
  const prev = cachedSnapshot
  recompute()
  if (
    prev.hostId === cachedSnapshot.hostId &&
    prev.gatewayCode === cachedSnapshot.gatewayCode &&
    prev.reportedState === cachedSnapshot.reportedState &&
    prev.offline === cachedSnapshot.offline
  ) {
    return
  }
  syncOnlineManager()
  for (const listener of [...listeners]) listener()
  if (prev.hostId !== null && prev.hostId === cachedSnapshot.hostId && prev.offline && !cachedSnapshot.offline) {
    notifyHostRecovered()
  }
}

function notifyStateCheckNeeded(hostId: string): void {
  for (const listener of [...stateCheckListeners]) listener(hostId)
}

function notifyHostRecovered(): void {
  for (const listener of [...recoveryListeners]) listener()
}

/** Subscribe to active host connection state transitions. */
export function subscribeHostConnection(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Subscribe to immediate main-server host-state check triggers from gateway errors. */
export function onHostStateCheckNeeded(listener: (hostId: string) => void): () => void {
  stateCheckListeners.add(listener)
  return () => {
    stateCheckListeners.delete(listener)
  }
}

/** Subscribe to active-host recovery transitions (offline/degraded -> connected). */
export function onHostRecovered(listener: () => void): () => void {
  recoveryListeners.add(listener)
  return () => {
    recoveryListeners.delete(listener)
  }
}

/**
 * True when `error` is a host-connectivity failure: a host-offline gateway error code, a status-0
 * transport `ApiError` from a host-routed call, or an error wrapping one via `cause`. Genuine
 * remote HTTP errors (e.g. 400, 409, 500) and unrelated JS errors return `false`.
 */
export function isHostConnectionError(error: unknown, depth = 0): boolean {
  if (isHostGatewayOfflineError(error)) return true
  if (error instanceof Error) {
    const api = error as { name?: unknown; status?: unknown; hostId?: unknown }
    if (api.name === 'ApiError' && api.status === 0 && (getActiveHostId() !== null || typeof api.hostId === 'string')) {
      return true
    }
    if (depth < 4 && error.cause !== undefined) return isHostConnectionError(error.cause, depth + 1)
  }
  return false
}

/** Read the current connection snapshot for the active host. */
export function getHostConnectionSnapshot(): HostConnectionSnapshot {
  const activeHostId = getActiveHostId()
  if (cachedSnapshot.hostId !== activeHostId) recompute()
  return cachedSnapshot
}

/** Parse a parsed JSON error body against `hostGatewayErrorResponseSchema` (never match text). */
export function parseHostGatewayErrorCode(parsedBody: unknown): HostGatewayErrorCode | null {
  const result = hostGatewayErrorResponseSchema.safeParse(parsedBody)
  return result.success ? result.data.code : null
}

/** True when `error` carries a host-offline gateway error code (`502 host-unreachable` or `409` host state). */
export function isHostGatewayOfflineError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && hostStateFromGatewayError(code as HostGatewayErrorCode) !== null
}

/** Allocate a monotonic generation when a main-server `GET /api/v1/hosts` request starts. */
export function beginMainHostsFetch(): number {
  return ++startedHostsFetchGen
}

/** Record an offline-class gateway error observed for `hostId`. */
export function reportHostGatewayError(hostId: string, code: HostGatewayErrorCode): void {
  if (hostId !== getActiveHostId()) return
  const mapped = hostStateFromGatewayError(code)
  if (mapped === null) return
  currentHostId = hostId
  let shouldCheckState = true
  if (code === 'host-unreachable') {
    consecutiveUnreachable += 1
    if (consecutiveUnreachable === 2) {
      currentGatewayErrorAt = Date.now()
      gatewayErrorAtHostsGen = startedHostsFetchGen
    } else if (consecutiveUnreachable > 2) {
      // Already offline from unreachable gateway errors; offline polling checks recovery.
      shouldCheckState = false
    }
  } else {
    currentGateway409Code = code
    currentGatewayErrorAt = Date.now()
    gatewayErrorAtHostsGen = startedHostsFetchGen
  }
  emit()
  if (shouldCheckState) notifyStateCheckNeeded(hostId)
}

/** Record a successful `2xx` gateway response for `hostId`, clearing any offline mark. */
export function reportHostConnected(hostId: string): void {
  if (hostId !== getActiveHostId()) return
  const wasOffline = cachedSnapshot.hostId === hostId && cachedSnapshot.offline
  const hadTransientUnreachable = !wasOffline && consecutiveUnreachable > 0
  currentHostId = hostId
  currentGateway409Code = null
  currentGatewayErrorAt = 0
  consecutiveUnreachable = 0
  currentReportedState = 'connected'
  emit()
  // `emit()` notifies recovery when `offline` transitions true -> false; a single transient
  // `502 host-unreachable` never flipped `offline`, so notify recovery here when it clears.
  if (hadTransientUnreachable) notifyHostRecovered()
}

/**
 * Synchronize the main server's host state from `GET /api/v1/hosts`.
 * When `fetchGen` (allocated at request start via `beginMainHostsFetch`) is supplied, a
 * `connected` response clears a gateway error only if the request started after the error
 * (`fetchGen > gatewayErrorAtHostsGen`), so a delayed in-flight response never clears a newer
 * `host-paused` or `host-unreachable` error while same-millisecond refetches recover.
 *
 * A `connected` response whose previous reported state was already `connected` does not clear
 * `consecutiveUnreachable`: when a remote server crashes while its SSH tunnel stays up, the
 * supervisor can still report `connected` until its next health probe, so only a supervisor
 * transition out of a non-connected state or a real `2xx` gateway response clears 502 counts.
 */
export function syncMainHostState(
  hostId: string,
  state: HostState,
  dataUpdatedAt = Date.now(),
  fetchGen?: number,
): void {
  if (hostId !== getActiveHostId()) return
  const previousReportedState = currentReportedState
  const hadTransientUnreachable = !cachedSnapshot.offline && consecutiveUnreachable > 0
  currentHostId = hostId
  currentReportedState = state
  const newerFetch =
    fetchGen !== undefined
      ? fetchGen > gatewayErrorAtHostsGen
      : dataUpdatedAt > currentGatewayErrorAt
  let clearedTransient = false
  if (state === 'connected' && newerFetch) {
    currentGateway409Code = null
    if (previousReportedState !== 'connected') {
      currentGatewayErrorAt = 0
      consecutiveUnreachable = 0
      clearedTransient = hadTransientUnreachable
    }
  }
  emit()
  if (clearedTransient && !cachedSnapshot.offline) notifyHostRecovered()
}

/**
 * Inspect any HTTP response returned for `url` and update the active host's connection state.
 * Only acts on requests targeting `/api/v1/hosts/<activeHostId>/api/v1/...`.
 */
export function observeGatewayResponse(url: string, response: Response, parsedErrorBody?: unknown): void {
  const activeHostId = getActiveHostId()
  if (activeHostId === null) return
  if (observedResponses.has(response)) return
  observedResponses.add(response)
  const gatewayPrefix = `/api/v1/hosts/${encodeURIComponent(activeHostId)}/api/v1/`
  if (!url.includes(gatewayPrefix)) {
    const maybeBase = url.split('/api/v1/')[0] ?? ''
    if (deriveHostIdFromApiBase(maybeBase) !== activeHostId) return
  }
  if (response.ok) {
    reportHostConnected(activeHostId)
    return
  }
  if (response.status === 502 || response.status === 409) {
    const code = parseHostGatewayErrorCode(parsedErrorBody)
    if (code !== null) {
      reportHostGatewayError(activeHostId, code)
      return
    }
  }
  // A non-gateway error (e.g. remote 404 or 400) proves the tunnel reached the remote server.
  if (response.status >= 400 && response.status < 500) {
    const hadTransientUnreachable = !cachedSnapshot.offline && consecutiveUnreachable > 0
    consecutiveUnreachable = 0
    emit()
    if (hadTransientUnreachable) notifyHostRecovered()
  }
}

/**
 * Observe an HTTP response for active remote host gateway state updates.
 * Awaits the cloned body for 409 and 502 responses so host-connection and `onlineManager`
 * update before callers react to the response.
 */
export async function observeGateway(url: string, response: Response, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (response.ok || (response.status >= 400 && response.status < 500 && response.status !== 409)) {
    observeGatewayResponse(url, response)
  } else if (response.status === 502 || response.status === 409) {
    const text = await response.clone().text().catch(() => '')
    signal?.throwIfAborted()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      // Non-JSON proxy or upstream error body.
    }
    observeGatewayResponse(url, response, parsed)
  }
}

export function useHostConnection(): HostConnectionSnapshot {
  return useSyncExternalStore(subscribeHostConnection, getHostConnectionSnapshot, () => CONNECTED_SNAPSHOT)
}

/** True when viewing a remote host whose gateway/supervisor currently reports non-connected. */
export function useHostOffline(): boolean {
  return useHostConnection().offline
}

/** Run `onRecover` whenever the active remote host recovers from an offline or unreachable state. */
export function useOnHostRecover(onRecover: () => void): void {
  const callbackRef = useRef(onRecover)
  callbackRef.current = onRecover
  useEffect(() => onHostRecovered(() => callbackRef.current()), [])
}

/** Reset module state for test isolation. */
export function resetHostConnectionForTests(): void {
  currentHostId = null
  currentGateway409Code = null
  currentGatewayErrorAt = 0
  startedHostsFetchGen = 0
  gatewayErrorAtHostsGen = 0
  consecutiveUnreachable = 0
  currentReportedState = null
  cachedSnapshot = CONNECTED_SNAPSHOT
  browserOnline = readBrowserOnline()
  mainServerAnswers = false
  syncOnlineManager()
}
