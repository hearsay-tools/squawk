import type { PluginMarketplaceEntry, PluginMarketplaceResponse, PluginMarketplaceSource } from '@open-mercato/cezar-api-client/contract/plugin-marketplace'
import { Skeleton } from '@/components/ui/skeleton'
import { checkTimeText } from '@/lib/format'
import { MarketplaceEntry } from './marketplace-entry'

const SOURCE_LABEL = { npm: 'npm', github: 'GitHub' } as const satisfies Record<keyof PluginMarketplaceResponse['sources'], string>

const isDown = ({ state }: PluginMarketplaceSource) => state === 'offline' || state === 'rate-limited'

/** No source ever answered this search, and none can now. */
export function isUnavailable({ entries, sources }: PluginMarketplaceResponse): boolean {
  return entries.length === 0 && Object.values(sources).every(source => isDown(source) && source.syncedAt === null)
}

/** Nothing to show yet, and a source is still on its first read. */
export function awaitsFirstAnswer({ entries, sources }: PluginMarketplaceResponse): boolean {
  return entries.length === 0 && Object.values(sources).some(source => source.refreshing && source.syncedAt === null)
}

function sourceText(label: string, { state, syncedAt, retryAt }: PluginMarketplaceSource): string | null {
  const problem = state === 'rate-limited' ? `${label} accepts no more requests at the moment.`
    : state === 'offline' ? `${label} did not answer.` : null
  if (problem === null) return null
  return [
    problem,
    syncedAt === null ? null : `Its results are from ${checkTimeText(new Date(syncedAt))}.`,
    retryAt === null ? null : `Next try: ${checkTimeText(new Date(retryAt))}.`,
  ].filter(part => part !== null).join(' ')
}

/** One line for each source whose results are missing or old. The list itself loads without a line. */
export function SourceNotices({ answer }: { answer: PluginMarketplaceResponse | undefined }) {
  const loading = !answer || awaitsFirstAnswer(answer)
  const lines = !answer ? [] : (['npm', 'github'] as const).flatMap(id => {
    const label = SOURCE_LABEL[id]
    const source = answer.sources[id]
    const text = sourceText(label, source) ?? (!loading && source.refreshing && source.syncedAt === null ? `${label} has not answered yet.` : null)
    return text === null ? [] : [{ id, text }]
  })
  return (
    <div role="status">
      {lines.map(({ id, text }) => <p key={id} data-slot="plugin-source-notice" data-source={id} className="text-[13px] text-foreground">{text}</p>)}
    </div>
  )
}

export function MarketplaceList({ entries, squawkVersion }: { entries: readonly PluginMarketplaceEntry[]; squawkVersion: string | undefined }) {
  return (
    <ul aria-label="Plugins" className="flex flex-col gap-3">
      {entries.map(entry => <MarketplaceEntry key={entry.id} entry={entry} squawkVersion={squawkVersion} />)}
    </ul>
  )
}

export function MarketplaceSkeleton() {
  return (
    <div data-slot="plugins-skeleton" aria-hidden="true" className="flex flex-col gap-3">
      {[0, 1, 2].map(row => (
        <div key={row} className="flex flex-col gap-3 rounded-md border border-border px-3.5 py-3">
          <Skeleton className="h-5 w-1/2" />
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-10 w-full" />
        </div>
      ))}
    </div>
  )
}
