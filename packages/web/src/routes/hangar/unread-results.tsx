import * as React from 'react'
import { Link } from 'react-router'
import { ArchiveIcon, CheckIcon, ExternalLinkIcon } from 'lucide-react'
import type { TaskRowModel } from '@/lib/task-model'
import { useBareKeys } from '@/lib/bare-keys'
import { useSelectionCursor } from '@/routes/needs-you/use-selection'
import { useProjectRun } from '@/api/queries'
import { Markdown } from '@/routes/task-thread/markdown'
import { Failure } from './failure'
import type { TaskRowActions } from '../finished-source'
import { Button } from '@/components/ui/button'
import { RelativeTime } from '@/components/data-primitives'

function resultText(row: TaskRowModel): string | undefined {
  return row.run.status === 'failed' ? row.run.error : row.run.reportHeadline
}

function ResultDetails({ row, onResolved, stale = false }: { row: TaskRowModel; onResolved: () => void; stale?: boolean }) {
  const detail = useProjectRun(row.projectId, row.runId, true, { staleTime: 0, refetchOnMount: 'always', hostId: row.hostId })
  if (detail.isError) return <p role="alert">Could not load task details. <Button variant="outline" onClick={() => void detail.refetch()}>Retry</Button></p>
  if (!detail.data || !detail.isFetchedAfterMount) return <p role="status">Loading task details…</p>
  if (detail.data.status === 'failed') {
    return <Failure record={{ projectId: row.projectId ?? 'default', runId: row.runId, blockingReason: row.run.error ?? '', hostId: row.hostId }}
      run={detail.data} version={detail.data.finishedAt ?? detail.data.createdAt} onResolved={onResolved} stale={stale} />
  }
  const summary = detail.data.report?.state ?? resultText(row)
  return summary ? <div data-slot="result-summary"><Markdown document breaks>{summary}</Markdown></div> : <p>No summary.</p>
}

function ResultRow({ row, active, onOpen, now }: { row: TaskRowModel; active: boolean; onOpen: () => void; now: number }) {
  return <button type="button" data-slot="hangar-result-row" data-run-id={row.runId} data-active={active || undefined}
    className="flex w-full items-start justify-between gap-3 border-b border-border px-3 py-3 text-left" onClick={onOpen}>
    <span className="min-w-0"><span className="block truncate font-semibold">{row.title}</span>
      <span className="block truncate text-xs text-muted-foreground">{row.projectName ?? ''}{row.run.reportHeadline ? ` · ${row.run.reportHeadline}` : row.run.error ? ` · ${row.run.error}` : ''}</span>
    </span><RelativeTime iso={row.run.finishedAt ?? row.run.createdAt} now={now} ago className="shrink-0 text-xs text-muted-foreground" />
  </button>
}

export function UnreadResults({ rows, actions, now }: { rows: readonly TaskRowModel[]; actions: TaskRowActions; now: number }) {
  const selection = useSelectionCursor(rows, 'hangar')
  const frame = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => {
    if (selection.focus) frame.current?.focus({ preventScroll: true })
  }, [selection.focus, selection.open?.key])
  const advance = () => {
    const next = rows[selection.position + 1] ?? rows[selection.position - 1]
    if (next) selection.select(next.key)
    else selection.resolve(open?.key ?? '')
  }
  const open = selection.open
  const stale = selection.stale
  const display = open ?? stale
  const markRead = () => {
    if (!open || !actions.setRead) return
    actions.setRead(open, true)
    advance()
  }
  const archive = () => {
    if (!open || !actions.archive) return
    void actions.archive(open).then((ok) => { if (ok) advance() })
  }
  useBareKeys({ 'archive-result': archive }, 'hangar')
  if (!rows.length && !display) return null
  return <section data-slot="hangar-unread" aria-label="Unread results" className="min-w-0 space-y-2">
    {display ? <div ref={frame} tabIndex={-1} data-slot="hangar-result-frame" className="rounded-xl border border-border bg-card p-4 outline-none">
      <div className="mb-3 flex items-center justify-between gap-3 text-xs uppercase"><span className={display.run.status === 'failed' ? 'text-semantic-red' : 'text-semantic-green'}>
        {display.run.status === 'failed' ? 'Failed result' : 'Finished result'}</span><RelativeTime iso={display.run.finishedAt ?? display.run.createdAt} now={now} ago /></div>
      <h2 className="text-xl font-semibold">{display.title}</h2>
      <div className="mt-3"><ResultDetails row={display} onResolved={advance} stale={stale !== undefined} /></div>
      <div className="mt-4 flex flex-wrap gap-2">
        <Button size="sm" variant="outline" asChild><Link to={display.href}><ExternalLinkIcon aria-hidden="true" />Open task</Link></Button>
        <Button size="sm" variant="outline" disabled={stale !== undefined} onClick={markRead}><CheckIcon aria-hidden="true" />Mark read</Button>
        {display.run.status !== 'failed' ? <Button size="sm" variant="outline" disabled={stale !== undefined} onClick={archive}><ArchiveIcon aria-hidden="true" />Archive</Button> : null}
      </div>
    </div> : null}
    {rows.filter((row) => row.key !== open?.key).map(row => <ResultRow key={row.key} row={row} active={false} onOpen={() => selection.select(row.key)} now={now} />)}
    {rows.length > 1 ? <p className="text-xs text-muted-foreground">J / K next or previous result · E archive</p> : null}
  </section>
}
