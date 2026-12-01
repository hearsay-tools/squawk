import { getActiveHostId } from './host-context'

/**
 * Per-host client storage helper (spec `.ai/specs/2026-11-30-multi-host-cockpit.md`
 * § State restore cases, hearsay-tools/squawk#4540).
 *
 * Derives the host scope from `getActiveHostId()` (which reads the configured API base, never
 * `window.location.pathname`).
 *
 * Key format:
 * - Local server (`hostId === null`): the bare `baseKey` unchanged so saved state is preserved
 *   across upgrades.
 * - Remote host (`hostId !== null`): `cez-host:<encodedHostId>:<baseKey>`.
 */
export const HOST_STORAGE_PREFIX = 'cez-host:'

/** Scope a per-server browser storage key to an explicit host (`null` = local server). */
export function hostScopedStorageKey(hostId: string | null, baseKey: string): string {
  if (hostId === null) return baseKey
  return `${HOST_STORAGE_PREFIX}${encodeURIComponent(hostId)}:${baseKey}`
}

/** Scope a per-server browser storage key to the active host. */
export function hostStorageKey(baseKey: string): string {
  return hostScopedStorageKey(getActiveHostId(), baseKey)
}

/** True when `storageKey` matches `baseKey` (or `baseKey:` prefix) on local or any remote host. */
export function matchesHostStorageKey(storageKey: string, baseKey: string, allowPrefix = false): boolean {
  const bareMatch = storageKey === baseKey || (allowPrefix && storageKey.startsWith(`${baseKey}:`))
  if (bareMatch) return true
  if (!storageKey.startsWith(HOST_STORAGE_PREFIX)) return false
  const rest = storageKey.slice(HOST_STORAGE_PREFIX.length)
  const sep = rest.indexOf(':')
  if (sep <= 0) return false
  const inner = rest.slice(sep + 1)
  return inner === baseKey || (allowPrefix && inner.startsWith(`${baseKey}:`))
}
