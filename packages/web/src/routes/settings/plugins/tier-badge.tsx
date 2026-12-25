import type { InstalledPlugin } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { Badge } from '@/components/ui/badge'

const TIER_LABEL = {
  official: 'Official', 'third-party': 'Third-party', bundled: 'Bundled', local: 'Local',
} as const satisfies Record<NonNullable<InstalledPlugin['tier']>, string>

/** Who made a plugin. */
export function TierBadge({ tier }: { tier: NonNullable<InstalledPlugin['tier']> }) {
  return <Badge variant={tier === 'official' ? 'default' : 'outline'} data-slot="plugin-tier">{TIER_LABEL[tier]}</Badge>
}
