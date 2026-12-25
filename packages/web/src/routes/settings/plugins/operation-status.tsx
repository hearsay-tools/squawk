import type { InstalledPlugin } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { renderPluginError } from '@/components/skipped-plugins-banner'
import { RelativeTime } from '@/components/data-primitives'
import { Button } from '@/components/ui/button'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'
import { STATUS_LINE_ID } from './change-button'
import { hasEnded, type ChangesState } from './changes-state'
import { failureText, isReview, lostText, operationText, subjectOf } from './operation-text'

interface Line {
  readonly text: string
  /** A review that is ready shows in its dialog; the line only announces it. */
  readonly quiet?: boolean
  readonly detail?: string | undefined
  readonly endedAt?: string
}

function statusLine({ operation, watched, lost, flow }: ChangesState, plugins: readonly InstalledPlugin[]): Line | null {
  if (lost) return { text: lostText(lost) }
  if (!operation || operation.id !== watched?.id) return null
  const text = operationText(operation, plugins)
  if (operation.state === 'running') {
    return { text: watched.mine ? text : `${text} Another tab or person started this. You can change plugins when it ends.` }
  }
  const waiting = flow?.id === operation.id && !flow.open
  return {
    text, endedAt: operation.endedAt,
    quiet: operation.state === 'succeeded' && isReview(subjectOf(operation.request)) && !waiting,
    detail: operation.state === 'failed' ? failureText(operation, plugins).message : undefined,
  }
}

/**
 * The operation of the server that this tab started or saw run. The text is the page's one live
 * region, always mounted. The age stays outside it, so it is not read out each time it changes.
 */
export function OperationStatus({ state, plugins, onOpen }: { state: ChangesState; plugins: readonly InstalledPlugin[]; onOpen: () => void }) {
  const now = useNow(30_000)
  const line = statusLine(state, plugins)
  const { flow } = state
  const visible = line !== null && !line.quiet
  return (
    <div data-slot="plugin-operation" className={cn('flex flex-col items-start gap-2', visible ? 'rounded-md border border-border bg-muted px-3.5 py-3 text-[13px] text-foreground' : 'sr-only')}>
      <p id={STATUS_LINE_ID} role="status" aria-live="polite" className="max-w-full [overflow-wrap:anywhere]">{line ? renderPluginError(line.text) : null}</p>
      {visible && line.detail !== undefined ? <p data-slot="plugin-operation-detail" className="max-w-full text-xs whitespace-pre-line [overflow-wrap:anywhere]">{line.detail}</p> : null}
      {visible && line.endedAt !== undefined ? <RelativeTime iso={line.endedAt} now={now} ago className="text-xs text-muted-foreground" /> : null}
      {visible && flow && !flow.open && hasEnded(flow.operation) ? <Button type="button" variant="outline" size="sm" onClick={onOpen}>Open the review</Button> : null}
    </div>
  )
}
