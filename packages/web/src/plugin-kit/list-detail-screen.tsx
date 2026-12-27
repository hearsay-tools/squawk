import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useInfiniteQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useLocation, useNavigationType } from 'react-router'
import { ArrowUpRightIcon, ChevronRightIcon, EyeIcon, FileTextIcon } from 'lucide-react'
import { useHealth } from '@/api/queries'
import { SearchIcon } from '@/components/design-icons'
import { RelativeTime } from '@/components/data-primitives'
import { Pill } from '@/components/pill'
import { PageShellEmptyState, PageShellSparseFooter, PageShellSplitPane, SplitPage, pageShellDensity, useSplitCapacity } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useCapabilityAvailability } from '@/lib/capabilities'
import { Link } from '@/lib/project-router'
import { usePageEntryKey } from '@/lib/new-task-panel'
import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { cn } from '@/lib/utils'
import { NotFoundRoute } from '@/routes/not-found'
import { DetailBody, ListDetailReader, ReaderBack } from './list-detail-reader'
import { useListFence, type LiveListFence } from './live-list-fence'
import type { ListDetailItem, ListDetailScreenProps as Props } from './public'
import './list-detail-screen.css'

type Position = { entry: string; scroll: number; row: string; pages: number }
const positions = new WeakMap<QueryClient, Map<string, Position>>()
const scrollClass = 'min-h-0 flex-1 overflow-y-auto overscroll-contain'

function Status({ loadingText, errorTitle, result }: {
  loadingText?: string | undefined; errorTitle?: string | undefined
  result: { error: Error | null; isFetching: boolean; refetch: () => unknown }
}) {
  if (!result.error || result.isFetching) return <p role="status" className="py-4 text-sm text-muted-foreground">{loadingText ?? 'Loading…'}</p>
  return (
    <div role="alert" className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5">
      <p className="text-sm font-medium text-foreground">{errorTitle ?? 'Could not load items'}</p>
      <p className="text-sm text-muted-foreground">{result.error.message}</p>
      <Button variant="outline" onClick={() => void result.refetch()}>Retry</Button>
    </div>
  )
}

export function ListDetailScreen<T extends ListDetailItem>(config: Props<T>) {
  return config.capability ? <Gate config={config} name={config.capability} /> : <Shelf {...config} />
}

function Gate<T extends ListDetailItem>({ config, name }: { config: Props<T>; name: string }) {
  const availability = useCapabilityAvailability(name)
  const health = useHealth()
  if (availability === 'unknown') return (
    <SplitPage route={config.route} density="full" fillHeight bodyClassName="gap-4" header={{ title: config.title, subtitle: config.subtitle }}>
      <div data-slot={config.slots?.list ?? 'list-detail-list'} className={scrollClass}>
        <Status result={health} {...config} />
      </div>
    </SplitPage>
  )
  return availability === 'available' ? <Shelf {...config} /> : <NotFoundRoute />
}

function usePages<T extends ListDetailItem>(config: Props<T>, q: string, fence: LiveListFence<T>) {
  const base = fence.key
  return useInfiniteQuery({
    queryKey: [...base, 'list', q],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => fence.read(q, signal, () => config.fetchPage(q, pageParam, signal)),
    getNextPageParam: page => page.nextCursor ?? undefined,
    placeholderData: (previous, query) => base.every((part, i) => query?.queryKey[i] === part) ? previous : undefined,
    staleTime: 0, refetchOnWindowFocus: true,
  })
}

