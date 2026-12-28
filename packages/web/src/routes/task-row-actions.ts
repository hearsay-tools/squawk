import { useMutation } from '@tanstack/react-query'
import * as React from 'react'
import type { RunIndexEntry } from '@open-mercato/cezar-api-client'

import { archiveRun, formatApiError, pinRun, setRunRead } from '@/api/client'
import { runAddress, type RunAddress } from '@/api/run-address'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import { toast } from '@/components/ui/toaster'
import type { TaskRowModel } from '@/lib/task-model'

/** Names one task wherever it lives: its host, its project and its run. */
interface TaskRowTarget {
  hostId?: string | undefined
  projectId: string
  runId: string
  title: string
}

const addressOf = ({ hostId, projectId, runId }: TaskRowTarget): RunAddress => runAddress(runId, { projectId, hostId })

function targetOf({ hostId, projectId, runId, title }: TaskRowModel): TaskRowTarget | undefined {
  return projectId ? { hostId, projectId, runId, title } : undefined
}

/** One write to one indexed run: shown at once, put back when the server refuses it. */
function useTargetWrite(
  request: (address: RunAddress, on: boolean) => Promise<unknown>,
  patch: (on: boolean) => (run: RunIndexEntry) => RunIndexEntry,
) {
  const writer = useRunCacheWriter()
  return useMutation({
    mutationFn: ({ target, on }: { target: TaskRowTarget; on: boolean }) => request(addressOf(target), on),
    onMutate: ({ target, on }) => writer.patchIndex(addressOf(target), () => patch(on)),
    onError: (error: Error, { target }, context) => {
      context?.rollback()
      toast(`${target.title}: ${formatApiError(error)}`, { tone: 'danger' })
    },
    onSettled: (_data, _error, { target }, context) => {
      if (context) context.settle()
      else writer.invalidateAfter('indexed', addressOf(target))
    },
  })
}

function withRead(read: boolean) {
  return (run: RunIndexEntry): RunIndexEntry => {
    if (read) return { ...run, seenAt: new Date().toISOString() }
    const { seenAt: _dropped, ...rest } = run
    return rest
  }
}

/** Archive, pin and read for the rows of a list that spans projects and hosts. Every callback is
 *  stable: rows are memoised on their props. */
export function useTaskRowActions() {
  const { mutate: mutateArchive, mutateAsync: archiveAsync, isPending: archivePending } = useTargetWrite(
    archiveRun,
    (archived) => (run) => ({ ...run, archived }),
  )
  const { mutateAsync: mutateRead, isPending: readPending } = useTargetWrite(setRunRead, withRead)
  const { mutateAsync: mutatePin, isPending: pinPending } = useTargetWrite(
    pinRun,
    (pinned) => (run) => ({ ...run, pinned }),
  )

  const setArchived = React.useCallback(
    (row: TaskRowModel, on: boolean) => {
      const target = targetOf(row)
      if (target) mutateArchive({ target, on })
    },
    [mutateArchive],
  )
  /** The row's button and the phone card's swipe. Resolves `false` on a failure so the card snaps
   *  back; the write's own error toast says why. */
  const archive = React.useCallback(
    (row: TaskRowModel): Promise<boolean> => {
      const target = targetOf(row)
      if (!target) return Promise.resolve(false)
      return archiveAsync({ target, on: true }).then(
        () => true,
        () => false,
      )
    },
    [archiveAsync],
  )
  const setRead = React.useCallback(
    (row: TaskRowModel, on: boolean) => {
      const target = targetOf(row)
      return target && mutateRead({ target, on }).then(() => true, () => false)
    },
    [mutateRead],
  )
  const togglePin = React.useCallback(
    (row: TaskRowModel, on: boolean) => {
      const target = targetOf(row)
      return target && mutatePin({ target, on }).then(() => true, () => false)
    },
    [mutatePin],
  )
  return { archive, setArchived, setRead, togglePin, busy: archivePending || readPending || pinPending }
}
