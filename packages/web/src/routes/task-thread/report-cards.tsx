import { createContext, useContext, type MouseEvent } from 'react'
import { Link } from 'react-router'

import { useArtifactMetadata } from '@/api/queries'
import { ArrowUpRightIcon } from '@/components/design-icons'
import { isHtmlPath } from '@/lib/html-report'
import { reportTitle } from '@/lib/report-title'

import { TaskFileContext, taskFileHref, type TaskFileContextValue } from './file-links'
import { markdownLinks } from './markdown-links'

/** A modal host (the subagent sheet) closes before the report's tab opens. */
export const ReportOpenContext = createContext<(() => void) | undefined>(undefined)

/** The stable row identity belongs to the transcript, including nested entry scopes. */
export const ReportMessageKeyContext = createContext<string | undefined>(undefined)

export interface ReportReference {
  runId: string
  artifactId: string
  label: string
  href: string
}

/** Only owned publication links qualify. Metadata decides whether the publication is HTML. */
export function reportReferences(text: string, context: TaskFileContextValue): ReportReference[] {
  const references = new Map<string, ReportReference>()
  for (const link of markdownLinks(text)) {
    const href = taskFileHref(link.href, context)
    if (!href) continue
    const target = new URL(href, 'https://cockpit.invalid')
    const match = /^\/p\/([^/]+)\/tasks\/([^/]+)\/report$/.exec(target.pathname)
    const flat = /^\/tasks\/([^/]+)\/report$/.exec(target.pathname)
    const artifactId = target.searchParams.get('artifact')
    if (!artifactId || (match ? decodeURIComponent(match[1]!) !== context.projectId : !flat)) continue
    const runId = decodeURIComponent(match ? match[2]! : flat![1]!)
    const key = `${runId}:${artifactId}`
    if (!references.has(key)) references.set(key, { runId, artifactId, label: link.label, href })
  }
  return [...references.values()]
}

export function reportButtonId(messageKey: string, artifactId: string): string {
  return `report-card-${encodeURIComponent(messageKey)}-${artifactId}`
}

export function ReportCards({ text, messageKey }: { text: string; messageKey?: string | undefined }) {
  const context = useContext(TaskFileContext)
  const rowKey = useContext(ReportMessageKeyContext)
  const opener = messageKey ?? rowKey
  if (!context || opener === undefined) return null
  const references = reportReferences(text, context)
  if (references.length === 0) return null
  return <div data-slot="report-cards" className="flex flex-col gap-3 [margin-block-start:1rem]">
    {references.map(reference => <ReportCard key={`${reference.runId}:${reference.artifactId}`} reference={reference} messageKey={opener} />)}
  </div>
}

/** A report's tab: `/tasks/:runId/report/:reportId`, under the link's project, with its fragment
 *  (hearsay-tools/squawk#4744). */
export function reportTabHref(reference: Pick<ReportReference, 'artifactId' | 'href'>): string {
  const target = new URL(reference.href, 'https://cockpit.invalid')
  return `${target.pathname}/${encodeURIComponent(reference.artifactId)}${target.hash}`
}

/** A plain click on a report link closes the sheet that holds the card first: beside Session the
 *  sheet stays mounted and would cover the report tab. Modified clicks open a new tab and leave it. */
function openOnPlainClick(onOpen: (() => void) | undefined) {
  return (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
    onOpen?.()
  }
}

function ReportCard({ reference, messageKey }: { reference: ReportReference; messageKey: string }) {
  const { artifactId, runId, label } = reference
  const onOpen = useContext(ReportOpenContext)
  const context = useContext(TaskFileContext)
  const metadata = useArtifactMetadata(runId, artifactId)
  if (metadata.isError) return <Link id={reportButtonId(messageKey, artifactId)} data-slot="report-card-fallback" to={reportTabHref(reference)} onClick={openOnPlainClick(onOpen)}>{label}</Link>
  const artifact = metadata.data?.artifact
  if (artifact && !isHtmlPath(artifact.name)) return null
  // A report's tab belongs to the task that published it: a worker's report opens the worker's task.
  const elsewhere = context !== null && context.runId !== runId
  return <section data-slot="report-card" data-artifact-id={artifactId} data-report-run-id={runId} aria-busy={metadata.isPending} className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3 text-foreground">
    <h3 className="break-words text-sm font-medium">{artifact ? reportTitle(artifact) : label}</h3>
    <p className="text-xs text-soft-foreground">HTML report</p>
    <Link id={reportButtonId(messageKey, artifactId)} to={reportTabHref(reference)}
      aria-label={elsewhere ? 'Read report in its task' : undefined}
      onClick={openOnPlainClick(onOpen)}
      className={`inline-flex min-h-tap min-w-tap items-center gap-1 self-start rounded-md border border-border px-3 text-sm active:bg-muted focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring ${metadata.isPending ? 'text-soft-foreground' : 'text-accent-text'}`}>
      Read report
      {elsewhere ? <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0" /> : null}
    </Link>
  </section>
}