function usePosition<T extends ListDetailItem>(result: ReturnType<typeof usePages<T>>, scroller: RefObject<HTMLDivElement | null>) {
  const client = useQueryClient()
  const location = useLocation()
  const entry = usePageEntryKey()
  const key = location.pathname + location.search
  const navigation = useNavigationType()
  // useLeaveReader pushes the recorded source when the browser cannot skip frame history.
  const fallback = (location.state as { filesRestoreKey?: unknown } | null)?.filesRestoreKey
  const restored = useRef('')
  const pages = result.data?.pages.length
  useLayoutEffect(() => {
    if (!pages || result.isPlaceholderData || restored.current === entry || !scroller.current) return
    const saved = positions.get(client)?.get(key)
    const list = scroller.current
    if (!saved || (navigation !== 'POP' && saved.entry !== fallback) || result.isFetchNextPageError) {
      restored.current = entry
      list.scrollTop = 0
      return
    }
    const row = Array.from(list.querySelectorAll<HTMLAnchorElement>('a[data-item-id]')).find(el => el.dataset.itemId === saved.row)
    if ((!row || pages < saved.pages) && result.hasNextPage) {
      if (!result.isFetching) void result.fetchNextPage()
      return
    }
    restored.current = entry
    list.scrollTop = row ? saved.scroll : 0
    row?.focus({ preventScroll: true })
  }, [client, fallback, key, entry, navigation, pages, result, scroller])
  return {
    remember(row: string) {
      const entries = positions.get(client) ?? new Map<string, Position>()
      entries.set(key, { entry, row, pages: pages ?? 1, scroll: scroller.current?.scrollTop ?? 0 })
      positions.set(client, entries)
    },
    clear(next: URLSearchParams) {
      positions.get(client)?.delete(key)
      positions.get(client)?.delete(location.pathname + (next.size ? `?${next}` : ''))
    },
  }
}

const previewKey = (item: ListDetailItem) => item.previewKey ?? item.id

function Shelf<T extends ListDetailItem>(config: Props<T>) {
  const fence = useListFence(config)
  const base = fence.key
  const [params, write] = useSearchParamsWriter()
  const q = (params.get('q') ?? '').slice(0, config.searchMaxLength)
  const result = usePages(config, q, fence)
  const items = result.data?.pages.flatMap(page => page.items) ?? []
  const reader = !config.openTo && params.get('reader')
  if (reader) {
    const opened = !result.isPlaceholderData && items.find(item => item.id === reader)
    return opened ? <ListDetailReader key={opened.id} item={opened} config={config} base={base} />
      : <ResolveReader result={result} />
  }
  return <ShelfContent config={config} items={items} base={base} result={result} q={q} write={write} />
}

/** Cold links have no cached page count. Resolve the id until the cursor ends or a read fails. */
function ResolveReader<T extends ListDetailItem>({ result }: { result: ReturnType<typeof usePages<T>> }) {
  const { isPlaceholderData, hasNextPage, isFetching, isError, isFetchNextPageError, fetchNextPage } = result
  useEffect(() => {
    if (!isPlaceholderData && hasNextPage && !isFetching && !isError) void fetchNextPage({ cancelRefetch: false })
  }, [isPlaceholderData, hasNextPage, isFetching, isError, fetchNextPage, result.data])
  const missing = result.isSuccess && !isPlaceholderData && !hasNextPage && !isFetching
  return (
    <section className="flex flex-col items-start gap-3 p-4">
      <ReaderBack />
      {missing ? <p role="status">Item not found</p> : <Status errorTitle="Could not load item"
        result={{ error: result.error, isFetching, refetch: isFetchNextPageError ? fetchNextPage : result.refetch }} />}
    </section>
  )
}

type ShelfProps<T extends ListDetailItem> = {
  config: Props<T>; items: T[]; base: readonly string[]; result: ReturnType<typeof usePages<T>>
  q: string; write: ReturnType<typeof useSearchParamsWriter>[1]
}

