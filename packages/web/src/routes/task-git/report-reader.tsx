import { FileQuestionIcon, FileWarningIcon, FileXIcon } from 'lucide-react'
import { DecisionPane } from '../task-thread/preview/decision-pane'
import { useContext, useState, type ReactNode } from 'react'
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router'
import { Redirect } from '@/lib/project-router'

import { ApiError, artifactUrl } from '@/api/client'
import { useArtifact, useFileLink } from '@/api/queries'
import { ArrowLeftIcon, TriangleAlertIcon } from '@/components/design-icons'
import { CenteredState } from '@/components/centered-state'
import { HtmlReportFrame } from '@/components/html-report-frame'
import { RelativeTime } from '@/components/data-primitives'
import { Button } from '@/components/ui/button'
import { isHtmlPath } from '@/lib/html-report'
import { usePageHistory } from '@/lib/new-task-panel'
import type { FileLinkResult, FilePreviewData } from '@open-mercato/cezar-api-client'

import { ArtifactVersionControls, useArtifactVersions } from './artifact-version-controls'
import { CodeLines } from './file-preview'
import { REPORT_MISSING } from '../task-thread/report-notice'
import { reportTabPath, usePublicationKind } from './publication-link'
import { formatFileSize } from './worktree-files'

type NavigationApi = { canGoBack?: boolean; back: () => unknown }

/** Back leaves the reader in one step. `#anchor` clicks inside the frame add history entries
 *  under the reader's URL, and the page cannot see where the frame stands among them. The
 *  Navigation API walks the top page's own entries, so it skips them. Without it, Back goes to the
 *  source view the link recorded (`readerFrom`), never through history arithmetic.
 *  From the first entry of the app session, Back goes to the task's conversation. */
export function useLeaveReader(): () => void {
  const location = useLocation()
  const navigate = useNavigate()
  const { isFirst, steps } = usePageHistory()
  return () => {
    if (isFirst()) { void navigate({ pathname: location.pathname.replace(/\/report\/?$/, '') }, { replace: true }); return }
    const navigation = (window as { navigation?: NavigationApi }).navigation
    const from = readerSource(location.state)
    // One step of the browser would only close the New task panel.
    if (steps === 1 && navigation?.canGoBack) void navigation.back()
    // Pushing the source creates a new entry, so it names the one it returns to (Files restores it).
    else if (from) void navigate(from, { state: { filesRestoreKey: (location.state as { filesRestoreKey?: unknown } | null)?.filesRestoreKey } })
    else void navigate(-steps)
  }
}

/** The in-app path a link into the reader came from; anything else reads as none. */
function readerSource(state: unknown): string | null {
  const from = (state as { readerFrom?: unknown } | null)?.readerFrom
  return typeof from === 'string' && from.startsWith('/') && !from.startsWith('//') ? from : null
}

function previewFile(data: FilePreviewData | FileLinkResult | undefined): FilePreviewData | null {
  return data?.type === 'file' ? data : null
}

/** The URL is the one source of the selection (State restore cases, hearsay-tools/cezarion#2400). */
function useReportSelection(): ReportSelection {
  const [query] = useSearchParams()
  const path = query.get('path')
  const artifactId = query.get('artifact')
  // An empty value selects nothing a query could load, so it reads as an invalid link.
  const conflict = query.getAll('path').length > 1 || query.getAll('artifact').length > 1 || (path !== null && artifactId !== null) || path === '' || artifactId === ''
  return { path, artifactId, conflict }
}

/** `/tasks/:id/report?path=…` — the full-screen reader of a worktree HTML file, opened from Files
 *  (hearsay-tools/cezarion#2400); it is not a tab. A non-HTML file goes to Files with the same
 *  query. An old publication link (`?artifact=`) opens the report's tab. */
export function TaskReportRoute() {
  const { id = '' } = useParams<{ id: string }>()
  const selection = useReportSelection()
  const location = useLocation()
  const leave = useLeaveReader()
  const pane = useContext(DecisionPane)
  const beside = pane?.wide && (pane.visit || pane.target)
  if (selection.artifactId && !selection.conflict) return <PublicationRedirect runId={id} artifactId={selection.artifactId} />
  return <ReportReader runId={id} selection={selection} fragment={location.hash} onBack={beside ? undefined : leave} variant={beside ? 'tab' : 'route'} />
}

/** `/tasks/:id/report/:reportId` — a report's tab (hearsay-tools/squawk#4744), on the whole page or
 *  beside Session. The tab row and the browser lead away from it, so it has no Back control. */
export function TaskReportTabRoute() {
  const { id = '', reportId = '' } = useParams<{ id: string; reportId: string }>()
  const location = useLocation()
  return <ReportReader key={`${id}:${reportId}`} runId={id} selection={{ artifactId: reportId }} fragment={location.hash} variant="tab" />
}

