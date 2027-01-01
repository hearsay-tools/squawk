import type { InstalledPlugin } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { usePackageTarget } from '@/api/package-target'
import { renderPluginError } from '@/components/skipped-plugins-banner'
import { RelativeTime } from '@/components/data-primitives'
import { Button } from '@/components/ui/button'
import { useNow } from '@/lib/use-now'
import { cn } from '@/lib/utils'
import { STATUS_LINE_ID } from './change-button'
import { hasEnded, type ChangesState, type EndedOperation } from './changes-state'
import { failureText, isReview, lostText, operationText, subjectOf } from './operation-text'

interface Line {
  readonly text: string
  /** A review that is ready shows in its dialog, or in another tab; the line only announces it. */
  readonly quiet?: boolean
  readonly detail?: string | undefined
  readonly endedAt?: string
}

/** The end of a review that this tab closed while it ran. */
const waitingReview = ({ flow }: ChangesState) => flow && !flow.open && hasEnded(flow.operation) ? flow.operation : null

function statusLine(state: ChangesState, failure: Error | null, plugins: readonly InstalledPlugin[], host?: string): Line | null {
  if (state.operation === undefined && failure) {
    return { text: 'Squawk did not answer. The plugin buttons are off until it answers.', detail: failure.message }
  }
  const line = operationLine(state, plugins, host)
  const waiting = waitingReview(state)
  return waiting && (!line || line.quiet) ? endLine(waiting, plugins, host) : line
}

const endLine = (operation: EndedOperation, plugins: readonly InstalledPlugin[], host?: string): Line => ({
  text: operationText(operation, plugins, host), endedAt: operation.endedAt,
  detail: operation.state === 'failed' ? failureText(operation, plugins).message : undefined,
})

function operationLine({ operation, watched, lost }: ChangesState, plugins: readonly InstalledPlugin[], host?: string): Line | null {
  if (lost) return { text: lostText(lost) }
  if (!operation || operation.id !== watched?.id) return null
  if (operation.state === 'running') {
    const text = operationText(operation, plugins, host)
    return { text: watched.mine ? text : `${text} Another tab or person started this. You can change plugins when it ends.` }
  }
  return { ...endLine(operation, plugins, host), quiet: operation.state === 'succeeded' && isReview(subjectOf(operation.request)) }
}

/**
 * The operation of the server that this tab started or saw run. The text is the page's one live
 * region, always mounted. The age stays outside it, so it is not read out each time it changes.
 */
export function OperationStatus({ state, failure, plugins, onOpen }: { state: ChangesState; failure: Error | null; plugins: readonly InstalledPlugin[]; onOpen: () => void }) {
  const now = useNow(30_000)
  const target = usePackageTarget()
  const line = statusLine(state, failure, plugins, target?.name)
  const visible = line !== null && !line.quiet
  return (
    <div data-slot="plugin-operation" className={cn('flex flex-col items-start gap-2', visible ? 'rounded-md border border-border bg-muted px-3.5 py-3 text-[13px] text-foreground' : 'sr-only')}>
      <p id={STATUS_LINE_ID} role="status" aria-live="polite" className="max-w-full [overflow-wrap:anywhere]">{line && target && `${target.name}: `}{line ? renderPluginError(line.text) : null}</p>
      {visible && line.detail !== undefined ? <p data-slot="plugin-operation-detail" className="max-w-full text-xs whitespace-pre-line [overflow-wrap:anywhere]">{line.detail}</p> : null}
      {visible && line.endedAt !== undefined ? <RelativeTime iso={line.endedAt} now={now} ago className="text-xs text-muted-foreground" /> : null}
      {visible && waitingReview(state) ? <Button type="button" variant="outline" size="sm" onClick={onOpen}>Open the review</Button> : null}
    </div>
  )
}
