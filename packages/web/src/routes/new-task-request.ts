import { useEffect, useState } from 'react'

import { ApiError } from '@/api/client-core'
import { isHostConnectionError } from '@/api/host-connection'
import { HostReportedSubmitError } from '@/components/composer/composer-view'
import { readNewTaskContent, updateNewTaskContent, type RunningRequest } from '@/lib/new-task-content'

/** After this time the locked form offers a way out. */
export const NO_ANSWER_MS = 30_000

/** The user stopped waiting. Nobody knows if the server did what was asked. */
export class NoAnswerError extends HostReportedSubmitError {
  constructor(kind: RunningRequest['kind']) {
    super(kind === 'start' ? 'No answer to the start. Check In flight before you start again.' : 'No answer to the plan.')
  }
}

export const CHECK_IN_FLIGHT = 'Could not confirm the start. Check In flight before you start again.'

/** Did the start end without an answer from the server? Then the task may be there. A 504 is the
 *  answer of a proxy, and a success that nobody can read is not a refusal. */
export function isUnconfirmed(kind: RunningRequest['kind'], error: unknown): boolean {
  if (kind !== 'start') return false
  return isHostConnectionError(error) || (error instanceof ApiError && (error.status < 400 || error.status === 504))
}

const errorText = (error: unknown) => error instanceof Error ? error.message : String(error)

/** Why a request failed, for a place that shows no hint below it. */
export function failureText(kind: RunningRequest['kind'], error: unknown): string {
  return isUnconfirmed(kind, error) ? `${CHECK_IN_FLIGHT} (${errorText(error)})` : errorText(error)
}

/**
 * One request of the form at a time. The store holds it, so a form that opens during the request is
 * locked too. The lock ends with the request, or when the user stops waiting. After that the
 * request goes on alone: `land` and `refused` get its late end, and it no longer owns the form.
 */
export async function runRequest<T>(contentKey: string, kind: RunningRequest['kind'], { send, land, refusedLate }: {
  send: () => Promise<T>
  land: (answer: T, late: boolean) => void
  refusedLate: (error: unknown) => void
}): Promise<void> {
  let stop!: () => void
  const stopped = new Promise<never>((_, reject) => { stop = () => reject(new NoAnswerError(kind)) })
  const running: RunningRequest = { kind, since: Date.now(), stop }
  const owns = () => readNewTaskContent(contentKey).running === running
  updateNewTaskContent(contentKey, { running, error: null })
  const endedLate = () => {
    if (readNewTaskContent(contentKey).error?.unanswered === running) updateNewTaskContent(contentKey, { error: null })
  }
  // Async: a send that throws at once ends the lock too.
  const work = (async () => send())().then(
    (answer) => {
      const late = !owns()
      if (late) endedLate()
      land(answer, late)
    },
    (error: unknown) => {
      if (owns()) throw error
      endedLate()
      refusedLate(error)
    },
  )
  try {
    await Promise.race([work, stopped])
    if (owns()) updateNewTaskContent(contentKey, { running: null })
  } catch (error) {
    if (owns()) {
      updateNewTaskContent(contentKey, {
        running: null,
        error: { message: errorText(error), connection: isHostConnectionError(error), unconfirmed: isUnconfirmed(kind, error), unanswered: error instanceof NoAnswerError ? running : null },
      })
    }
    throw error
  }
}

/** Is the request without an answer for so long that the user may stop waiting? */
export function useNoAnswerYet(running: RunningRequest | null): boolean {
  const [overdue, setOverdue] = useState<RunningRequest | null>(null)
  useEffect(() => {
    if (running === null) return
    const timer = setTimeout(() => setOverdue(running), running.since + NO_ANSWER_MS - Date.now())
    return () => clearTimeout(timer)
  }, [running])
  return running !== null && overdue === running
}