/** An old publication link, `/tasks/:id/report?artifact=<id>`. A report is what the Reports index
 *  lists: an artifact whose name ends in `.html` or `.htm` (`isHtmlPath`, the index's rule). A
 *  report goes to its tab; another file goes to Files, as before. A failed read goes to the tab,
 *  which shows the error. Each replaces the entry. */
function PublicationRedirect({ runId, artifactId }: { runId: string; artifactId: string }) {
  const location = useLocation()
  const kind = usePublicationKind(runId, artifactId)
  if (kind === 'pending') return <p role="status" data-route="task-report" className="p-4 text-sm text-soft-foreground">Loading report…</p>
  const files = location.pathname.replace(/\/report\/?$/, '/files')
  return kind === 'file'
    ? <Redirect replace to={{ pathname: files, search: location.search, hash: location.hash }} />
    : <Redirect replace to={{ pathname: reportTabPath(location.pathname, artifactId), hash: location.hash }} />
}

export type ReportSelection = { path?: string | null; artifactId?: string | null; conflict?: boolean }
type ReportQueryState = { isPending: boolean; isError: boolean; error: Error | null; refetch: () => unknown; data: FilePreviewData | FileLinkResult | undefined }

/** Shared reader for the worktree-file route and a report's tab. Content loads only while mounted. */
export function ReportReader({ runId, selection, fragment, onBack, variant }: {
  runId: string
  selection: ReportSelection
  fragment: string
  /** The Back control of the full-screen reader; a tab has none. */
  onBack?: (() => void) | undefined
  variant: 'route' | 'tab'
}) {
  const { path, conflict, selected, result } = useReportData(runId, selection)
  const location = useLocation()
  const [source, setSource] = useState(false)
  const file = previewFile(result.data)
  if (!selection.artifactId && belongsInFiles(file)) return <Redirect replace to={{ pathname: location.pathname.replace(/\/report\/?$/, '/files'), search: location.search, hash: location.hash }} />
  const name = reportName(file, path)
  const tab = variant === 'tab'
  const frameOnly = tab && !source && readableFile(file)
  const filesHref = reportFilesHref(location.pathname, runId, selection)
  return (
    <div data-route="task-report" data-variant={variant} className={tab
      ? 'flex h-full min-h-0 flex-col bg-background'
      : 'fixed inset-0 z-50 flex flex-col bg-background [padding-block-start:env(safe-area-inset-top)] [padding-inline-end:env(safe-area-inset-right)] [padding-block-end:env(safe-area-inset-bottom)] [padding-inline-start:env(safe-area-inset-left)] md:static md:z-auto md:h-full md:p-0'}>
      <ReportBar runId={runId} file={file} name={name} source={source} onSource={() => setSource(value => !value)} onBack={onBack} />
      <div data-slot="report-body" className={frameOnly ? 'flex min-h-0 flex-1 flex-col overflow-clip' : 'flex min-h-0 flex-1 flex-col overflow-auto'}>
        <ReportBody conflict={conflict} selected={selected} result={result} source={source} name={name} fragment={fragment} pane={tab} filesHref={filesHref} />
      </div>
    </div>
  )
}

function reportFilesHref(pathname: string, runId: string, selection: ReportSelection): string {
  const prefix = /^\/p\/[^/]+/.exec(pathname)?.[0] ?? '/p/default'
  const query = selection.artifactId ? new URLSearchParams({ artifact: selection.artifactId }) : new URLSearchParams({ path: selection.path ?? '' })
  return `${prefix}/tasks/${encodeURIComponent(runId)}/files?${query}`
}

function useReportData(runId: string, selection: ReportSelection) {
  const { path = null, artifactId = null, conflict = false } = selection
  const live = useFileLink(runId, artifactId || conflict ? null : path)
  const published = useArtifact(runId, conflict ? null : artifactId)
  const result: ReportQueryState = artifactId ? published : live
  return { path, conflict, selected: path !== null || artifactId !== null, result }
}

/** Files owns non-HTML files and live files with no readable snapshot. */
function belongsInFiles(file: FilePreviewData | null): boolean {
  return file !== null && (!isHtmlPath(file.path) || (!file.artifact && (file.tooLarge || file.binary)))
}

function readableFile(file: FilePreviewData | null): boolean {
  return file !== null && !file.tooLarge && !file.binary
}

function reportName(file: FilePreviewData | null, path: string | null): string {
  return file ? (file.artifact?.name ?? file.path.split(/[\\/]/).at(-1) ?? file.path) : (path ?? 'Report')
}

