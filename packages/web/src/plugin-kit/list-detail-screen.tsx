import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { ArrowLeftIcon, ArrowUpRightIcon, ChevronRightIcon, EyeIcon, FileTextIcon } from 'lucide-react'
import { SearchIcon } from '@/components/design-icons'
import { RelativeTime } from '@/components/data-primitives'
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
import { getApiBaseUrl, queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { onLiveTransport } from '@/api/live-coordinator'
import { subscribeLiveRead } from '@/api/live-reads'
import { subscribeTopic } from '@/api/ws'

export interface ListDetailItem {
  id: string
  title: string
  subtitle?: string | undefined
  subtitleTo?: string | undefined
  timestamp?: string | undefined
  badge?: string | undefined
  previewUrl: string
  openTo?: string | undefined
  versionIds?: readonly string[] | undefined
}

export interface ListDetailScreenProps {
  route: string
  title: string
  subtitle: string
  listLabel: string
  /** Project-scoped API path for the list (e.g. `/reports`). */
  listPath: string
  /** Query parameter name for pagination cursor (default `'cursor'`). */
  cursorParam?: string | undefined
  /** Optional query parameter name for search (e.g. `q`). */
  searchParam?: string | undefined
  searchPlaceholder?: string | undefined
  searchAriaLabel?: string | undefined
  searchMaxLength?: number | undefined
  /** Extract items and optional nextCursor from the list response JSON. */
  parseList: (json: unknown) => { items: ListDetailItem[]; nextCursor?: string | null | undefined }
  /** Optional live topic prefix (e.g. `reports:project:`). Appends active project scope. */
  liveTopicPrefix?: string | undefined
  /** Optional state path polled on finite transport (e.g. `/reports/state`). */
  liveStatePath?: string | undefined
  timestampPrefix?: string | undefined
  itemIcon?: ReactNode
  emptyTitle: string
  emptyDescription: ReactNode
  emptyAction?: { label: string; to: string } | undefined
  emptySearchTitle?: string | undefined
  emptySearchDescription?: string | undefined
  loadMoreLabel?: string | undefined
  sparseSummary?: ((count: number, canPreview: boolean) => string) | undefined
  /** Optional helper to build a version content URL when the item has multiple versionIds. */
  versionContentUrl?: ((item: ListDetailItem, versionId: string) => string) | undefined
}

function projectApiUrl(path: string): string {
  const scope = queryScope()
  const base = getApiBaseUrl()
  return `${base}/api/v1/p/${encodeURIComponent(scope)}${path}`
}

/**
 * Ready-made cockpit kit screen for searchable split-pane list + HTML document detail/reader
 * (spike hearsay-tools/squawk#5394). Lets a simple plugin screen mount with one component call
 * and zero custom layout JSX or CSS.
 */
export function ListDetailScreen(props: ListDetailScreenProps) {
  const {
    route, title, subtitle, listLabel, listPath, cursorParam = 'cursor', searchParam = 'q', searchPlaceholder = 'Search…',
    searchAriaLabel = `Search ${title.toLowerCase()}`, searchMaxLength = 200, parseList,
    liveTopicPrefix, liveStatePath, timestampPrefix, itemIcon, emptyTitle, emptyDescription, emptyAction,
    emptySearchTitle = 'No matching items', emptySearchDescription = 'Try a different keyword or clear the search filter.',
    loadMoreLabel = 'Load more', sparseSummary, versionContentUrl,
  } = props

  const scope = queryScope()
  const [params, writeParams] = useSearchParamsWriter()
  const q = (params.get(searchParam) ?? '').slice(0, searchMaxLength)
  const readerId = params.get('reader')
  const [items, setItems] = useState<ListDetailItem[]>([])
  const [nextCursor, setNextCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadingMore, setLoadingMore] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [reloadNonce, setReloadNonce] = useState(0)
  const contentRef = useRef<HTMLDivElement>(null)
  const showPreview = useSplitCapacity(contentRef)

  const fetchPage = useCallback(async (cursor: string | null, append: boolean, signal?: AbortSignal) => {
    const qs = new URLSearchParams()
    if (q) qs.set(searchParam, q)
    if (cursor) qs.set(cursorParam, cursor)
    const suffix = qs.toString() ? `?${qs.toString()}` : ''
    const res = await fetch(projectApiUrl(`${listPath}${suffix}`), { signal })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const parsed = parseList(await res.json())
    if (signal?.aborted) return
    setItems((prev) => (append ? [...prev, ...parsed.items] : parsed.items))
    setNextCursor(parsed.nextCursor ?? null)
    setError(null)
  }, [cursorParam, listPath, parseList, q, searchParam])

  useEffect(() => {
    const ac = new AbortController()
    setLoading(true)
    fetchPage(null, false, ac.signal)
      .catch((err: unknown) => {
        if (!ac.signal.aborted) setError(err instanceof Error ? err.message : String(err))
      })
      .finally(() => { if (!ac.signal.aborted) setLoading(false) })
    return () => { ac.abort() }
  }, [fetchPage, reloadNonce, scope])

  useEffect(() => {
    if (!liveTopicPrefix) return
    const topic = `${liveTopicPrefix}${scope}`
    let mounted = true
    let lastGen: string | undefined
    const bump = () => { if (mounted) setReloadNonce((n) => n + 1) }
    const unsubTopic = subscribeTopic(topic, (msg) => {
      const m = msg as { type?: string; generation?: number; metadataGeneration?: number }
      if (m.type === 'snapshot') return
      bump()
    })
    const unsubRead = liveStatePath
      ? subscribeLiveRead({ path: projectApiUrl(liveStatePath), intervalMs: 5_000 }, (val) => {
          const s = val as { epoch?: string; generation?: number; metadataGeneration?: number } | undefined
          if (!s || typeof s.generation !== 'number') return
          const sig = `${s.epoch ?? ''}:${s.generation}:${s.metadataGeneration ?? 0}`
          if (lastGen !== undefined && lastGen !== sig) bump()
          lastGen = sig
        })
      : () => {}
    const unsubTransport = onLiveTransport((transport) => { if (transport === 'finite') bump() })
    return () => {
      mounted = false
      unsubTopic()
      unsubRead()
      unsubTransport()
    }
  }, [liveStatePath, liveTopicPrefix, scope])

  const setSearch = (value: string) => writeParams((current) => {
    if (value) current.set(searchParam, value.slice(0, searchMaxLength))
    else current.delete(searchParam)
    return current
  })

  const openReader = (id: string) => writeParams((current) => {
    current.set('reader', id)
    return current
  })

  const closeReader = () => writeParams((current) => {
    current.delete('reader')
    return current
  })

  const readerItem = readerId ? items.find((item) => item.id === readerId) ?? null : null
  if (readerItem) {
    return (
      <ListDetailReaderView
        route={route}
        item={readerItem}
        onBack={closeReader}
        versionContentUrl={versionContentUrl}
      />
    )
  }

  const selected = (selectedId ? items.find((item) => item.id === selectedId) : undefined) ?? items[0] ?? null
  const density = loading ? 'full' : pageShellDensity(items.length)
  const header = { title, subtitle }

  return (
    <SplitPage route={route} density={density} fillHeight bodyClassName="gap-4" header={header}>
      <div ref={contentRef} data-slot={`${route}-content`} className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
        <div className="relative w-full shrink-0">
          <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            maxLength={searchMaxLength}
            aria-label={searchAriaLabel}
            placeholder={searchPlaceholder}
            value={q}
            onChange={(event) => setSearch(event.target.value)}
            className="h-10 w-full rounded-lg border-border bg-card pl-9 text-sm max-md:h-tap"
          />
        </div>

        {loading ? (
          <div data-slot={`${route}-list`} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <p role="status" className="py-4 text-sm text-muted-foreground">Loading {title.toLowerCase()}…</p>
          </div>
        ) : error && items.length === 0 ? (
          <div data-slot={`${route}-list`} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <div role="alert" className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5">
              <p className="text-sm font-medium text-foreground">Could not load {title.toLowerCase()}</p>
              <p className="text-sm text-muted-foreground">{error}</p>
              <Button variant="outline" onClick={() => setReloadNonce((n) => n + 1)}>Retry</Button>
            </div>
          </div>
        ) : items.length === 0 ? (
          <div data-slot={`${route}-list`} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <PageShellEmptyState
              icon={itemIcon ?? <FileTextIcon />}
              title={q ? emptySearchTitle : emptyTitle}
              description={q ? emptySearchDescription : emptyDescription}
              actions={q ? (
                <Button data-slot={`${route}-clear-search`} variant="outline" onClick={() => setSearch('')}>
                  Clear search
                </Button>
              ) : emptyAction ? (
                <Button variant="outline" asChild>
                  <Link to={emptyAction.to}>{emptyAction.label}</Link>
                </Button>
              ) : null}
            />
          </div>
        ) : (
          <PageShellSplitPane
            list={
              <div data-slot={`${route}-list`} className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
                <ul className="flex flex-col gap-1.5" aria-label={listLabel}>
                  {items.map((item) => {
                    const isSelected = selected?.id === item.id
                    return (
                      <li
                        key={item.id}
                        data-slot="list-detail-row"
                        data-selected={showPreview && isSelected ? 'true' : undefined}
                        className={cn(
                          'flex items-start gap-3 rounded-xl border border-border bg-card px-4 py-3 transition-colors',
                          showPreview && isSelected && 'border-accent-strong/60 bg-sidebar-row-selected/40',
                        )}
                      >
                        <span className="mt-0.5 size-4 shrink-0 text-accent-text" aria-hidden="true">
                          {itemIcon ?? <FileTextIcon className="size-4" />}
                        </span>
                        <div className="flex min-w-0 flex-1 flex-col gap-1">
                          <div className="flex min-w-0 items-start gap-3">
                            <h2 className="flex min-w-0 flex-1 text-[14px] leading-5 font-semibold text-foreground" title={item.title}>
                              <button
                                type="button"
                                data-item-id={item.id}
                                className="min-w-0 truncate text-left text-foreground hover:underline"
                                onClick={() => openReader(item.id)}
                              >
                                {item.title}
                              </button>
                            </h2>
                            {item.badge ? (
                              <Pill className="shrink-0 px-2 py-0.5 leading-4 tabular-nums">{item.badge}</Pill>
                            ) : null}
                            <div className="flex h-5 shrink-0 items-center">
                              {showPreview ? (
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  aria-label={`Preview ${item.title}`}
                                  aria-pressed={isSelected}
                                  onClick={() => setSelectedId(item.id)}
                                >
                                  <EyeIcon aria-hidden="true" />
                                </Button>
                              ) : (
                                <ChevronRightIcon aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
                              )}
                            </div>
                          </div>
                          {item.subtitle ? (
                            <div className="flex min-w-0 items-center gap-1 text-xs leading-4 text-muted-foreground">
                              {item.subtitleTo ? (
                                <Link className="min-w-0 truncate text-xs text-muted-foreground no-underline hover:text-foreground hover:underline" to={item.subtitleTo}>
                                  <span className="min-w-0 truncate" title={item.subtitle}>{item.subtitle}</span>
                                </Link>
                              ) : (
                                <span className="min-w-0 truncate" title={item.subtitle}>{item.subtitle}</span>
                              )}
                            </div>
                          ) : null}
                          {item.timestamp ? (
                            <RelativeTime className="block text-xs leading-4 text-muted-foreground" iso={item.timestamp} prefix={timestampPrefix} ago />
                          ) : null}
                        </div>
                      </li>
                    )
                  })}
                </ul>
                {nextCursor ? (
                  <div className="mt-4">
                    <Button
                      variant="outline"
                      disabled={loadingMore}
                      onClick={() => {
                        setLoadingMore(true)
                        void fetchPage(nextCursor, true).finally(() => setLoadingMore(false))
                      }}
                    >
                      {loadMoreLabel}
                    </Button>
                  </div>
                ) : null}
                {density === 'sparse' && sparseSummary ? (
                  <PageShellSparseFooter summary={sparseSummary(items.length, showPreview)} />
                ) : null}
              </div>
            }
            detail={
              showPreview && selected ? (
                <ListDetailPreviewPane
                  item={selected}
                  timestampPrefix={timestampPrefix}
                  onOpenReader={() => openReader(selected.id)}
                />
              ) : null
            }
          />
        )}
      </div>
    </SplitPage>
  )
}

function useHtmlPreview(url: string) {
  const [state, setState] = useState<{ url: string; html?: string; error?: string }>({ url })
  useEffect(() => {
    const ac = new AbortController()
    fetch(url, { signal: ac.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`)
        const json = (await res.json()) as { type?: string; binary?: boolean; content?: string }
        if (json.type !== 'file' || json.binary || typeof json.content !== 'string') {
          throw new Error('Preview unavailable for this artifact.')
        }
        setState({ url, html: json.content })
      })
      .catch((err: unknown) => {
        if (!ac.signal.aborted) setState({ url, error: err instanceof Error ? err.message : String(err) })
      })
    return () => { ac.abort() }
  }, [url])
  return state
}

function ListDetailPreviewPane({
  item,
  timestampPrefix,
  onOpenReader,
}: {
  item: ListDetailItem
  timestampPrefix?: string | undefined
  onOpenReader: () => void
}) {
  const preview = useHtmlPreview(item.previewUrl)
  return (
    <section
      data-slot="list-detail-preview-pane"
      aria-label={`Preview of ${item.title}`}
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-foreground">{item.title}</h2>
            {item.badge ? <Pill className="shrink-0 px-2 py-0.5 leading-4 tabular-nums">{item.badge}</Pill> : null}
          </div>
          {item.subtitle || item.timestamp ? (
            <p className="mt-0.5 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
              {item.subtitle ? <span className="min-w-0 truncate" title={item.subtitle}>{item.subtitle}</span> : null}
              {item.subtitle && item.timestamp ? <span aria-hidden="true" className="shrink-0">·</span> : null}
              {item.timestamp ? <RelativeTime className="shrink-0 whitespace-nowrap" iso={item.timestamp} prefix={timestampPrefix} ago /> : null}
            </p>
          ) : null}
        </div>
        <Button variant="outline" size="sm" onClick={onOpenReader} className="shrink-0 py-1.5">
          Open reader
          <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
        </Button>
      </div>
      {preview.url !== item.previewUrl || (preview.html === undefined && !preview.error) ? (
        <p role="status" className="p-6 text-xs text-muted-foreground">Loading preview…</p>
      ) : preview.error ? (
        <p role="alert" className="p-6 text-xs text-muted-foreground">{preview.error}</p>
      ) : (
        <HtmlReportFrame html={preview.html ?? ''} title={item.title} className="min-h-0 flex-1" />
      )}
    </section>
  )
}

function ListDetailReaderView({
  route,
  item,
  onBack,
  versionContentUrl,
}: {
  route: string
  item: ListDetailItem
  onBack: () => void
  versionContentUrl?: ((item: ListDetailItem, versionId: string) => string) | undefined
}) {
  const [activeVersion, setActiveVersion] = useState(item.id)
  const [showSource, setShowSource] = useState(false)
  const url = versionContentUrl ? versionContentUrl(item, activeVersion) : item.previewUrl
  const preview = useHtmlPreview(url)
  const versions = item.versionIds && item.versionIds.length > 1 ? item.versionIds : null

  return (
    <div data-route={`${route}-reader`} className="flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border bg-card px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Button variant="outline" size="sm" onClick={onBack}>
            <ArrowLeftIcon aria-hidden="true" className="size-3.5" />
            Back
          </Button>
          <h1 className="truncate text-sm font-semibold text-foreground">{item.title}</h1>
        </div>
        <div className="flex items-center gap-2">
          {versions ? (
            <select
              aria-label="Version"
              value={activeVersion}
              onChange={(event) => setActiveVersion(event.target.value)}
              className="rounded-md border border-border bg-background px-2 py-1 text-xs text-foreground"
            >
              {versions.map((vid, idx) => (
                <option key={vid} value={vid}>v{versions.length - idx}</option>
              ))}
            </select>
          ) : null}
          <Button variant="outline" size="sm" onClick={() => setShowSource((v) => !v)}>
            {showSource ? 'Preview' : 'Source'}
          </Button>
        </div>
      </div>
      {preview.url !== url || (preview.html === undefined && !preview.error) ? (
        <p role="status" className="p-6 text-sm text-muted-foreground">Loading document…</p>
      ) : preview.error ? (
        <p role="alert" className="p-6 text-sm text-muted-foreground">{preview.error}</p>
      ) : showSource ? (
        <pre className="min-h-0 flex-1 overflow-auto p-4 font-mono text-xs text-foreground">{preview.html}</pre>
      ) : (
        <HtmlReportFrame html={preview.html ?? ''} title={item.title} className="min-h-0 flex-1" />
      )}
    </div>
  )
}
