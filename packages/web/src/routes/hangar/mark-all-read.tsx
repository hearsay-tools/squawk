import * as React from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { formatApiError, setRunRead } from '@/api/client'
import { runAddress } from '@/api/run-address'
import { Count } from '@/components/data-primitives'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { hostIsOffline, type Result } from './hangar-model'
import { readResultAgain } from './use-result-writes'

const results = (count: number) => `${count} ${count === 1 ? 'result' : 'results'}`

/** Names each host that refused, with its first reason. */
function refusal(rows: readonly Result[], answers: readonly PromiseSettledResult<unknown>[]): string | null {
  const reasons = new Map<string, string>()
  answers.forEach((answer, index) => {
    const host = rows[index]?.hostLabel ?? 'This server'
    if (answer.status === 'rejected' && !reasons.has(host)) reasons.set(host, formatApiError(answer.reason))
  })
  if (reasons.size === 0) return null
  const others = answers.filter(answer => answer.status === 'fulfilled')
  const rest = others.length > 0 && others.every(({ value }) => value === 'marked') ? ' The other results are read.' : ''
  return `Mark all read failed on ${Array.from(reasons, ([host, reason]) => `${host} (${reason})`).join(', ')}.${rest}`
}

const PARALLEL_WRITES = 4

/** Runs one write for each row, a few at a time, so the other requests of the page still get
 *  through. The answers are in the order of the rows. */
async function settleAll(rows: readonly Result[], write: (row: Result) => Promise<unknown>) {
  const answers: PromiseSettledResult<unknown>[] = []
  const queue = rows.entries()
  const work = async () => {
    for (const [index, row] of queue) {
      const [answer] = await Promise.allSettled([write(row)])
      answers[index] = answer
    }
  }
  await Promise.all(Array.from({ length: PARALLEL_WRITES }, work))
  return answers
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
  const rows = shown.filter(row => !hostIsOffline(row))
  const mark = async (taken: readonly Result[]) => {
    if (pending || taken.length === 0) return
    setPending(true)
    setError(null)
    const answers = await settleAll(taken, async row => {
      // While it waited for its turn, the task can have finished again. The user has not seen that result.
      if (!present.current.some(item => item.key === row.key)) return 'gone'
      await setRunRead(runAddress(row.runId, row.address), true)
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
    <Button ref={button} type="button" variant="ghost" size="sm" data-slot="mark-all-read" className={cn('-my-px -mr-1 ml-auto px-1', OFF)} aria-disabled={pending} aria-busy={pending}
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
