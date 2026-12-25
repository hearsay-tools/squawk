import { PuzzleIcon } from 'lucide-react'
import { useRef, useState } from 'react'
import type { PluginMarketplaceEntry, PluginMarketplaceResponse } from '@open-mercato/cezar-api-client/contract/plugin-marketplace'
import { useActiveHostStatus } from '@/api/hosts'
import { usePluginMarketplace, useRetryPluginMarketplace } from '@/api/plugin-marketplace'
import { useHealth } from '@/api/queries'
import { CenteredState } from '@/components/centered-state'
import { SearchIcon } from '@/components/design-icons'
import { Button } from '@/components/ui/button'
import { getActiveHostId } from '@/lib/host-context'
import { productCommand } from '@/lib/product-name'
import { cn } from '@/lib/utils'
import { useSettled } from '../use-settled'
import { InstallCommand } from './install-command'
import { MarketplaceFilters, matchesFilters, NO_FILTERS } from './marketplace-filters'
import { awaitsFirstAnswer, isUnavailable, MarketplaceList, MarketplaceSkeleton, SourceNotices } from './marketplace-list'

const SEARCH_DELAY_MS = 300
const NO_ANSWER_YET = { data: undefined, error: null }

/**
 * Global settings → Plugins (spec 2026-12-25-plugin-marketplace § The page). Each host manages its
 * own plugins, so for a remote host the page sends no request.
 */
export function PluginsSection() {
  return (
    <div data-slot="plugins-section" className="flex w-full flex-col gap-5">
      {getActiveHostId() === null ? <Marketplace /> : <RemoteHostPlugins />}
    </div>
  )
}

function RemoteHostPlugins() {
  const host = useActiveHostStatus()?.hostLabel
  return (
    <>
      <p className="text-[13px] text-foreground">
        <strong className="font-semibold">{host}</strong> manages its own plugins. To install a plugin there, run this command in a terminal on {host}, then restart <code>{productCommand()} serve</code>.
      </p>
      <InstallCommand command={`${productCommand()} plugins install <source>`} copyLabel="Copy the install command" />
      <p className="text-[13px] text-muted-foreground"><code>&lt;source&gt;</code> is the name of an npm package or the URL of a GitHub repository.</p>
    </>
  )
}

function Marketplace() {
  const [search, setSearch] = useState('')
  const [filters, setFilters] = useState(NO_FILTERS)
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
      <p className="text-[13px] text-muted-foreground">
        To install a plugin, run its command in a terminal on the computer that runs Squawk, then restart <code>{productCommand()} serve</code>.
      </p>
      <MarketplaceFilters search={search} onSearch={setSearch} filters={filters} onFilters={setFilters} />
      <section ref={results} tabIndex={-1} aria-label="Marketplace results" aria-busy={searching || marketplace.isPending} className="flex flex-col gap-3 outline-none">
        <div className="flex flex-col gap-1">
          {/* The heading of an empty list says the same to the eye. */}
          <p role="status" className={cn('text-xs text-muted-foreground', empty && 'sr-only')}>{statusText(answer, searching, shown.length)}</p>
          <SourceNotices answer={answer} />
        </div>
        {answer && error ? <p role="alert" className="text-[13px] text-danger">The list did not refresh: {error.message}</p> : null}
        {!answer && error
          ? <CenteredState icon={<PuzzleIcon />} tone="danger" title="The plugin list did not load" subtitle={error.message} heading="h2"
              actions={<RetryButton pending={marketplace.isFetching} onRetry={() => { results.current?.focus(); void marketplace.refetch() }} />} />
          : <Results answer={answer} shown={shown} query={query} onClear={narrowed ? clear : undefined} />}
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

function Results({ answer, shown, query, onClear }: {
  /** Absent while the page has nothing to say about this search yet. */
  answer: PluginMarketplaceResponse | undefined
  shown: readonly PluginMarketplaceEntry[]
  query: string
  /** Present while a search or a filter narrows the list. */
  onClear: (() => void) | undefined
}) {
  const squawkVersion = useHealth().data?.version
  if (shown.length > 0) return <MarketplaceList entries={shown} squawkVersion={squawkVersion} />
  if (answer && isUnavailable(answer)) return <SourcesUnavailable query={query} refreshing={Object.values(answer.sources).some(source => source.refreshing)} />
  if (!answer || awaitsFirstAnswer(answer)) return <MarketplaceSkeleton />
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

/** It keeps the focus while the retry runs. */
function RetryButton({ pending, onRetry }: { pending: boolean; onRetry: () => void }) {
  return <Button type="button" variant="outline" aria-disabled={pending} onClick={() => { if (!pending) onRetry() }}>{pending ? 'Retrying…' : 'Retry'}</Button>
}
