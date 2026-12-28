import * as React from 'react'
import { RelativeTime } from '@/components/data-primitives'
import { StationPageContext } from '@/components/shell-contexts'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { useSelection } from '@/routes/needs-you/use-selection'
import type { Result } from './hangar-model'
import { ResultFrame } from './result-frame'
import { ResultGlyph, RowFacts } from './result-facts'
import { useReadResultAgain } from './use-result-writes'

/** The unread results of a Finished page. */
export interface UnreadSource {
  /** A change of the scope is another page: its open result and its place start again. */
  scope: string
  /** Every unread result, also one that the search or a filter hides. */
  all: readonly Result[]
  /** The ones in view, in the order of the page. */
  shown: readonly Result[]
  /** The ids of the projects of this host that could not be read. */
  unreadable: readonly string[]
  /** Not every host has answered yet, so there can be more unread results. */
  incomplete: boolean
}

interface ResultRowProps {
  row: Result
  now: number
  showCost: boolean
  onOpen: () => void
  /** An action was accepted: the row waits for the list and takes no second action. */
  settled: boolean
  notRead: boolean
  onReadAgain: () => void
}

function ResultRow({ row, now, showCost, onOpen, settled, notRead, onReadAgain }: ResultRowProps) {
  const content = <>
    <ResultGlyph failed={row.run.status === 'failed'} className="mt-0.5" />
    <span className="flex min-w-0 flex-1 flex-col gap-1">
      <span data-slot="result-title" className="line-clamp-2 text-sm leading-snug font-semibold wrap-anywhere">{row.title}</span>
      <RowFacts row={row} showCost={showCost} />
    </span>
    <RelativeTime iso={row.version} now={now} ago className="mt-0.5 shrink-0 text-xs text-muted-foreground" />
  </>
  const line = 'flex min-h-tap w-full min-w-0 items-start gap-3 px-3 py-3 text-start md:px-4'
  const divided = '[[data-slot=hangar-result-row]+&]:border-t border-border'
  if (!settled) {
    return <button type="button" data-slot="hangar-result-row" data-run-id={row.runId} aria-expanded={false} onClick={onOpen}
      className={cn(line, divided, 'pointer-hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring')}>{content}</button>
  }
  return <div data-slot="hangar-result-row" data-run-id={row.runId} data-settled className={cn(divided, 'text-muted-foreground')}>
    <div className={line}>{content}</div>
    {notRead ? <p role="alert" className="flex flex-wrap items-center gap-2 px-3 pb-3 text-xs md:px-4">
      Your action was done, but the list could not be read again. <Button size="sm" variant="outline" onClick={onReadAgain}>Read again</Button>
    </p> : null}
  </div>
}

function emptyText({ all, unreadable, incomplete }: UnreadSource): string {
  if (all.length > 0) return 'No unread result matches the search and the filters.'
  return unreadable.length > 0 || incomplete ? 'Not all results could be read yet.' : 'New results appear here.'
}

/** The focus follows a move. After an action it goes to the next result, except when the user is
 *  already somewhere else on the page, for example in the search field. */
function takesFocus(focus: 'move' | 'advance' | undefined, column: HTMLElement | null) {
  if (focus !== 'advance') return focus === 'move'
  const active = document.activeElement
  return !active || active === document.body || column?.contains(active) === true
}

/** The unread results: one open in place, the others one row each. */
export function UnreadResults({ source, now, showCost, marked = [], onSettled }: {
  source: UnreadSource
  now: number
  showCost: boolean
  /** The keys of the results that Mark all read took. */
  marked?: readonly string[]
  /** Gets the keys of the closed rows whose action was accepted, while the list still has them. */
  onSettled?: (keys: readonly string[]) => void
}) {
  const { all, shown, unreadable } = source
  const context = React.useContext(StationPageContext)
  const selection = useSelection(shown, 'hangar', all)
  React.useLayoutEffect(() => onSettled?.(selection.settled), [onSettled, selection.settled])
  const readAgain = useReadResultAgain()
  const [notRead, setNotRead] = React.useState<readonly string[]>([])
  const column = React.useRef<HTMLElement>(null)
  const frame = React.useRef<HTMLDivElement>(null)
  const display = selection.open ?? selection.stale
  React.useLayoutEffect(() => {
    if (takesFocus(selection.focus, column.current)) frame.current?.focus({ preventScroll: selection.focus === 'advance' })
  }, [selection.focus, display?.key])

  const read = async (row: Result) => {
    setNotRead(keys => keys.filter(key => key !== row.key))
    const answer = await readAgain(row)
    if (answer === 'unread') selection.restore(row.key)
    if (answer === 'not-read') setNotRead(keys => [...keys, row.key])
  }
  const none = all.length === 0 && unreadable.length === 0 && !source.incomplete && !context.incomplete && !context.unread
  const open = <div key="open" ref={frame} data-slot="hangar-focus" tabIndex={-1}
    {...(display ? {} : { role: 'region', 'aria-label': none ? 'No unread results' : 'Unread results' })}
    className="my-1 min-w-0 rounded-xl focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
    {display ? <ResultFrame key={display.key} row={display} now={now} showCost={showCost} gone={selection.stale !== undefined}
      unreadable={display.hostId === undefined && unreadable.includes(display.address.projectId)}
      marked={marked.includes(display.key)} hasNext={selection.visible.some(row => row.key !== display.key)}
      setDetailStale={selection.setDetailStale} onSettled={() => selection.resolve(display.key)} onChanged={() => read(display)} />
      : <p className="px-1 py-2 text-sm text-muted-foreground">{emptyText({ ...source, all: all.filter(row => !selection.isSettled(row.key)) })}</p>}
  </div>
  const closed = (row: Result) => <ResultRow key={row.key} row={row} now={now} showCost={showCost} onOpen={() => selection.select(row.key)}
    settled={selection.isSettled(row.key)} notRead={notRead.includes(row.key)} onReadAgain={() => void read(row)} />
  const at = Math.max(selection.at, 0)
  const entries = [
    ...shown.slice(0, at).map(row => ({ row, node: closed(row) })),
    { row: display, node: open },
    ...shown.slice(selection.open ? at + 1 : at).map(row => ({ row, node: closed(row) })),
  ]
  const firstRemote = entries.findIndex(({ row }) => row?.hostId !== undefined)
  return <section ref={column} data-slot="hangar-unread" aria-label="Unread results" className="flex min-w-0 flex-col">
    {entries.flatMap(({ node }, index) => index === firstRemote
      ? [<h2 key="other-hosts" className="mt-4 mb-1 text-sm font-semibold">On other hosts</h2>, node] : [node])}
    {display ? <p className="mt-2 hidden text-xs text-muted-foreground md:block">J / K next or previous result · E archive</p> : null}
  </section>
}
