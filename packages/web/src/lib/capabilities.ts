import { useEffect, useRef } from 'react'
import type { HealthResponse } from '@open-mercato/cezar-api-client'

import { useHealth } from '@/api/queries'
import { isHostPrefixed } from './host-context'
import type { ProjectRouteMatcher } from './project-route-matcher'

type HealthCapabilities = { capabilities?: Partial<HealthResponse['capabilities']> | undefined } | null | undefined

/**
 * The one browser-side reading of `capabilities.automations` (hearsay-tools/squawk#1401). Every
 * Automations entry asks here: the nav item, the ⌘K view, the sidebar tab, the Tasks-page origin
 * chip, the prompt templates, the automation names and the Automations page.
 *
 * Only a health payload that says `automations: true` makes them available. A payload without
 * the field, `false`, and no payload yet all read as unavailable, so no entry appears before the
 * server has answered and none of them disappears again once it has.
 */
export function automationsAvailable(health: HealthCapabilities): boolean {
  return health?.capabilities?.automations === true
}

/**
 * `unknown` until this component has seen a health payload; after that:
 * - `available`: `capabilities.automations === true`
 * - `disabled`: `capabilities.automations === false` (`HSQ_AUTOMATIONS=0`)
 * - `absent`: `capabilities.automations === undefined` (automations feature not loaded)
 */
export type AutomationsAvailability = 'unknown' | 'available' | 'disabled' | 'absent'

/**
 * `unknown` until this component has seen a health payload; after that:
 * - `available`: the bundled feature capability is `true`
 * - `absent`: the bundled feature capability is not `true` (feature folder absent)
 */
export type FeatureAvailability = 'unknown' | 'available' | 'absent'

/**
 * The last health payload this component committed. A refetch that fails, or a project switch
 * whose health has not loaded yet, keeps the previous answer instead of resetting to `unknown`
 * until the payload returns. Only a committed render records the payload: a render React discards
 * leaves the kept answer alone.
 */
function useLastKnownHealth(): HealthResponse | undefined {
  const health = useHealth().data
  const lastKnown = useRef<HealthResponse | undefined>(undefined)
  useEffect(() => { if (health) lastKnown.current = health }, [health])
  return health ?? lastKnown.current
}

/**
 * The availability from the last health payload this component committed. A refetch that fails,
 * or a project switch whose health has not loaded yet, keeps the previous answer instead of
 * hiding every entry until the payload returns. Only a committed render records the payload: a
 * render React discards leaves the kept answer alone.
 */
export function useAutomationsAvailability(): AutomationsAvailability {
  const known = useLastKnownHealth()
  if (!known) return 'unknown'
  const flag = known.capabilities?.automations
  if (flag === true) return 'available'
  if (flag === false) return 'disabled'
  return 'absent'
}

/** `useAutomationsAvailability`, with `unknown` read as unavailable. */
export function useAutomationsAvailable(): boolean {
  return useAutomationsAvailability() === 'available'
}

/**
 * The one browser-side reading of `capabilities.reports` (hearsay-tools/squawk#4570).
 * Reports has no off switch: a health payload with `reports: true` is `available`, any other
 * health payload is `absent`, and no payload yet is `unknown`.
 */
export function reportsAvailability(health: HealthCapabilities): FeatureAvailability {
  if (!health) return 'unknown'
  return health.capabilities?.reports === true ? 'available' : 'absent'
}

/** True only when a health payload explicitly says `capabilities.reports === true`. */
export function reportsAvailable(health: HealthCapabilities): boolean {
  return reportsAvailability(health) === 'available'
}

/** Reports availability from the last committed health payload. */
export function useReportsAvailability(): FeatureAvailability {
  return reportsAvailability(useLastKnownHealth())
}

/**
 * The one browser-side reading of `capabilities.activity` (hearsay-tools/squawk#5313).
 * Activity has no off switch: a health payload with `activity: true` is `available`, any other
 * health payload is `absent`, and no payload yet is `unknown`. An Activity view waits on `unknown`
 * before it reads `/workspace/activity` or subscribes to an `activity:` topic.
 */