function ReportBar({ runId, file, name, source, onSource, onBack }: { runId: string; file: FilePreviewData | null; name: string; source: boolean; onSource: () => void; onBack: (() => void) | undefined }) {
  const artifact = file?.artifact
  const location = useLocation()
  const navigate = useNavigate()
  const versions = useArtifactVersions(runId, artifact, { htmlOnly: true })
  return (
    <header data-slot="report-bar" className="flex min-h-14 shrink-0 flex-wrap items-center gap-2 border-b border-border bg-card px-2 py-1 md:px-4">
      {onBack ? <Button variant="ghost" className="gap-1.5 px-2" onClick={onBack} aria-label="Back">
        <ArrowLeftIcon size={18} aria-hidden="true" /><span className="max-sm:sr-only">Back</span>
      </Button> : null}
      <div className="min-w-40 flex-1">
        <h1 className="truncate text-sm font-medium">{name}</h1>
        {file ? <p className="truncate text-xs text-soft-foreground">
          {artifact ? <>Published snapshot · <RelativeTime iso={artifact.createdAt} /></> : 'Live file'} · {formatFileSize(file.size)}
        </p> : null}
      </div>
      {artifact ? (
        <ArtifactVersionControls
          versions={versions}
          currentId={artifact.id}
          onSelect={nextId => void navigate({ pathname: reportTabPath(location.pathname, nextId), hash: location.hash })}
        />
      ) : null}
      {file && !file.tooLarge && !file.binary ? <Button variant="ghost" className="px-3 text-accent-text" onClick={onSource}>{source ? 'Preview' : 'Source'}</Button> : null}
      {artifact ? <a className="inline-flex min-h-tap items-center rounded-md px-3 text-sm text-accent-text underline focus-visible:ring-2" href={artifactUrl(runId, artifact.id, 'download')}>Download</a> : null}
    </header>
  )
}

function ReportBody({ conflict, selected, result, source, name, fragment, pane, filesHref }: {
  filesHref: string
  pane: boolean
  fragment: string
  conflict: boolean
  selected: boolean
  result: ReportQueryState
  source: boolean
  name: string
}): ReactNode {
  if (conflict) return <State icon={<FileXIcon />} title="Invalid report link" subtitle="Choose either a path or a published artifact." />
  if (!selected) return <State icon={<FileQuestionIcon />} title="No report selected" subtitle="Open a report from a link in the conversation or from Files." />
  if (result.isPending) return <p role="status" data-slot="report-loading" className="px-4 py-6 text-center text-sm text-soft-foreground">Loading report…</p>
  if (result.isError) return <ReportError result={result} />
  const data: FilePreviewData | { type: 'unavailable' | 'unpublished'; path: string; reason: string } = result.data!
  if (data.type !== 'file') return <State icon={<FileXIcon />} title={data.type === 'unpublished' ? 'Report not published' : 'Report unavailable'} subtitle={data.reason} />
  if (pane && !isHtmlPath(data.path)) return <State icon={<FileQuestionIcon />} title="Not an HTML report" subtitle="Open this published file in Files."
    action={<Link to={filesHref} className="inline-flex min-h-tap items-center rounded-md px-3 text-sm text-accent-text underline active:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">Open in Files</Link>} />
  if (data.tooLarge) return <State icon={<FileWarningIcon />} title="Too large to preview" subtitle={`${formatFileSize(data.size)} is past the 500 kB preview limit. Download it to read it.`} />
  if (data.binary) return <State icon={<FileQuestionIcon />} title="Binary file" subtitle="This file holds binary data, not readable HTML." />
  if (source) return <div className="bg-card"><CodeLines path={data.path} text={data.content ?? ''} /></div>
  return <HtmlReportFrame html={data.content ?? ''} title={`Report: ${name}`} fragment={fragment} className={pane ? 'min-h-0 flex-1' : 'min-h-[60dvh] flex-1'} />
}

function ReportError({ result }: { result: ReportQueryState }) {
  const missing = result.error instanceof ApiError && result.error.status === 404
  return <State icon={missing ? <FileXIcon /> : <TriangleAlertIcon size={16} />} tone={missing ? 'neutral' : 'danger'}
    title={missing ? REPORT_MISSING : 'Could not load this report'} subtitle={result.error?.message ?? 'Try again.'}
    action={<Button variant="outline" onClick={() => void result.refetch()}>Retry</Button>} />
}

function State({ icon, title, subtitle, tone = 'neutral', action }: { icon: ReactNode; title: string; subtitle: string; tone?: 'neutral' | 'danger'; action?: ReactNode }) {
  return <div data-slot="report-state" className="flex flex-col items-center gap-3 p-6">
    <CenteredState icon={icon} tone={tone} heading="h2" title={title} subtitle={subtitle} />
    {action}
  </div>
}
