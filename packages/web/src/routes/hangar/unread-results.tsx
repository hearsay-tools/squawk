import * as React from 'react'
import { projectAddress } from '@/api/run-address'
import { RelativeTime } from '@/components/data-primitives'
import { StationPageContext } from '@/components/shell-contexts'
import { DecisionWrite } from '@/lib/decision-write'
import type { TaskRowModel } from '@/lib/task-model'
import { useSelectionCursorState } from '@/routes/needs-you/use-selection'
import { resultFinishedAt } from './hangar-model'
import { ResultFrame } from './result-frame'

function result(row: TaskRowModel) {
  const { projectId } = projectAddress(row)
  const version = resultFinishedAt(row.run)
  const identity = [row.hostId ?? '', projectId, row.runId, version]
  return { ...row, projectId, version, identity, key: JSON.stringify(identity) }
}

export type Result = ReturnType<typeof result>

function ResultRow({ row, active, onOpen, now }: { row: TaskRowModel; active: boolean; onOpen: () => void; now: number }) {
  return <button type="button" data-slot="hangar-result-row" data-run-id={row.runId} data-active={active || undefined}
    className="flex w-full items-start justify-between gap-3 border-b border-border px-3 py-3 text-left" onClick={onOpen}>
    <span className="min-w-0"><span className="block truncate font-semibold">{row.title}</span>
      <span className="block truncate text-xs text-muted-foreground">{row.projectName ?? ''}{row.run.reportHeadline ? ` · ${row.run.reportHeadline}` : row.run.error ? ` · ${row.run.error}` : ''}</span>
    </span><RelativeTime iso={row.run.finishedAt ?? row.run.createdAt} now={now} ago className="shrink-0 text-xs text-muted-foreground" />
  </button>
}

export function UnreadResults({ rows, now, incomplete }: { rows: readonly TaskRowModel[]; now: number; incomplete?: boolean }) {
  const context = React.useContext(StationPageContext)
  const selection = useSelectionCursorState(rows.map(result), undefined, 'hangar')
  const display = selection.open ?? selection.stale
  const frame = React.useRef<HTMLDivElement>(null)
  React.useLayoutEffect(() => {
    if (selection.focus) frame.current?.focus({ preventScroll: true })
  }, [selection.focus, display?.key])
  const renderRow = (item: Result) => <ResultRow key={item.key} row={item} active={false} onOpen={() => selection.select(item.key)} now={now} />
  const complete = !incomplete && !context.incomplete && !context.unread
  return <section data-slot="hangar-unread" aria-label="Unread results" className="min-w-0 space-y-2">
    {selection.visible.slice(0, Math.max(selection.position, 0)).map(renderRow)}
    <div ref={frame} data-slot="hangar-focus" tabIndex={-1} className="rounded-xl focus-visible:outline-2 focus-visible:outline-ring">
      {display ? <DecisionWrite key={display.key} identity={display.identity} title={display.title}>
        <ResultFrame row={display} now={now} stale={!!selection.stale} setDetailStale={selection.setDetailStale}
          resolve={() => selection.resolve(display.key)} />
      </DecisionWrite> : complete && !context.data ? <p>No unread results</p> : null}
    </div>
    {selection.visible.slice(selection.position + 1).map(renderRow)}
    {rows.length > 1 ? <p className="text-xs text-muted-foreground">J / K next or previous result · E archive</p> : null}
  </section>
}
