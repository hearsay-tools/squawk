import type { HostGatewayErrorCode, HostProjectsEntry, HostState } from '@open-mercato/cezar-api-client'
import type { StatusDotShape, StatusDotTone } from '@/components/status-dot'

/**
 * Single visual and text presentation for every remote host state (spec
 * `.ai/specs/2026-11-30-multi-host-cockpit.md` § 6, hearsay-tools/squawk#4540).
 *
 * Every surface that shows a host state — project rail, project switch, offline banner, and
 * host-not-found page — reads here so one fact has one visual form everywhere.
 */
export interface HostStatePresentation {
  dotTone: StatusDotTone
  dotShape: StatusDotShape
  dotPulse: boolean
  label: string
  bannerTone: 'danger' | 'neutral'
}

const PRESENTATIONS: Record<HostState, HostStatePresentation> = {
  connected: {
    dotTone: 'success',
    dotShape: 'filled',
    dotPulse: false,
    label: 'Connected',
    bannerTone: 'neutral',
  },
  connecting: {
    dotTone: 'pending',
    dotShape: 'filled',
    dotPulse: true,
    label: 'Connecting',
    bannerTone: 'neutral',
  },
  unreachable: {
    dotTone: 'danger',
    dotShape: 'filled',
    dotPulse: false,
    label: 'Offline',
    bannerTone: 'danger',
  },
  paused: {
    dotTone: 'neutral',
    dotShape: 'ring',
    dotPulse: false,
    label: 'Paused',
    bannerTone: 'neutral',
  },
  'needs-node': {
    dotTone: 'danger',
    dotShape: 'ring',
    dotPulse: false,
    label: 'Needs Node.js',
    bannerTone: 'danger',
  },
  'version-mismatch': {
    dotTone: 'pending',
    dotShape: 'ring',
    dotPulse: false,
    label: 'Version mismatch',
    bannerTone: 'neutral',
  },
  'not-hosted': {
    dotTone: 'danger',
    dotShape: 'ring',
    dotPulse: false,
    label: 'Not hosted',
    bannerTone: 'danger',
  },
  'identity-changed': {
    dotTone: 'danger',
    dotShape: 'ring',
    dotPulse: false,
    label: 'Identity changed',
    bannerTone: 'danger',
  },
  'several-servers': {
    dotTone: 'pending',
    dotShape: 'ring',
    dotPulse: false,
    label: 'Multiple servers',
    bannerTone: 'neutral',
  },
  'cannot-persist': {
    dotTone: 'danger',
    dotShape: 'ring',
    dotPulse: false,
    label: 'Cannot persist',
    bannerTone: 'danger',
  },
}

export function hostStatePresentation(state: HostState): HostStatePresentation {
  return PRESENTATIONS[state]
}

const GATEWAY_CODE_TO_STATE: Partial<Record<HostGatewayErrorCode, Exclude<HostState, 'connected'>>> = {
  'host-unreachable': 'unreachable',
  'host-version-mismatch': 'version-mismatch',
  'host-not-hosted': 'not-hosted',
  'host-identity-changed': 'identity-changed',
  'host-several-servers': 'several-servers',
  'host-paused': 'paused',
}

/** Map a gateway error code to its host state, or `null` for non-offline protocol errors. */
export function hostStateFromGatewayError(
  code: HostGatewayErrorCode,
): Exclude<HostState, 'connected'> | null {
  return GATEWAY_CODE_TO_STATE[code] ?? null
}

/** Plain-English banner message for a non-connected host state (never exposes admin-only fields). */
export function hostOfflineMessage(opts: {
  hostId: string
  hostLabel: string
  state: Exclude<HostState, 'connected'>
}): string {
  const { hostId, hostLabel, state } = opts
  const suffix = 'Showing last known data — not live.'
  switch (state) {
    case 'connecting':
      return `Connecting to ${hostLabel}. ${suffix}`
    case 'unreachable':
      return `${hostLabel} is unreachable. ${suffix}`
    case 'paused':
      return `${hostLabel} is paused. Run hsq host start ${hostId} to reconnect. ${suffix}`
    case 'needs-node':
      return `${hostLabel} needs a supported Node.js version. ${suffix}`
    case 'version-mismatch':
      return `${hostLabel} runs a different Squawk version. Run hsq host update ${hostId} to align versions. ${suffix}`
    case 'not-hosted':
      return `${hostLabel} is not running in hosted mode. ${suffix}`
    case 'identity-changed':
      return `${hostLabel} identity changed. Confirm it with hsq host remove ${hostId} and hsq host add. ${suffix}`
    case 'several-servers':
      return `Several Squawk servers are running on ${hostLabel}. Pin one port to connect. ${suffix}`
    case 'cannot-persist':
      return `${hostLabel} cannot keep a server running after SSH disconnects. Enable linger on the host. ${suffix}`
  }
}

/** Did the last read of this host's projects fail? Its list is then missing, or an earlier one. */
export function projectsUnread({ projects, projectsSaved }: Pick<HostProjectsEntry, 'projects' | 'projectsSaved'>): boolean {
  return projects === null || projectsSaved === true
}

/**
 * `host` in a state that another read told. A host that left the state for a new try keeps it as
 * `previousState`. A list read before the host connected is an earlier one.
 */
export function withHostState(host: HostProjectsEntry, state: HostState): HostProjectsEntry {
  const previousState = state !== 'connecting' ? undefined : host.state === 'connecting' ? host.previousState : host.state
  if (state === host.state && previousState === host.previousState) return host
  const { previousState: _previousState, ...rest } = host
  return {
    ...rest,
    state,
    ...(previousState !== undefined ? { previousState } : {}),
    ...(state === 'connected' ? { projectsSaved: true as const } : {}),
  }
}

/** Deterministic alphabetical order by host label (case-insensitive, tie-broken by host id). */
export function orderHosts<T extends { id: string; label: string }>(hosts: readonly T[]): T[] {
  return [...hosts].sort((a, b) => {
    const byLabel = a.label.localeCompare(b.label, undefined, { sensitivity: 'base' })
    return byLabel !== 0 ? byLabel : a.id.localeCompare(b.id)
  })
}