export function activityAvailability(health: HealthCapabilities): FeatureAvailability {
  if (!health) return 'unknown'
  return health.capabilities?.activity === true ? 'available' : 'absent'
}

/** True only when a health payload explicitly says `capabilities.activity === true`. */
export function activityAvailable(health: HealthCapabilities): boolean {
  return activityAvailability(health) === 'available'
}

/** Activity availability from the last committed health payload. */
export function useActivityAvailability(): FeatureAvailability {
  return activityAvailability(useLastKnownHealth())
}

/**
 * Whether a remembered project page can render, judged by the bundled feature that serves it. A
 * remembered location (the bare-root restore, the rail and the palette) is usable only while this
 * is `available`: `absent` would land on Not Found, and `unknown` cannot promise anything else.
 * `route` is the router's own match (`matchProjectRoute`), so every spelling it routes
 * (`Activity`, a trailing slash) is judged alike; the caller matches once and passes it in. A page
 * no bundled feature serves and an unrouted path (`null`) are `available` here; their own checks
 * decide them.
 */
export function rememberedPageAvailability(
  route: ReturnType<ProjectRouteMatcher>,
  activity: FeatureAvailability,
): FeatureAvailability {
  return route?.pattern === '/activity' ? activity : 'available'
}

/**
 * The one browser-side reading of `capabilities.webhooks` (hearsay-tools/squawk#4570).
 * Webhooks has no off switch: a health payload with `webhooks: true` is `available`, any other
 * health payload is `absent`, and no payload yet is `unknown`.
 */
export function webhooksAvailability(health: HealthCapabilities): FeatureAvailability {
  if (!health) return 'unknown'
  return health.capabilities?.webhooks === true ? 'available' : 'absent'
}

/** True only when a health payload explicitly says `capabilities.webhooks === true`. */
export function webhooksAvailable(health: HealthCapabilities): boolean {
  return webhooksAvailability(health) === 'available'
}

/** Webhooks availability from the last committed health payload. */
export function useWebhooksAvailability(): FeatureAvailability {
  return webhooksAvailability(useLastKnownHealth())
}

/**
 * The one browser-side reading of `capabilities.workers` (hearsay-tools/squawk#4810).
 * Workers has no off switch: a health payload with `workers: true` is `available`, any other
 * health payload is `absent`, and no payload yet is `unknown`.
 */
export function workersAvailability(health: HealthCapabilities): FeatureAvailability {
  if (!health) return 'unknown'
  return health.capabilities?.workers === true ? 'available' : 'absent'
}

/** True only when a health payload explicitly says `capabilities.workers === true`. */
export function workersAvailable(health: HealthCapabilities): boolean {
  return workersAvailability(health) === 'available'
}

/** Workers availability from the last committed health payload. */
export function useWorkersAvailability(): FeatureAvailability {
  return workersAvailability(useLastKnownHealth())
}

/**
 * The one browser-side reading of `capabilities.conversations` (hearsay-tools/squawk#4810).
 * Conversations has no off switch: a health payload with `conversations: true` is `available`,
 * any other health payload is `absent`, and no payload yet is `unknown`.
 */
export function conversationsAvailability(health: HealthCapabilities): FeatureAvailability {
  if (!health) return 'unknown'
  return health.capabilities?.conversations === true ? 'available' : 'absent'
}

/** True only when a health payload explicitly says `capabilities.conversations === true`. */
export function conversationsAvailable(health: HealthCapabilities): boolean {
  return conversationsAvailability(health) === 'available'
}

/** Conversations availability from the last committed health payload. */
export function useConversationsAvailability(): FeatureAvailability {
  return conversationsAvailability(useLastKnownHealth())
}

/**
 * Live preview is hidden under a remote host prefix (spec § Out of scope & § Architecture 4,
 * hearsay-tools/squawk#4540): the preview socket targets the page's own host and the gateway
 * forwards no WebSocket upgrades.
 */
export function previewAvailable(health: HealthCapabilities): boolean {
  return !isHostPrefixed() && health?.capabilities?.preview === true
}
