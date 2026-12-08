import { QueryClientContext } from '@tanstack/react-query'
import { productCommand } from '@/lib/product-name'
import { useContext, useLayoutEffect, useRef, useState } from 'react'
import { useLocation, useNavigationType } from 'react-router'
import { useArtifact, useHealth } from '@/api/queries'
import { useReports } from '@/api/reports'
import type { Report } from '@open-mercato/cezar-api-client/contract/reports'
import { REPORTS_QUERY_MAX } from '@open-mercato/cezar-api-client/contract/reports'
import { ArrowUpRightIcon, ChevronRightIcon, EyeIcon, FileTextIcon } from 'lucide-react'
import { SearchIcon } from '@/components/design-icons'
import { RelativeTime } from '@/components/data-primitives'
import { HtmlReportFrame } from '@/components/html-report-frame'
import { Pill } from '@/components/pill'
import {
  PageShellEmptyState,
  PageShellSparseFooter,
  PageShellSplitPane,
  SplitPage,
  pageShellDensity,
  useSplitCapacity,
} from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useReportsAvailability } from '@/lib/capabilities'
import { Link } from '@/lib/project-router'
import { reportTitle } from '@/lib/report-title'
import { useSearchParamsWriter } from '@/lib/use-search-params-writer'
import { cn } from '@/lib/utils'
import { NotFoundRoute } from '@/routes/not-found'
import { reportLinkState } from '@/routes/task-thread/report-notice'
import './reports.css'

/** A report's tab on its task page (hearsay-tools/squawk#4744). */
const reportTabPath = (report: Report): string => `/tasks/${report.runId}/report/${report.id}`

// Keep the source entry for native Back from the report's tab.
const positions = new Map<string, { scroll: number; row: string; pages: number }>()

const REPORTS_HEADER = {
  title: 'Reports',
  subtitle: 'Published HTML snapshots from tasks in this project.',
} as const

export function ReportsRoute() {
  const availability = useReportsAvailability()
  const health = useHealth()
  // Wait for health before calling `/reports` or subscribing to `reports:project:<id>`, so an
  // absent plugin renders Not Found without issuing a 404 request or topic demand.
  if (availability === 'unknown') {
    return (
      <SplitPage
        route="reports"
        density="full"
        fillHeight
        bodyClassName="gap-4"
        header={REPORTS_HEADER}
      >
        <div data-slot="reports-list" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {health.isError && !health.isFetching ? (
            <div role="alert" className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5">
              <p className="text-sm font-medium text-foreground">Could not load reports</p>
              <p className="text-sm text-muted-foreground">
                {health.error instanceof Error ? health.error.message : 'Could not reach the server'}
              </p>
              <Button variant="outline" onClick={() => void health.refetch()}>Retry</Button>
            </div>
          ) : (
            <p role="status" className="py-4 text-sm text-muted-foreground">Loading reports…</p>
          )}
        </div>
      </SplitPage>
    )
  }
  if (availability === 'absent') {
    return <NotFoundRoute />
  }
  return <ReportsShelf />
}

const isShelfLoading = (isPending: boolean, isPlaceholderData: boolean, count: number): boolean =>
  isPending || (isPlaceholderData && count === 0)

function ReportsEmptyState({ q, onClear }: { q: string; onClear: () => void }) {
  return (
    <PageShellEmptyState
      icon={<FileTextIcon />}
      title={q ? 'No matching reports' : 'No published reports yet'}
      description={q ? 'Try a different keyword or clear the search filter.' : (
        <>
          Publish an HTML snapshot with{' '}
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">
            {productCommand()} artifact publish
          </code>{' '}
          to list it here.
        </>
      )}
      actions={q ? (
        <Button data-slot="reports-clear-search" variant="outline" onClick={onClear}>
          Clear search
        </Button>
      ) : (
        <Button variant="outline" asChild>
          <Link to="/new">Start a task</Link>
        </Button>
      )}
    />
  )
}

