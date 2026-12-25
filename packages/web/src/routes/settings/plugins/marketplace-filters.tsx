import type { PluginMarketplaceEntry } from '@open-mercato/cezar-api-client/contract/plugin-marketplace'
import { MARKETPLACE_QUERY_MAX } from '@open-mercato/cezar-api-client/contract/plugin-marketplace'
import { SearchIcon } from '@/components/design-icons'
import { SegmentedControl } from '@/components/facet-filter'
import { SwitchRow } from '@/components/switch-row'
import { Input } from '@/components/ui/input'

export interface PluginFilters {
  tier: 'all' | PluginMarketplaceEntry['tier']
  compatibleOnly: boolean
}

export const NO_FILTERS: PluginFilters = { tier: 'all', compatibleOnly: false }

export function matchesFilters(entry: PluginMarketplaceEntry, { tier, compatibleOnly }: PluginFilters): boolean {
  return (tier === 'all' || entry.tier === tier) && (!compatibleOnly || entry.compatible)
}

const TIERS = [{ value: 'all', label: 'All' }, { value: 'official', label: 'Official' }, { value: 'third-party', label: 'Third-party' }] as const

export function MarketplaceFilters({ search, onSearch, filters, onFilters }: {
  search: string
  onSearch: (search: string) => void
  filters: PluginFilters
  onFilters: (filters: PluginFilters) => void
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="relative">
        <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="search"
          data-slot="plugin-search"
          aria-label="Search plugins"
          placeholder="Search plugins"
          autoCapitalize="none"
          spellCheck={false}
          maxLength={MARKETPLACE_QUERY_MAX}
          value={search}
          onChange={event => onSearch(event.target.value)}
          className="pl-9"
        />
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-1">
        <SegmentedControl slot="plugin-tier-filter" label="Who made the plugin" size="touch" value={filters.tier} options={TIERS} onChange={tier => onFilters({ ...filters, tier })} />
        <SwitchRow slot="plugin-compatible-filter" label="Compatible only" dense on={filters.compatibleOnly} onChange={compatibleOnly => onFilters({ ...filters, compatibleOnly })} />
      </div>
    </div>
  )
}
