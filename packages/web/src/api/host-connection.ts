import { useSyncExternalStore } from 'react'

import type { HostGatewayErrorCode, HostState } from '@open-mercato/cezar-api-client'
import { hostGatewayErrorResponseSchema } from '@open-mercato/cezar-api-client/contract/hosts'
import { deriveHostIdFromApiBase, getActiveHostId } from '@/lib/host-context'
import { hostStateFromGatewayError } from '@/lib/host-state'

/**
 * Tracks live gateway connection state for the active remote host (spec § Architecture 4,
 * hearsay-tools/squawk#4540).
 *
 * Updated whenever any HTTP request to `/api/v1/hosts/<hostId>/api/v1/*` answers with a gateway
 * error (`hostGatewayErrorResponseSchema`) or succeeds (`2xx`), and synchronized with the main
 * server's `GET /api/v1/hosts` status snapshot so the offline banner appears immediately on
 * tunnel drop and clears automatically on reconnect without a page reload.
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
let currentGatewayCode: HostGatewayErrorCode | null = null
let currentGatewayErrorAt = 0
let currentReportedState: HostState | null = null
let cachedSnapshot: HostConnectionSnapshot = CONNECTED_SNAPSHOT

const listeners = new Set<() => void>()

function recompute(): void {
  const activeHostId = getActiveHostId()
  if (activeHostId === null) {
    currentHostId = null
    currentGatewayCode = null
    currentReportedState = null
    cachedSnapshot = CONNECTED_SNAPSHOT
    return
  }
  if (currentHostId !== activeHostId) {
    currentHostId = activeHostId
    currentGatewayCode = null
    currentReportedState = null
  }
  const gatewayOffline = currentGatewayCode !== null && hostStateFromGatewayError(currentGatewayCode) !== null
  const stateOffline = currentReportedState !== null && currentReportedState !== 'connected'
  cachedSnapshot = {
    hostId: activeHostId,
    gatewayCode: currentGatewayCode,
    reportedState: currentReportedState,
    offline: gatewayOffline || stateOffline,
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

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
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

/** Record an offline-class gateway error observed for `hostId`. */
export function reportHostGatewayError(hostId: string, code: HostGatewayErrorCode): void {
  if (hostId !== getActiveHostId()) return
  if (hostStateFromGatewayError(code) === null) return
  currentHostId = hostId
  currentGatewayCode = code
  currentGatewayErrorAt = Date.now()
  emit()
}

/** Record a successful `2xx` gateway response for `hostId`, clearing any offline mark. */
export function reportHostConnected(hostId: string): void {
  if (hostId !== getActiveHostId()) return
  currentHostId = hostId
  currentGatewayCode = null
  currentGatewayErrorAt = 0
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
    currentGatewayCode = null
    currentGatewayErrorAt = 0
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
  const gatewayPrefix = `/api/v1/hosts/${encodeURIComponent(activeHostId)}/api/v1/`
  const idx = url.indexOf(gatewayPrefix)
  if (idx === -1) {
    // Also check normalized apiBase match (e.g. direct hostId derivation).
    const maybeBase = url.split('/api/v1/')[0] ?? ''
    if (deriveHostIdFromApiBase(maybeBase) !== activeHostId) return
  }
  if (response.ok) {
    reportHostConnected(activeHostId)
    return
  }
  if (response.status === 502 || response.status === 409) {
    const code = parseHostGatewayErrorCode(parsedErrorBody)
    if (code !== null) reportHostGatewayError(activeHostId, code)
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
  currentGatewayCode = null
  currentGatewayErrorAt = 0
  currentReportedState = null
  cachedSnapshot = CONNECTED_SNAPSHOT
}