function ReportsShelf() {
  const location = useLocation()
  const navigationType = useNavigationType()
  const [params, write] = useSearchParamsWriter()
  const q = (params.get('q') ?? '').slice(0, REPORTS_QUERY_MAX)
  const result = useReports(q)
  const contentRef = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const restored = useRef('')
  const key = location.pathname + location.search
  const reports = result.data?.pages.flatMap(page => page.reports) ?? []
  const rememberPosition = (rowId: string) => {
    positions.set(key, {
      scroll: scroller.current?.scrollTop ?? 0,
      row: rowId,
      pages: result.data?.pages.length ?? 1,
    })
  }
  const [previewKey, setPreviewKey] = useState<string | null>(null)
  const showPreview = useSplitCapacity(contentRef)

  useLayoutEffect(() => {
    if (!result.data || result.isPlaceholderData || restored.current === key) return
    const saved = positions.get(key)
    if (!saved || !scroller.current || navigationType !== 'POP') { restored.current = key; return }
    const row = scroller.current.querySelector<HTMLAnchorElement>(`[data-report-id="${saved.row}"]`)
    if (result.isFetchNextPageError) {
      restored.current = key
      scroller.current.scrollTop = 0
      return
    }
    if ((!row || result.data.pages.length < saved.pages) && result.hasNextPage) {
      if (!result.isFetchingNextPage) void result.fetchNextPage()
      return
    }
    restored.current = key
    scroller.current.scrollTop = row ? saved.scroll : 0
    row?.focus({ preventScroll: true })
  }, [key, result.data, result.isPlaceholderData, result.hasNextPage, result.isFetchingNextPage, result.isFetchNextPageError, result.fetchNextPage, navigationType])

  const search = (value: string) => write(current => {
    if (value) current.set('q', value.slice(0, REPORTS_QUERY_MAX))
    else current.delete('q')
    positions.delete(location.pathname + '?' + current.toString())
    return current
  })

  const reportPreviewKey = (report: Report) => `${report.runId}\0${report.groupKey || report.id}`
  const selected = (previewKey ? reports.find(report => reportPreviewKey(report) === previewKey) : undefined) ?? reports[0] ?? null
  const showLoading = isShelfLoading(result.isPending, result.isPlaceholderData, reports.length)
  const density = showLoading ? 'full' : pageShellDensity(reports.length)

  return (
    <SplitPage
      route="reports"
      density={density}
      fillHeight
      bodyClassName="gap-4"
      header={REPORTS_HEADER}
    >
      <div ref={contentRef} data-slot="reports-content" className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
      <div className="relative w-full shrink-0">
        <SearchIcon aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          maxLength={REPORTS_QUERY_MAX}
          aria-label="Search reports"
          placeholder="Search reports or source tasks…"
          value={q}
          onChange={event => search(event.target.value)}
          className="h-10 w-full rounded-lg border-border bg-card pl-9 text-sm max-md:h-tap"
        />
      </div>

      {showLoading ? (
        <div ref={scroller} data-slot="reports-list" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <p role="status" className="py-4 text-sm text-muted-foreground">Loading reports…</p>
        </div>
      ) : result.isError && reports.length === 0 ? (
        <div ref={scroller} data-slot="reports-list" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div role="alert" className="flex flex-col items-start gap-3 rounded-xl border border-border bg-card p-5">
            <p className="text-sm font-medium text-foreground">Could not load reports</p>
            <p className="text-sm text-muted-foreground">{result.error.message}</p>
            <Button variant="outline" onClick={() => void result.refetch()}>Retry</Button>
          </div>
        </div>
      ) : reports.length === 0 ? (
        <div ref={scroller} data-slot="reports-list" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <ReportsEmptyState q={q} onClear={() => search('')} />
        </div>
      ) : (
        <PageShellSplitPane
          list={
            <div ref={scroller} data-slot="reports-list" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              <ul className="flex flex-col gap-1.5" aria-label="Reports">
                {reports.map(report => {
                  const isPreviewed = selected?.id === report.id
                  return (
                    <li
                      key={report.id}
                      data-slot="report-row"
                      data-selected={showPreview && isPreviewed ? 'true' : undefined}
                      className={cn(
                        'reports-row flex items-start gap-3 rounded-xl border border-border bg-card px-4 py-3 transition-colors',
                        showPreview && isPreviewed && 'border-accent-strong/60 bg-sidebar-row-selected/40',
                      )}
                    >
                      <FileTextIcon aria-hidden="true" className="reports-icon mt-0.5 size-4 shrink-0 text-accent-text" />
                      <div className="reports-lines flex min-w-0 flex-1 flex-col gap-1">
                        {/* The trailing control sits on the title line only, so the lines below use the row's whole width (hearsay-tools/squawk#4837). */}
                        <div className="flex min-w-0 items-start gap-3">
                          <h2 className="flex min-w-0 flex-1 text-[14px] leading-5 font-semibold text-foreground" title={reportTitle(report)}>
                            <Link
                              data-report-id={report.id}
                              className="reports-open text-foreground no-underline"
                              to={reportTabPath(report)}
                              state={reportLinkState(reportTitle(report))}
                              onClick={() => rememberPosition(report.id)}
                            >
                              <span data-slot="report-title" className="min-w-0 truncate">{reportTitle(report)}</span>
                            </Link>
                          </h2>
                          {report.versionCount > 1 ? (
                            <Pill data-slot="report-version-count" className="shrink-0 px-2 py-0.5 leading-4 tabular-nums">
                              {report.versionCount} versions
                            </Pill>
                          ) : null}
                          {/* As tall as the title line, so the trailing control centres on it at any target size. */}
                          <div className="flex h-5 shrink-0 items-center">
                            {showPreview ? (
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                data-slot="report-preview-select"
                                aria-label={`Preview ${reportTitle(report)}`}
                                aria-pressed={isPreviewed}
                                onClick={() => setPreviewKey(reportPreviewKey(report))}
                                className="reports-preview-btn"
                              >
                                <EyeIcon aria-hidden="true" />
                              </Button>
                            ) : (
                              <ChevronRightIcon aria-hidden="true" data-slot="report-open-cue" className="reports-cue size-4 shrink-0 text-muted-foreground" />
                            )}
                          </div>
                        </div>
                        <div className="flex min-w-0 items-center gap-1 text-xs leading-4 text-muted-foreground">
                          <Link
                            className="reports-task min-w-0 truncate text-xs text-muted-foreground no-underline hover:text-foreground hover:underline"
                            to={`/tasks/${report.runId}`}
                          >
                            <span className="min-w-0 truncate" title={report.taskTitle}>{report.taskTitle}</span>
                          </Link>
                        </div>
                        {/* The time has its own line, so the source task's title gets the row's width (hearsay-tools/squawk#4837). */}
                        <RelativeTime className="reports-time block text-xs leading-4 text-muted-foreground" iso={report.createdAt} prefix="Published " ago />
                      </div>
                    </li>
                  )
                })}
              </ul>
              {result.hasNextPage && !result.isPlaceholderData ? (
                <div className="mt-4">
                  <Button variant="outline" disabled={result.isFetchingNextPage} onClick={() => void result.fetchNextPage()}>
                    Load more reports
                  </Button>
                </div>
              ) : null}
              {density === 'sparse' ? (
                <PageShellSparseFooter
                  summary={sparseSummary(reports.length, showPreview)}
                />
              ) : null}
            </div>
          }
          detail={
            showPreview && selected ? (
              <ReportPreviewPane
                report={selected}
                onOpenReader={() => rememberPosition(selected.id)}
              />
            ) : null
          }
        />
      )}
      </div>
    </SplitPage>
  )
}

