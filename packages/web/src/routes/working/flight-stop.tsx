import { useLayoutEffect, useRef, useState } from 'react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { isLiveStatus } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { formatApiError, getRunRelationships } from '@/api/client'
import type { RunAddress } from '@/api/run-address'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { toast } from '@/components/ui/toaster'
import { runActionFlags } from '@/routes/task-thread/run-actions'
import { useWorkersLive } from '@/routes/task-thread/run-relationships'
import type { useStopAction } from '@/routes/task-thread/stop-action'

interface Question {
  address: RunAddress
  title: string
}

/** A failed or held root may only be stoppable because its workers are still live. */
async function canStillStop(run: ApiRun, address: RunAddress, signal: AbortSignal) {
  if (run.id !== address.runId || run.stopping || run.archived) return false
  if (runActionFlags(run).cancel) return true
  if (!runActionFlags(run, true).cancel) return false
  const family = await getRunRelationships(address.runId, { projectId: address.projectId, signal })
  return family.workers.some(worker => isLiveStatus(worker.status))
}

interface StopProps extends Question {
  run: ApiRun
  updating: boolean
  action: ReturnType<typeof useStopAction>
  read: () => Promise<ApiRun | undefined>
}

/** The lock is keyed by project/run. Leaving it also revokes a confirmation still being checked. */
export function useFlightStop({ run, address, title, action, read, updating }: StopProps) {
  const canStop = runActionFlags(run, useWorkersLive(run)).cancel
  const [question, setQuestion] = useState<Question>()
  const [checking, setChecking] = useState(false)
  const check = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => check.current?.abort(), [question])
  const ended = run.archived || !runActionFlags(run, true).cancel
  if (question && (ended || action.stopping || (!updating && !canStop))) setQuestion(undefined)

  async function confirmStop(target: Question) {
    if (check.current || action.stopping || target.address.runId !== address.runId || target.address.projectId !== address.projectId) return
    const controller = new AbortController()
    check.current = controller
    setChecking(true)
    try {
      const fresh = await read()
      const allowed = fresh && await canStillStop(fresh, target.address, controller.signal)
      if (controller.signal.aborted) return
      check.current = null
      setQuestion(undefined)
      if (allowed) await action.stop()
      else if (fresh) toast('This task can no longer be stopped.', { tone: 'danger' })
    } catch (error) {
      if (!controller.signal.aborted) {
        setQuestion(undefined)
        toast(formatApiError(error), { tone: 'danger' })
      }
    } finally {
      check.current = null
      setChecking(false)
    }
  }

  const stopAction = { stopping: action.stopping, stop: async () => setQuestion({ address, title }) }
  const dialog = question && <AlertDialog open onOpenChange={open => {
    if (!open) { check.current?.abort(); setQuestion(undefined) }
  }}>
    <AlertDialogContent>
      <AlertDialogHeader>
        <AlertDialogTitle>Stop this task?</AlertDialogTitle>
        <AlertDialogDescription className="wrap-anywhere">“{question.title}”</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogCancel>Cancel</AlertDialogCancel>
        <AlertDialogAction disabled={checking || action.stopping} onClick={event => {
          event.preventDefault()
          void confirmStop(question)
        }}>{checking ? 'Checking…' : 'Stop task'}</AlertDialogAction>
      </AlertDialogFooter>
    </AlertDialogContent>
  </AlertDialog>
  return { canStop, stopAction, dialog }
}
