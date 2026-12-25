import type { InstalledPlugin } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { Badge } from '@/components/ui/badge'

const TIER_LABEL = {
  official: 'Official', 'third-party': 'Third-party', bundled: 'Bundled', local: 'Local',
} as const satisfies Record<NonNullable<InstalledPlugin['tier']>, string>

/** Who made a plugin. `nameOnly`: the tier repeats the name of the source, and nothing proved it here. */
export function TierBadge({ tier, nameOnly = false }: { tier: NonNullable<InstalledPlugin['tier']>; nameOnly?: boolean }) {
  const proved = tier === 'official' && !nameOnly
  return <Badge variant={proved ? 'default' : 'outline'} data-slot="plugin-tier">{tier === 'official' && nameOnly ? 'Official name' : TIER_LABEL[tier]}</Badge>
}
