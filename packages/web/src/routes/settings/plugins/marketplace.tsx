import { usePackageTarget } from '@/api/package-target'
import { PuzzleIcon } from 'lucide-react'
import { useRef, useState } from 'react'
import type { InstalledPlugin } from '@open-mercato/cezar-api-client/contract/plugin-management'
import type { PluginMarketplaceEntry, PluginMarketplaceResponse } from '@open-mercato/cezar-api-client/contract/plugin-marketplace'
import { usePluginMarketplace, useRetryPluginMarketplace } from '@/api/plugin-marketplace'
import { useHealth } from '@/api/queries'
import { CenteredState } from '@/components/centered-state'
import { SearchIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { productCommand } from '@/lib/product-name'
import { cn } from '@/lib/utils'
import { useSettled } from '../use-settled'
import { DirectSource } from './direct-source'
import { MarketplaceFilters, matchesFilters, NO_FILTERS } from './marketplace-filters'
import { awaitsFirstAnswer, isUnavailable, MarketplaceList, SourceNotices } from './marketplace-list'
import { PluginSkeleton } from './plugin-skeleton'
import { RetryButton } from './retry-button'

const SEARCH_DELAY_MS = 300
/** The height of the loading rows with their status line. A shorter answer would shorten the page, and a scrolled page then moves the controls above. */
const RESULTS_HEIGHT = 'min-h-108.5'
const NO_ANSWER_YET = { data: undefined, error: null }

/** The search of the tab. The page holds it, so it outlives a look at the Installed tab. */
export function useMarketplaceSearch() {
  const [search, setSearch] = useState('')
  const [filters, setFilters] = useState(NO_FILTERS)
  return { search, setSearch, filters, setFilters }
}

/** What an entry can do besides its command. */
export interface EntryChanges {
  readonly busy: boolean
  readonly onReview: (source: string) => void
}

/** The plugins on npm and GitHub (spec 2026-12-25-plugin-marketplace § The page). */
export function Marketplace({ state: { search, setSearch, filters, setFilters }, changes, readOnly, installed }: {
  state: ReturnType<typeof useMarketplaceSearch>
  /** Absent when this cockpit cannot change plugins. */
  changes: EntryChanges | undefined
  /** The host operator allows no plugin changes here. */
  readOnly: boolean
  installed: readonly InstalledPlugin[]
}) {
  const query = useSettled(search.trim(), SEARCH_DELAY_MS)
  const results = useRef<HTMLElement>(null)
  const marketplace = usePluginMarketplace(query)
  const clear = () => {
    setSearch('')
    setFilters(NO_FILTERS)
    // The button goes away with the empty state.
    results.current?.focus()
  }
  const searching = marketplace.isFetching && marketplace.isPlaceholderData || query !== search.trim()
  const shown = marketplace.data?.entries.filter(entry => matchesFilters(entry, filters)) ?? []
  // The answer of the search before counts only while its plugins stay on the page.
  const { data: answer, error } = searching && shown.length === 0 ? NO_ANSWER_YET : marketplace
  const empty = answer !== undefined && shown.length === 0 && !awaitsFirstAnswer(answer)
  const narrowed = query !== '' || filters.tier !== 'all' || filters.compatibleOnly
  return (
    <>
      {readOnly ? (
        <p className="text-[13px] text-muted-foreground">
          To install a plugin, run its command in a terminal on the computer that runs Squawk, then restart <code>{productCommand()} serve</code>.
        </p>
      ) : null}
      <MarketplaceFilters search={search} onSearch={setSearch} filters={filters} onFilters={setFilters} />
      {changes ? <DirectSource {...changes} /> : null}
      <section ref={results} tabIndex={-1} aria-label="Marketplace results" aria-busy={searching || marketplace.isPending} className={cn('grid grid-cols-1 content-start gap-3 outline-hidden!', RESULTS_HEIGHT)}>
        <div className="flex flex-col gap-1">
          {/* The heading of an empty list says the same to the eye. */}
          <p role="status" className={cn('text-xs text-muted-foreground', empty && 'sr-only')}>{statusText(answer, searching, shown.length)}</p>
          <SourceNotices answer={answer} />
        </div>
        {answer && error ? <p role="alert" className="text-[13px] text-danger">The list did not refresh: {error.message}</p> : null}
        {!answer && error
          ? <CenteredState icon={<PuzzleIcon />} tone="danger" title="The plugin list did not load" subtitle={error.message} heading="h2"
              actions={<RetryButton pending={marketplace.isFetching} onRetry={() => { results.current?.focus(); void marketplace.refetch() }} />} />
          : <Results answer={answer} shown={shown} query={query} changes={changes} installed={installed} onClear={narrowed ? clear : undefined} />}
      </section>
    </>
  )
}

function statusText(answer: PluginMarketplaceResponse | undefined, searching: boolean, shown: number): string {
  if (searching) return 'Searching…'
  if (answer && isUnavailable(answer)) return ''
  if (!answer || awaitsFirstAnswer(answer)) return 'Loading plugins…'
  return shown === 1 ? '1 plugin' : `${shown} plugins`
}

function Results({ answer, shown, query, changes, installed, onClear }: {
  /** Absent while the page has nothing to say about this search yet. */
  answer: PluginMarketplaceResponse | undefined
  shown: readonly PluginMarketplaceEntry[]
  query: string
  changes: EntryChanges | undefined
  installed: readonly InstalledPlugin[]
  /** Present while a search or a filter narrows the list. */
  onClear: (() => void) | undefined
}) {
  const target = usePackageTarget()
  const health = useHealth(!target)
  const squawkVersion = target ? target.version : health.data?.version
  if (shown.length > 0) return <MarketplaceList entries={shown} squawkVersion={squawkVersion} changes={changes} installed={installed} />
  if (answer && isUnavailable(answer)) return <SourcesUnavailable query={query} refreshing={Object.values(answer.sources).some(source => source.refreshing)} />
  if (!answer || awaitsFirstAnswer(answer)) return <PluginSkeleton />
  return (
    <CenteredState icon={<SearchIcon />} title={onClear ? 'No plugins match' : 'No plugins found'} heading="h2"
      actions={onClear ? <Button type="button" variant="outline" onClick={onClear}>Clear search and filters</Button> : undefined} />
  )
}

function SourcesUnavailable({ query, refreshing }: { query: string; refreshing: boolean }) {
  const retry = useRetryPluginMarketplace()
  return (
    <CenteredState icon={<PuzzleIcon />} tone="danger" title="The plugin list is not available" heading="h2"
      subtitle="Squawk could not read npm or GitHub, and it has no saved results for this search."
      actions={<RetryButton pending={retry.isPending || refreshing} onRetry={() => retry.mutate(query)} />}>
      {retry.error ? <p role="alert" className="text-[13px] text-danger">{retry.error.message}</p> : null}
    </CenteredState>
  )
}
