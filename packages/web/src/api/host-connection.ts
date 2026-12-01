import { useSyncExternalStore } from 'react'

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
let consecutiveUnreachable = 0
let currentReportedState: HostState | null = null
let cachedSnapshot: HostConnectionSnapshot = CONNECTED_SNAPSHOT

const listeners = new Set<() => void>()
const stateCheckListeners = new Set<(hostId: string) => void>()
const observedResponses = new WeakSet<Response>()

function recompute(): void {
  const activeHostId = getActiveHostId()
  if (activeHostId === null) {
    currentHostId = null
    currentGateway409Code = null
    currentGatewayErrorAt = 0
    consecutiveUnreachable = 0
    currentReportedState = null
    cachedSnapshot = CONNECTED_SNAPSHOT
    return
  }
  if (currentHostId !== activeHostId) {
    currentHostId = activeHostId
    currentGateway409Code = null
    currentGatewayErrorAt = 0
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
  for (const listener of [...listeners]) listener()
}

function notifyStateCheckNeeded(hostId: string): void {
  for (const listener of [...stateCheckListeners]) listener(hostId)
}

function subscribe(listener: () => void): () => void {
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

function getSnapshot(): HostConnectionSnapshot {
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

/**
 * True when a React Query failure should replace the rendered content with an error state:
 * always when no cached data is present or the error is not a host-gateway offline failure;
 * never when cached content is already on screen and a refetch hit `host-unreachable` or a
 * gateway `409` host state.
 */
export function shouldShowQueryError(query: { isError: boolean; data?: unknown; error?: unknown }): boolean {
  return query.isError && (query.data === undefined || !isHostGatewayOfflineError(query.error))
}

/** True when `showError` is an application-level `409` conflict rather than a gateway host state. */
export function isNonGatewayConflict(showError: boolean, error: unknown): boolean {
  return showError && typeof error === 'object' && error !== null
    && (error as { status?: unknown }).status === 409 && !isHostGatewayOfflineError(error)
}

/**
 * True when a run query failure should replace the task view with an error screen:
 * always when no cached run exists or when the server returned `404`; never when a cached run is
 * already on screen and a background refetch hit a transient/gateway failure.
 */
export function shouldShowRunLoadError(run: { isError: boolean; data?: unknown; error?: unknown }): boolean {
  if (!run.isError) return false
  if (!run.data) return true
  return typeof run.error === 'object' && run.error !== null && (run.error as { status?: unknown }).status === 404
}

/** Record an offline-class gateway error observed for `hostId`. */
export function reportHostGatewayError(hostId: string, code: HostGatewayErrorCode): void {
  if (hostId !== getActiveHostId()) return
  const mapped = hostStateFromGatewayError(code)
  if (mapped === null) return
  currentHostId = hostId
  if (code === 'host-unreachable') {
    consecutiveUnreachable += 1
    if (consecutiveUnreachable >= 2) currentGatewayErrorAt = Date.now()
  } else {
    currentGateway409Code = code
    currentGatewayErrorAt = Date.now()
  }
  emit()
  notifyStateCheckNeeded(hostId)
}

/** Record a successful `2xx` gateway response for `hostId`, clearing any offline mark. */
export function reportHostConnected(hostId: string): void {
  if (hostId !== getActiveHostId()) return
  currentHostId = hostId
  currentGateway409Code = null
  currentGatewayErrorAt = 0
  consecutiveUnreachable = 0
  currentReportedState = 'connected'
  emit()
}

/**
 * Synchronize the main server's host state from `GET /api/v1/hosts`.
 * A `connected` snapshot clears a gateway error only when it was fetched AFTER that error
 * (`dataUpdatedAt > currentGatewayErrorAt`), so a stale cached snapshot never hides a fresh drop.
 */
export function syncMainHostState(hostId: string, state: HostState, dataUpdatedAt = Date.now()): void {
  if (hostId !== getActiveHostId()) return
  currentHostId = hostId
  currentReportedState = state
  if (state === 'connected' && dataUpdatedAt > currentGatewayErrorAt) {
    currentGateway409Code = null
    currentGatewayErrorAt = 0
    consecutiveUnreachable = 0
  }
  emit()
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
    consecutiveUnreachable = 0
    emit()
  }
}

export function useHostConnection(): HostConnectionSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, () => CONNECTED_SNAPSHOT)
}

/** True when viewing a remote host whose gateway/supervisor currently reports non-connected. */
export function useHostOffline(): boolean {
  return useHostConnection().offline
}

/** Reset module state for test isolation. */
export function resetHostConnectionForTests(): void {
  currentHostId = null
  currentGateway409Code = null
  currentGatewayErrorAt = 0
  consecutiveUnreachable = 0
  currentReportedState = null
  cachedSnapshot = CONNECTED_SNAPSHOT
}