function ShelfContent<T extends ListDetailItem>({ config, items, base, result, q, write }: ShelfProps<T>) {
  const content = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const { remember, clear } = usePosition(result, scroller)
  const [selectedKey, select] = useState<string | null>(null)
  const wide = useSplitCapacity(content)
  const selected = items.find(item => previewKey(item) === selectedKey) ?? items[0]
  const loading = result.isPending || (result.isPlaceholderData && !items.length)
  const density = loading ? 'full' : pageShellDensity(items.length)
  const { slots = {}, searchMaxLength } = config
  const search = (value: string) => write(current => {
    if (value) current.set('q', value.slice(0, searchMaxLength))
    else current.delete('q')
    clear(current)
    return current
  })
  const listProps = { ref: scroller, 'data-slot': slots.list ?? 'list-detail-list', className: scrollClass }
  return (
    <SplitPage route={config.route} density={density} fillHeight bodyClassName="gap-4" header={{ title: config.title, subtitle: config.subtitle }}>
      <div ref={content} data-slot={slots.content ?? 'list-detail-content'} className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
        <Search config={config} q={q} search={search} />
        {!selected ? (
          <div {...listProps}>
            {loading || result.isError ? <Status {...config} result={result} /> : <Empty config={config} q={q} clear={() => search('')} />}
          </div>
        ) : (
          <PageShellSplitPane list={
            <div {...listProps}>
              <ul className="flex flex-col gap-1.5" aria-label={config.listAriaLabel ?? config.title}>
                {items.map(item => <Row key={item.id} item={item} config={config} wide={wide} active={selected.id === item.id}
                  select={() => select(previewKey(item))} remember={remember} />)}
              </ul>
              {result.hasNextPage && !result.isPlaceholderData && (
                <div className="mt-4"><Button variant="outline" disabled={result.isFetchingNextPage} onClick={() => void result.fetchNextPage()}>
                  {config.loadMoreLabel ?? 'Load more'}
                </Button></div>
              )}
              {density === 'sparse' && <PageShellSparseFooter summary={config.sparseSummary?.(items.length, wide) ?? 'Select a row to open the reader.'} />}
            </div>
          } detail={wide ? <Preview config={config} item={selected} base={base} remember={remember} /> : null} />
        )}
      </div>
    </SplitPage>
  )
}

function Search<T extends ListDetailItem>({ config, q, search }: { config: Props<T>; q: string; search: (value: string) => void }) {
  const { searchMaxLength, searchAriaLabel = 'Search', searchPlaceholder = 'Search…' } = config
  return (
    <div className="relative w-full shrink-0">
      <SearchIcon aria-hidden="true" className="pointer-events-none absolute inset-y-0 start-3 my-auto size-4 text-muted-foreground" />
      <Input data-search-field="" maxLength={searchMaxLength} aria-label={searchAriaLabel} placeholder={searchPlaceholder}
        value={q} onChange={event => search(event.target.value)} className="h-10 w-full rounded-lg border-border bg-card ps-9 text-sm max-md:h-tap" />
    </div>
  )
}

function Empty<T extends ListDetailItem>({ config, q, clear }: { config: Props<T>; q: string; clear: () => void }) {
  return q ? (
    <PageShellEmptyState icon={<FileTextIcon />} title={config.noMatchesTitle ?? 'No matches'} description="Try a different keyword or clear the search filter."
      actions={<Button data-slot={config.slots?.clearSearch ?? 'list-detail-clear-search'} variant="outline" onClick={clear}>Clear search</Button>} />
  ) : <PageShellEmptyState icon={<FileTextIcon />} title="No items yet" {...config.emptyState} />
}

type Entry<T extends ListDetailItem> = { config: Props<T>; item: T; remember: (id: string) => void }
function useOpen<T extends ListDetailItem>({ item, config, remember }: Entry<T>) {
  const location = useLocation()
  const entry = usePageEntryKey()
  const params = new URLSearchParams(location.search)
  params.set('reader', item.id)
  return {
    to: config.openTo?.(item) ?? { pathname: location.pathname, search: `?${params}` },
    state: config.openTo ? config.openState?.(item) : {
      readerFrom: location.pathname + location.search + location.hash, filesRestoreKey: entry,
    },
    onClick: () => remember(item.id),
  }
}

function Versions({ item, slot }: { item: ListDetailItem; slot: string }) {
  return item.versionCount && item.versionCount > 1 ? (
    <Pill data-slot={slot} className="shrink-0 px-2 py-0.5 leading-4 tabular-nums">{item.versionCount} versions</Pill>
  ) : null
}

