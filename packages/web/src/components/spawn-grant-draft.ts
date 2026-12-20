import type { ConfiguredSpawnGrant } from '@open-mercato/cezar-api-client/contract/spawn-grant'

export type WorkspaceKindsChoice = 'both' | 'shared' | 'owned-isolated' | 'none'
export type HopKey = 'hop1' | 'hop2' | 'hop3'

export interface HopDraft {
  readonly kinds: WorkspaceKindsChoice
  readonly live: string
}

export interface SpawnGrantDraft {
  readonly hop1: HopDraft
  readonly hop2: HopDraft
  readonly hop3: HopDraft
}

export const MAX_LIVE_WORKERS = 32
export const FAMILY_CREATION_CAP = 1024

export const DEFAULT_SPAWN_GRANT: ConfiguredSpawnGrant = {
  kinds: ['owned-isolated', 'shared'],
  live: MAX_LIVE_WORKERS,
  children: { kinds: ['shared'], live: 1 },
}

export const WORKSPACE_KIND_OPTIONS: ReadonlyArray<{ value: WorkspaceKindsChoice; label: string }> = [
  { value: 'both', label: 'Isolated worktree & shared workspace' },
  { value: 'shared', label: 'Shared workspace only' },
  { value: 'owned-isolated', label: 'Isolated worktree only' },
  { value: 'none', label: 'Disabled (no spawning)' },
]

export function kindsToChoice(kinds: readonly ('owned-isolated' | 'shared')[]): WorkspaceKindsChoice {
  const hasIsolated = kinds.includes('owned-isolated')
  const hasShared = kinds.includes('shared')
  if (hasIsolated && hasShared) return 'both'
  if (hasShared) return 'shared'
  if (hasIsolated) return 'owned-isolated'
  return 'none'
}

export function choiceToKinds(choice: WorkspaceKindsChoice): ('owned-isolated' | 'shared')[] {
  if (choice === 'both') return ['owned-isolated', 'shared']
  if (choice === 'shared') return ['shared']
  if (choice === 'owned-isolated') return ['owned-isolated']
  return []
}

export function grantToDraft(grant: ConfiguredSpawnGrant): SpawnGrantDraft {
  const hop2 = grant.children
  const hop3 = hop2?.children
  return {
    hop1: { kinds: kindsToChoice(grant.kinds), live: String(grant.live) },
    hop2: hop2 ? { kinds: kindsToChoice(hop2.kinds), live: String(hop2.live) } : { kinds: 'none', live: '0' },
    hop3: hop3 ? { kinds: kindsToChoice(hop3.kinds), live: String(hop3.live) } : { kinds: 'none', live: '0' },
  }
}

export function parseLiveCap(raw: string): number | null {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return null
  const value = Number(trimmed)
  return Number.isSafeInteger(value) && value >= 0 && value <= MAX_LIVE_WORKERS ? value : null
}

export function hopAllowsSpawning(hop: HopDraft): boolean {
  return hop.kinds !== 'none' && (parseLiveCap(hop.live) ?? 0) > 0
}

export function updateHopKinds(draft: SpawnGrantDraft, key: HopKey, next: WorkspaceKindsChoice): SpawnGrantDraft {
  const current = draft[key]
  if (next === 'none') return { ...draft, [key]: { kinds: 'none', live: '0' } }
  const currentLive = parseLiveCap(current.live)
  const nextLive = current.kinds === 'none' || currentLive === 0 || currentLive === null
    ? (key === 'hop1' ? String(MAX_LIVE_WORKERS) : '1')
    : current.live
  return { ...draft, [key]: { kinds: next, live: nextLive } }
}

export function updateHopLive(draft: SpawnGrantDraft, key: HopKey, live: string): SpawnGrantDraft {
  return { ...draft, [key]: { ...draft[key], live } }
}

const LIVE_ERROR = `Enter a whole number from 0 to ${MAX_LIVE_WORKERS}.`

function readHopLive(hop: HopDraft): { live: number; error?: string } {
  if (hop.kinds === 'none') return { live: 0 }
  const parsed = parseLiveCap(hop.live)
  return parsed === null ? { live: 0, error: LIVE_ERROR } : { live: parsed }
}

export function draftToGrant(draft: SpawnGrantDraft): {
  grant?: ConfiguredSpawnGrant
  errors: Partial<Record<HopKey, string>>
} {
  const errors: Partial<Record<HopKey, string>> = {}
  const r1 = readHopLive(draft.hop1)
  if (r1.error) errors.hop1 = r1.error

  const hop2Allowed = !r1.error && draft.hop1.kinds !== 'none' && r1.live > 0
  const r2 = hop2Allowed ? readHopLive(draft.hop2) : { live: 0 }
  if (r2.error) errors.hop2 = r2.error

  const hop3Allowed = hop2Allowed && !r2.error && draft.hop2.kinds !== 'none' && r2.live > 0
  const r3 = hop3Allowed ? readHopLive(draft.hop3) : { live: 0 }
  if (r3.error) errors.hop3 = r3.error

  if (Object.keys(errors).length > 0) return { errors }

  const childrenHop3 = hop3Allowed && draft.hop3.kinds !== 'none'
    ? { kinds: choiceToKinds(draft.hop3.kinds), live: r3.live }
    : undefined
  const childrenHop2 = hop2Allowed && draft.hop2.kinds !== 'none'
    ? {
      kinds: choiceToKinds(draft.hop2.kinds),
      live: r2.live,
      ...(childrenHop3 ? { children: childrenHop3 } : {}),
    }
    : undefined
  return {
    grant: {
      kinds: choiceToKinds(draft.hop1.kinds),
      live: r1.live,
      ...(childrenHop2 ? { children: childrenHop2 } : {}),
    },
    errors,
  }
}

export function normalizeGrant(grant: ConfiguredSpawnGrant): ConfiguredSpawnGrant {
  return draftToGrant(grantToDraft(grant)).grant ?? DEFAULT_SPAWN_GRANT
}

export function sameSpawnGrant(a: ConfiguredSpawnGrant, b: ConfiguredSpawnGrant): boolean {
  return JSON.stringify(normalizeGrant(a)) === JSON.stringify(normalizeGrant(b))
}

export function isDefaultSpawnGrant(grant: ConfiguredSpawnGrant): boolean {
  return sameSpawnGrant(grant, DEFAULT_SPAWN_GRANT)
}

export function effectiveDepthSummary(grant: ConfiguredSpawnGrant): string {
  const hop1Active = grant.kinds.length > 0 && grant.live > 0
  if (!hop1Active) return 'Root only · no workers'
  const hop2 = grant.children
  const hop2Active = hop2 !== undefined && hop2.kinds.length > 0 && hop2.live > 0
  if (!hop2Active) return '1 hop · Root → L1'
  const hop3 = hop2.children
  const hop3Active = hop3 !== undefined && hop3.kinds.length > 0 && hop3.live > 0
  if (!hop3Active) return '2 hops · Root → L1 → L2'
  return '3 hops · Root → L1 → L2 → L3'
}

/** Shared pure helpers exported to plugin screens through `cockpit-kit`. */
export const spawnGrantDraft = Object.freeze({
  DEFAULT_SPAWN_GRANT,
  FAMILY_CREATION_CAP,
  MAX_LIVE_WORKERS,
  draftToGrant,
  effectiveDepthSummary,
  grantToDraft,
  isDefaultSpawnGrant,
  sameSpawnGrant,
  updateHopKinds,
  updateHopLive,
})
