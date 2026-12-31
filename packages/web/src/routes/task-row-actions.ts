import { useMutation, useQueryClient } from '@tanstack/react-query'
import * as React from 'react'
import type { RunIndexEntry, RunRecord } from '@open-mercato/cezar-api-client'
import { observedResult } from '@open-mercato/cezar-api-client/contract/run-predicates'

import { archiveRun, formatApiError, pinRun, setRunRead } from '@/api/client'
import { runAddress, type RunAddress } from '@/api/run-address'
import { useRunCacheWriter } from '@/api/use-run-cache-writer'
import { archivedToastMessage } from '@/components/sidebar-archive'
import { toast } from '@/components/ui/toaster'
import type { TaskRowModel } from '@/lib/task-model'
import { undoGroups } from './hangar/archive-read'

/** Names one task wherever it lives: its host, its project and its run. */
interface TaskRowTarget {
  hostId?: string | undefined
  projectId: string
  runId: string
  title: string
  /** The result on the row when the user acted. */
  seen: string
}

const addressOf = ({ hostId, projectId, runId }: TaskRowTarget): RunAddress => runAddress(runId, { projectId, hostId })

function targetOf({ hostId, projectId, runId, title, run }: TaskRowModel): TaskRowTarget | undefined {
  return projectId ? { hostId, projectId, runId, title, seen: observedResult(run) } : undefined
}

/** One write to one indexed run: shown at once, put back when the server refuses it. */
function useTargetWrite<T>(
  request: (address: RunAddress, on: boolean, seen: string) => Promise<T>,
  patch: (on: boolean) => (run: RunIndexEntry) => RunIndexEntry,
  onAccepted?: (answer: T, target: TaskRowTarget, on: boolean) => void,
) {
  const writer = useRunCacheWriter()
  return useMutation({
    mutationFn: ({ target, on }: { target: TaskRowTarget; on: boolean }) => request(addressOf(target), on, target.seen),
    onMutate: ({ target, on }) => writer.patchIndex(addressOf(target), () => patch(on)),
    onSuccess: (answer, { target, on }) => onAccepted?.(answer, target, on),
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

/** The notice of one archive. Undo needs its receipt, and goes to the host and project that the row
 *  named, because the user can be in another project by then. */
function useArchiveNotice() {
  const client = useQueryClient()
  return ({ archiveReceipt }: RunRecord, target: TaskRowTarget, archived: boolean) => {
    if (!archived) return
    const { runId: id, title } = target
    const undo = archiveReceipt && [{ address: addressOf(target), undo: [{ id, title, receipt: archiveReceipt.id }] }]
    toast(archivedToastMessage({ title }), undo && {
      action: { label: 'Undo', onAction: () => void undoGroups(client, undo) },
    })
  }
}

/** Archive, pin and read for the rows of a list that spans projects and hosts. Every callback is
 *  stable: rows are memoised on their props. */
export function useTaskRowActions() {
  const { mutate: mutateArchive, mutateAsync: archiveAsync, isPending: archivePending } = useTargetWrite(
    (address, archived, expectedResult) => archiveRun(address, archived, archived ? { expectedResult } : {}),
    (archived) => (run) => ({ ...run, archived }),
    useArchiveNotice(),
  )
  const { mutateAsync: mutateRead, isPending: readPending } = useTargetWrite(setRunRead, withRead)
  const { mutateAsync: mutatePin, isPending: pinPending } = useTargetWrite(
    (address, pinned) => pinRun(address, pinned),
    (pinned) => (run) => ({ ...run, pinned }),
  )

  const setArchived = React.useCallback(
    (row: TaskRowModel, on: boolean) => {
      const target = targetOf(row)
      if (target) mutateArchive({ target, on })
    },
    [mutateArchive],
  )
  /** Report failure to the row menu. The write shows its own error toast. */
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
