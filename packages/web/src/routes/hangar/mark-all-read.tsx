import * as React from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { formatApiError, setRunRead } from '@/api/client'
import { runAddress } from '@/api/run-address'
import { Count } from '@/components/data-primitives'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { settleAll } from '@/lib/settle-all'
import { isStaleResult, skippedLines } from '@/lib/stale-result'
import { cn } from '@/lib/utils'
import { hostIsOffline, type Result } from './hangar-model'
import { readResultAgain } from './use-result-writes'

const results = (count: number) => `${count} ${count === 1 ? 'result' : 'results'}`

/** Names each task that is past its result, and each host that refused with its first reason. */
function refusal(rows: readonly Result[], answers: readonly PromiseSettledResult<unknown>[]): string | null {
  const reasons = new Map<string, string>()
  const skipped: { title: string; reason: string }[] = []
  answers.forEach((answer, index) => {
    const row = rows[index]
    if (!row) return
    if (answer.status === 'fulfilled') {
      if (answer.value === 'gone') skipped.push({ title: row.title, reason: 'This result is no longer unread.' })
      return
    }
    const host = row.hostLabel ?? 'This server'
    if (isStaleResult(answer.reason)) skipped.push({ title: row.title, reason: formatApiError(answer.reason) })
    else if (!reasons.has(host)) reasons.set(host, formatApiError(answer.reason))
  })
  const failed = reasons.size > 0 ? [`Mark all read failed on ${Array.from(reasons, ([host, reason]) => `${host} (${reason})`).join(', ')}.`] : []
  const others = answers.filter(answer => answer.status === 'fulfilled')
  if (failed.length > 0 && skipped.length === 0 && others.length > 0) failed.push('The other results are read.')
  const left = skipped.length > 0 ? `Not marked as read: ${skippedLines(skipped).join(' ')}` : ''
  return [...failed, left].filter(Boolean).join(' ') || null
}

/** Marks exactly the results that the user saw, one request each: a result that finishes meanwhile
 *  stays unread. A host that is offline takes no part. */
export function useMarkAllRead(shown: readonly Result[], all: readonly Result[]) {
  const present = React.useRef(all)
  React.useLayoutEffect(() => { present.current = all }, [all])
  const client = useQueryClient()
  const [pending, setPending] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [accepted, setAccepted] = React.useState<readonly string[]>([])
  // Keep the mark for the frame's first render without its result, then let it go.
  // Mark unread can bring back the same finish. Its next removal is a different action.
  React.useEffect(() => {
    if (!accepted.length) return
    const unread = new Set(all.map(row => row.key))
    const remaining = accepted.filter(key => unread.has(key))
    if (remaining.length !== accepted.length) setAccepted(remaining)
  }, [accepted, all])
  const rows = shown.filter(row => !hostIsOffline(row))
  const mark = async (taken: readonly Result[]) => {
    if (pending || taken.length === 0) return
    setPending(true)
    setError(null)
    const answers = await settleAll(taken, async row => {
      // While it waited for its turn, the task can have finished again. The user has not seen that result.
      if (!present.current.some(item => item.key === row.key)) return 'gone'
      await setRunRead(runAddress(row.runId, row.address), true, row.version)
      return 'marked'
    })
    setAccepted(taken.flatMap((row, index) => {
      const answer = answers[index]
      return answer?.status === 'fulfilled' && answer.value === 'marked' ? [row.key] : []
    }))
    const refused = refusal(taken, answers)
    setError(refused)
    const owners = new Map(taken.map(row => [JSON.stringify([row.hostId, row.hostId === undefined ? row.address.projectId : '']), row]))
    const lists = await Promise.all(Array.from(owners.values(), row => readResultAgain(client, row)))
    if (refused === null && lists.includes('not-read')) setError('The results are marked as read, but the list could not be read again.')
    setPending(false)
  }
  return { rows, pending, error, /** The keys that the last press marked. */ accepted, dismissError: () => setError(null), /** Takes the results of the moment when the user pressed or was asked. */ mark: (taken: readonly Result[]) => void mark(taken) }
}

/** The look of a disabled button. `disabled` itself would take the focus away while the marks are on their way. */
const OFF = 'aria-disabled:pointer-events-none aria-disabled:opacity-50 forced-colors:aria-disabled:text-[GrayText] forced-colors:aria-disabled:**:text-[GrayText]'

/** It asks first when a failed result is among them. */
export function MarkAllReadButton({ all: { rows, pending, mark } }: { all: ReturnType<typeof useMarkAllRead> }) {
  const [asking, setAsking] = React.useState(false)
  const [asked, setAsked] = React.useState(rows)
  const button = React.useRef<HTMLButtonElement>(null)
  if (rows.length === 0) {
    // Nothing is left to ask about. The next result needs a new press.
    if (asking) setAsking(false)
    return null
  }
  const failures = (of: readonly Result[]) => of.filter(row => row.run.status === 'failed').length
  const failed = failures(asked)
  const press = () => {
    if (pending) return
    if (failures(rows) === 0) return mark(rows)
    setAsked(rows)
    setAsking(true)
  }
  return <>
    <Button ref={button} type="button" variant="ghost" size="sm" data-slot="mark-all-read" className={cn('-my-px px-1', OFF)} aria-disabled={pending} aria-busy={pending}
      onClick={press}>
      <span className="underline decoration-dotted underline-offset-4">Mark all read</span> <Count value={rows.length} className="text-muted-foreground" />
    </Button>
    <AlertDialog open={asking} onOpenChange={setAsking}>
      <AlertDialogContent data-slot="mark-all-read-dialog" onCloseAutoFocus={(event) => { event.preventDefault(); button.current?.focus() }}>
        <AlertDialogHeader>
          <AlertDialogTitle>Mark {results(asked.length)} as read?</AlertDialogTitle>
          <AlertDialogDescription>{failed === asked.length ? (failed === 1 ? 'It failed.' : 'All of them failed.') : `${failed} of them failed.`} You find read results in the list on this page.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => mark(asked)}>Mark all read</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </>
}