function Row<T extends ListDetailItem>(props: Entry<T> & { wide: boolean; active: boolean; select: () => void }) {
  const { config, item, wide, active, select } = props
  const { slots = {} } = config
  const open = useOpen(props)
  return (
    <li data-slot={slots.row ?? 'list-detail-row'} data-selected={wide && active ? 'true' : undefined}
      className={cn('list-detail-row flex items-start gap-3 rounded-xl border border-border bg-card px-4 py-3 transition-colors',
        wide && active && 'border-accent-strong/60 bg-sidebar-row-selected/40')}>
      <FileTextIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-accent-text" />
      <div className="list-detail-lines flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-start gap-3">
          <h2 className="flex min-w-0 flex-1 text-[14px] leading-5 font-semibold text-foreground" title={item.title}>
            <Link {...open} data-item-id={item.id} {...(config.itemIdAttribute && { [config.itemIdAttribute]: item.id })} className="list-detail-open text-foreground no-underline">
              <span data-slot={slots.title ?? 'list-detail-title'} className="min-w-0 truncate">{item.title}</span>
            </Link>
          </h2>
          <Versions item={item} slot={slots.versionCount ?? 'list-detail-version-count'} />
          <div className="flex h-5 shrink-0 items-center">
            {wide ? <Button variant="ghost" size="icon-sm" data-slot={slots.previewSelect ?? 'list-detail-preview-select'}
              aria-label={`Preview ${item.title}`} aria-pressed={active} onClick={select} className="list-detail-preview-btn">
              <EyeIcon aria-hidden="true" />
            </Button> : <ChevronRightIcon aria-hidden="true" data-slot={slots.openCue ?? 'list-detail-open-cue'} className="list-detail-cue size-4 shrink-0 text-muted-foreground" />}
          </div>
        </div>
        {item.subtitle && <div className="flex min-w-0 items-center gap-1 text-xs leading-4 text-muted-foreground">
          {item.subtitleTo ? <Link className={cn('list-detail-sublink text-xs text-muted-foreground no-underline', config.subtitleLinkClassName)} to={item.subtitleTo}>
            <span className="min-w-0 truncate" title={item.subtitle}>{item.subtitle}</span>
          </Link> : <span className="min-w-0 truncate" title={item.subtitle}>{item.subtitle}</span>}
        </div>}
        {item.createdAt && <RelativeTime className="list-detail-time block text-xs leading-4 text-muted-foreground" iso={item.createdAt} prefix={config.timePrefix ?? ''} ago />}
      </div>
    </li>
  )
}

function Preview<T extends ListDetailItem>(props: Entry<T> & { base: readonly string[] }) {
  const { config, item, base } = props
  const { slots = {} } = config
  const open = useOpen(props)
  return (
    <section data-slot={slots.previewPane ?? 'list-detail-preview-pane'} aria-label={config.previewTitle?.(item) ?? `Preview of ${item.title}`}
      className="flex min-h-0 flex-1 flex-col overflow-clip rounded-xl border border-border bg-card">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-foreground">{item.title}</h2>
            <Versions item={item} slot={slots.previewVersionCount ?? 'list-detail-preview-version-count'} />
          </div>
          <p data-slot={slots.previewMeta ?? 'list-detail-preview-meta'} className="mt-0.5 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            {item.subtitle && <span className="min-w-0 truncate" title={item.subtitle}>{item.subtitle}</span>}
            {item.subtitle && item.createdAt && <span aria-hidden="true" className="shrink-0">·</span>}
            {item.createdAt && <RelativeTime className="shrink-0 whitespace-nowrap" iso={item.createdAt} prefix={config.timePrefix ?? ''} ago />}
          </p>
        </div>
        <Button variant="outline" size="sm" asChild className="list-detail-preview-open shrink-0 py-1.5">
          <Link {...open} data-slot={slots.previewOpen ?? 'list-detail-preview-open'}>Open reader<ArrowUpRightIcon aria-hidden="true" className="size-3.5" /></Link>
        </Button>
      </div>
      <DetailBody key={item.id} item={item} config={config} base={base} />
    </section>
  )
}
