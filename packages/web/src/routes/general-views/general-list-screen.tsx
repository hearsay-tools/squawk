import { useEffect, useRef, useState } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { getApiBaseUrl, queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { ActivityIcon, ArrowUpRightIcon, ChevronRightIcon, EyeIcon, FileTextIcon, ListIcon, ZapIcon } from 'lucide-react'
import { liveTransport, onLiveTransport } from '@/api/live-coordinator'
import { subscribeLiveRead } from '@/api/live-reads'
import { subscribeTopic } from '@/api/ws'
import { RelativeTime } from '@/components/data-primitives'
import { SearchIcon } from '@/components/design-icons'
import { HtmlReportFrame } from '@/components/html-report-frame'
import {
  PageShellEmptyState,
  PageShellSparseFooter,
  PageShellSplitPane,
  SplitPage,
  pageShellDensity,
  useSplitCapacity,
} from '@/components/page-shell'
import { Pill } from '@/components/pill'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Link } from '@/lib/project-router'
import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { cn } from '@/lib/utils'
import { NotFoundRoute } from '@/routes/not-found'
import { fieldText, interpolate, useCockpitScreen, type CockpitScreenDescriptor, type GenericRow } from './types'

function ScreenIcon({ name, className }: { name?: string | undefined; className?: string | undefined }) {
  if (name === 'activity') return <ActivityIcon aria-hidden="true" className={className} />
  if (name === 'zap') return <ZapIcon aria-hidden="true" className={className} />
  if (name === 'list') return <ListIcon aria-hidden="true" className={className} />
  return <FileTextIcon aria-hidden="true" className={className} />
}

export function GeneralScreenRoute({ screenId }: { screenId: string }) {
  const query = useCockpitScreen(screenId)
  if (query.isPending) {
    return (
      <SplitPage route={screenId} density="full" fillHeight header={{ title: 'Loading…', subtitle: '' }}>
        <p role="status" className="py-4 text-sm text-muted-foreground">Loading screen…</p>
      </SplitPage>
    )
  }
  if (query.isError) {
    return (
      <SplitPage route={screenId} density="full" fillHeight header={{ title: 'Screen unavailable', subtitle: '' }}>
        <div role="alert" className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5">
          <p className="text-sm font-medium text-foreground">Could not load screen descriptor</p>
          <p className="text-sm text-muted-foreground">{query.error.message}</p>
          <Button variant="outline" onClick={() => void query.refetch()}>Retry</Button>
        </div>
      </SplitPage>
    )
  }
  if (!query.data) return <NotFoundRoute />
  return <GeneralListDetailScreen screen={query.data} />
}

function useGenericLiveInvalidation(screen: CockpitScreenDescriptor, scope: string) {
  const client = useQueryClient()
  const lastSignature = useRef<string | null>(null)
  const live = screen.data.live
  useEffect(() => {
    if (!live) return
    const handle = (value: unknown) => {
      const sig = JSON.stringify(value)
      if (lastSignature.current !== null && lastSignature.current !== sig) {
        void client.invalidateQueries({ queryKey: [scope, 'general-screen', screen.id] })
      }
      lastSignature.current = sig
    }
    const offTopic = subscribeTopic(`${live.topicPrefix}${scope}`, handle)
    let offRead: (() => void) | undefined
    const follow = () => {
      if (liveTransport() === 'finite' && live.statePath && !offRead) {
        offRead = subscribeLiveRead(
          { path: `/api/v1/p/${encodeURIComponent(scope)}${live.statePath}`, intervalMs: live.pollIntervalMs ?? 5_000 },
          (value, error) => { if (!error && value !== undefined) handle(value) },
        )
      } else if (liveTransport() !== 'finite') {
        offRead?.()
        offRead = undefined
      }
    }
    follow()
    const offTransport = onLiveTransport(follow)
    return () => { offTransport(); offRead?.(); offTopic() }
  }, [client, live, scope, screen.id])
}