/** The preview clause is only true when the split pane fits; narrow content has no pane to preview in. */
function sparseSummary(count: number, canPreview: boolean): string {
  const lead = `${count} published ${count === 1 ? 'report' : 'reports'}.`
  return canPreview ? `${lead} Select a row to open full screen or preview beside the list.` : `${lead} Select a report to open full screen.`
}

function ReportPreviewPane({
  report,
  onOpenReader,
}: {
  report: Report
  onOpenReader: () => void
}) {
  const hasQueryClient = useContext(QueryClientContext) !== undefined
  return (
    <section
      data-slot="reports-preview-pane"
      aria-label={`Preview of ${reportTitle(report)}`}
      className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-border bg-card"
    >
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h2 className="truncate text-sm font-semibold text-foreground">{reportTitle(report)}</h2>
            {report.versionCount > 1 ? (
              <Pill data-slot="report-preview-version-count" className="shrink-0 px-2 py-0.5 leading-4 tabular-nums">
                {report.versionCount} versions
              </Pill>
            ) : null}
          </div>
          {/* The task title gives way, never the time: `Published 26s ago` stays whole (hearsay-tools/squawk#5159). */}
          <p data-slot="report-preview-meta" className="mt-0.5 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
            <span className="min-w-0 truncate" title={report.taskTitle}>{report.taskTitle}</span>
            <span aria-hidden="true" className="shrink-0">·</span>
            <RelativeTime className="shrink-0 whitespace-nowrap" iso={report.createdAt} prefix="Published " ago />
          </p>
        </div>
        <Button variant="outline" size="sm" asChild className="shrink-0 py-1.5">
          <Link
            data-slot="reports-preview-open"
            to={reportTabPath(report)}
            state={reportLinkState(reportTitle(report))}
            onClick={onOpenReader}
          >
            Open reader
            <ArrowUpRightIcon aria-hidden="true" className="size-3.5" />
          </Link>
        </Button>
      </div>
      {hasQueryClient ? (
        <ReportPreviewBody report={report} />
      ) : (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
          Open reader to view this HTML report.
        </div>
      )}
    </section>
  )
}

function ReportPreviewBody({ report }: { report: Report }) {
  const artifact = useArtifact(report.runId, report.id)
  if (artifact.isPending) {
    return <p role="status" className="p-6 text-xs text-muted-foreground">Loading preview…</p>
  }
  if (artifact.isError) {
    return (
      <div role="alert" className="flex flex-col items-start gap-2 p-6 text-xs text-muted-foreground">
        <p className="font-medium text-foreground">Could not load report preview</p>
        <p>{artifact.error.message}</p>
        <Button variant="outline" size="sm" onClick={() => void artifact.refetch()}>Retry</Button>
      </div>
    )
  }
  const data = artifact.data
  if (!data || data.type !== 'file' || data.binary || data.content === undefined) {
    return <p className="p-6 text-xs text-muted-foreground">Preview unavailable for this artifact.</p>
  }
  return (
    <HtmlReportFrame
      html={data.content}
      title={reportTitle(report)}
      className="min-h-0 flex-1"
    />
  )
}
