import { bundledNavigation } from '@/test/navigation.testkit'
import type { QueryClient } from '@tanstack/react-query'
import type { Capabilities } from '@open-mercato/cezar-api-client'

import { queryKeys } from '@/api/queries'

/** Bundled feature capabilities reported by a default install (hearsay-tools/squawk#4570, hearsay-tools/squawk#4810, hearsay-tools/squawk#5313). */
export const BUNDLED_FEATURE_CAPABILITIES = {
  activity: true,
  reports: true,
  webhooks: true,
  workers: true,
  conversations: true,
} as const satisfies Partial<Capabilities>

/** Seed `queryKeys.health` with the bundled feature capabilities (or overrides). Returns the client. */
export function seedHealthCapabilities<Client extends QueryClient>(
  queryClient: Client,
  capabilities: Partial<Capabilities> = BUNDLED_FEATURE_CAPABILITIES,
  scope?: string | null,
): Client {
  queryClient.setQueryData(scope ? [scope, 'health'] : queryKeys.health, { capabilities, navigation: bundledNavigation({ activity: !!capabilities.activity, reports: !!capabilities.reports, automations: !!capabilities.automations }) })
  return queryClient
}