function GeneralListDetailScreen({ screen }: { screen: CockpitScreenDescriptor }) {
  const scope = queryScope()
  const [params, write] = useSearchParamsWriter()
  const searchSpec = screen.data.search
  const maxLen = searchSpec?.maxLength ?? 500
  const q = searchSpec ? (params.get(searchSpec.param) ?? '').slice(0, maxLen) : ''
  useGenericLiveInvalidation(screen, scope)

  const result = useInfiniteQuery({
    queryKey: [scope, 'general-screen', screen.id, q],
    initialPageParam: undefined as string | undefined,
    queryFn: async ({ pageParam, signal }) => {
      const qs = new URLSearchParams()
      if (searchSpec && q) qs.set(searchSpec.param, q)
      if (pageParam) qs.set(screen.data.cursorParam, pageParam)
      const suffix = qs.toString() ? `?${qs.toString()}` : ''
      const url = `${getApiBaseUrl()}/api/v1/p/${encodeURIComponent(scope)}${screen.data.listPath}${suffix}`
      const res = await fetch(url, { signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const payload = (await res.json()) as Record<string, unknown>
      const items = Array.isArray(payload[screen.data.itemsField]) ? (payload[screen.data.itemsField] as GenericRow[]) : []
      const nextCursor = typeof payload[screen.data.cursorField] === 'string' ? (payload[screen.data.cursorField] as string) : null
      return { items, nextCursor }
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    placeholderData: (prev) => prev,
    staleTime: 0,
  })

  const contentRef = useRef<HTMLDivElement>(null)
  const showPreview = useSplitCapacity(contentRef)
  const [selectedKey, setSelectedKey] = useState<string | null>(null)
  const rows = result.data?.pages.flatMap((page) => page.items) ?? []
  const rowKey = (row: GenericRow) =>
    screen.row.keyTemplate ? interpolate(screen.row.keyTemplate, row) : fieldText(row, screen.row.idField)
  const selected = (selectedKey ? rows.find((row) => rowKey(row) === selectedKey) : undefined) ?? rows[0] ?? null

  const updateSearch = (value: string) => {
    if (!searchSpec) return
    write((current) => {
      if (value) current.set(searchSpec.param, value.slice(0, maxLen))
      else current.delete(searchSpec.param)
      return current
    })
  }

  const showLoading = result.isPending || (result.isPlaceholderData && rows.length === 0)
  const density = showLoading ? 'full' : pageShellDensity(rows.length)

  return (
    <SplitPage route={screen.id} density={density} fillHeight bodyClassName="gap-4" header={screen.header}>
      <div ref={contentRef} data-slot="general-screen-content" className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
        {searchSpec ? (
          <div className="relative w-full shrink-0">
            <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              maxLength={maxLen}
              aria-label={searchSpec.ariaLabel}
              placeholder={searchSpec.placeholder}
              value={q}
              onChange={(event) => updateSearch(event.target.value)}
              className="h-10 w-full rounded-lg border-border bg-card pl-9 text-sm max-md:h-tap"
            />
          </div>
        ) : null}

        {showLoading ? (
          <div data-slot="general-list" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <p role="status" className="py-4 text-sm text-muted-foreground">Loading…</p>
          </div>
        ) : result.isError && rows.length === 0 ? (
          <div data-slot="general-list" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <div role="alert" className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5">
              <p className="text-sm font-medium text-foreground">Could not load items</p>
              <p className="text-sm text-muted-foreground">{result.error.message}</p>
              <Button variant="outline" onClick={() => void result.refetch()}>Retry</Button>
            </div>
          </div>
        ) : rows.length === 0 ? (
          <div data-slot="general-list" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <PageShellEmptyState
              icon={<ScreenIcon name={screen.row.icon} />}
              title={q ? screen.empty.searchTitle : screen.empty.title}
              description={q ? screen.empty.searchDescription : screen.empty.description}
              actions={q ? (
                <Button variant="outline" onClick={() => updateSearch('')}>Clear search</Button>
              ) : screen.empty.actionLabel && screen.empty.actionTo ? (
                <Button variant="outline" asChild><Link to={screen.empty.actionTo}>{screen.empty.actionLabel}</Link></Button>
              ) : undefined}
            />
          </div>
        ) : (
          <PageShellSplitPane
            list={
              <div data-slot="general-list" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                <ul className="flex flex-col gap-1.5" aria-label={screen.header.title}>
                  {rows.map((row) => {
                    const id = fieldText(row, screen.row.idField)
                    const key = rowKey(row)
                    const isSelected = selected !== null && rowKey(selected) === key
                    const title = fieldText(row, screen.row.titleField, screen.row.fallbackTitleField)
                    const secondary = fieldText(row, screen.row.secondaryTextField)
                    const secondaryTo = screen.row.secondaryLinkTemplate ? interpolate(screen.row.secondaryLinkTemplate, row, true) : undefined
                    const timestamp = fieldText(row, screen.row.timestampField)
                    const badgeCount = screen.row.badge ? Number(row[screen.row.badge.countField] ?? 0) : 0
                    const showBadge = screen.row.badge && badgeCount >= (screen.row.badge.min ?? 1)
                    const readerUrl = `${screen.route}/item?path=${encodeURIComponent(interpolate(screen.detail.contentPathTemplate, row, true))}&title=${encodeURIComponent(title)}${screen.detail.downloadPathTemplate ? `&download=${encodeURIComponent(interpolate(screen.detail.downloadPathTemplate, row, true))}` : ''}`
                    return (
                      <li
                        key={id || key}
                        data-slot="general-row"
                        data-selected={showPreview && isSelected ? 'true' : undefined}
                        className={cn(
                          'flex items-start gap-3 rounded-xl border border-border bg-card px-4 py-3 transition-colors hover:bg-sidebar-row-hover',
                          showPreview && isSelected && 'border-accent-strong/60 bg-sidebar-row-selected/40',
                        )}
                      >
                        <ScreenIcon name={screen.row.icon} className="mt-0.5 size-4 shrink-0 text-accent-text" />
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex min-w-0 items-start gap-3">
                            <h2 className="flex min-w-0 flex-1 text-[14px] leading-5 font-semibold text-foreground" title={title}>
                              <Link to={readerUrl} className="min-w-0 truncate text-foreground no-underline hover:underline">
                                <span data-slot="general-row-title">{title}</span>
                              </Link>
                            </h2>
                            {showBadge && screen.row.badge ? (
                              <Pill className="shrink-0 px-2 py-0.5 leading-4 tabular-nums">
                                {badgeCount} {screen.row.badge.suffix}
                              </Pill>
                            ) : null}
                            <div className="flex h-5 shrink-0 items-center">
                              {showPreview ? (
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  data-slot="general-preview-select"
                                  aria-label={`Preview ${title}`}
                                  aria-pressed={isSelected}
                                  onClick={() => setSelectedKey(key)}
                                >
                                  <EyeIcon aria-hidden="true" />
                                </Button>
                              ) : (
                                <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                              )}
                            </div>
                          </div>
                          {secondary ? (
                            <div className="flex min-w-0 items-center gap-1 text-xs leading-4 text-muted-foreground">
                              {secondaryTo ? (
                                <Link to={secondaryTo} className="min-w-0 truncate text-xs text-muted-foreground no-underline hover:text-foreground hover:underline">
                                  {secondary}
                                </Link>
                              ) : <span className="min-w-0 truncate">{secondary}</span>}
                            </div>
                          ) : null}
                          {timestamp ? (
                            <RelativeTime className="block text-xs leading-4 text-muted-foreground" iso={timestamp} prefix={screen.row.timestampPrefix ?? ''} ago />
                          ) : null}
                        </div>
                      </li>
                    )
                  })}
                </ul>
                {result.hasNextPage && !result.isPlaceholderData ? (
                  <div className="mt-4">
                    <Button variant="outline" disabled={result.isFetchingNextPage} onClick={() => void result.fetchNextPage()}>
                      Load more
                    </Button>
                  </div>
                ) : null}
                {density === 'sparse' ? (
                  <PageShellSparseFooter summary={`${rows.length} ${rows.length === 1 ? 'item' : 'items'}.`} />
                ) : null}
              </div>
            }
            detail={showPreview && selected ? <GeneralDetailPane screen={screen} scope={scope} row={selected} /> : null}
          />
        )}
      </div>
    </SplitPage>
  )
}

function GeneralDetailPane({ screen, scope, row }: { screen: CockpitScreenDescriptor; scope: string; row: GenericRow }) {
  const title = fieldText(row, screen.row.titleField, screen.row.fallbackTitleField)
  const secondary = fieldText(row, screen.row.secondaryTextField)
  const timestamp = fieldText(row, screen.row.timestampField)
  const contentPath = interpolate(screen.detail.contentPathTemplate, row, true)
  const downloadPath = screen.detail.downloadPathTemplate ? interpolate(screen.detail.downloadPathTemplate, row, true) : undefined
  const readerUrl = `${screen.route}/item?path=${encodeURIComponent(contentPath)}&title=${encodeURIComponent(title)}${downloadPath ? `&download=${encodeURIComponent(downloadPath)}` : ''}`

  const doc = useQuery({
    queryKey: [scope, 'general-detail', screen.id, contentPath],
    queryFn: async ({ signal }) => {
      const res = await fetch(`${getApiBaseUrl()}/api/v1/p/${encodeURIComponent(scope)}${contentPath}`, { signal })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      return (await res.json()) as { type?: string; binary?: boolean; content?: string }
    },
  })

  return (
    <section
      data-slot="general-preview-pane"
      aria-label={`Preview of ${title}`}
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-semibold text-foreground">{title}</h2>
          <p className="mt-0.5 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            {secondary ? <span className="min-w-0 truncate">{secondary}</span> : null}
            {secondary && timestamp ? <span aria-hidden="true" className="shrink-0">·</span> : null}
            {timestamp ? <RelativeTime className="shrink-0 whitespace-nowrap" iso={timestamp} prefix={screen.row.timestampPrefix ?? ''} ago /> : null}
          </p>
        </div>
        <Button variant="outline" size="sm" asChild className="shrink-0 py-1.5">
          <Link data-slot="general-preview-open" to={readerUrl}>
            {screen.detail.openFullLabel ?? 'Open'}
            <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
          </Link>
        </Button>
      </div>
      {doc.isPending ? (
        <p role="status" className="p-6 text-xs text-muted-foreground">Loading preview…</p>
      ) : doc.isError ? (
        <div role="alert" className="flex flex-col items-start gap-2 p-6 text-xs text-muted-foreground">
          <p className="font-medium text-foreground">Could not load preview</p>
          <p>{doc.error.message}</p>
          <Button variant="outline" size="sm" onClick={() => void doc.refetch()}>Retry</Button>
        </div>
      ) : doc.data?.type === 'file' && !doc.data.binary && typeof doc.data.content === 'string' ? (
        <HtmlReportFrame html={doc.data.content} title={title} className="min-h-0 flex-1" />
      ) : (
        <p className="p-6 text-xs text-muted-foreground">Preview unavailable for this item.</p>
      )}
    </section>
  )
}
