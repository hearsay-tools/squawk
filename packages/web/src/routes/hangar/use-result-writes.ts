import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import type { HostsRunsIndexResponse, RunRecord, RunSummary, RunsIndexResponse } from '@open-mercato/cezar-api-client'
import { observedResult } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { archiveRun, formatApiError, setRunRead } from '@/api/client'
import { queryKeys } from '@/api/queries'
import { runAddress } from '@/api/run-address'
import { HOSTS_RUNS_INDEX_QUERY_KEY, RUNS_INDEX_QUERY_KEY, hostsRunsIndexSync } from '@/api/runs-index-sync'
import { archivedToastMessage, undoArchive, type ArchivedTask } from '@/components/sidebar-archive'
import { toast } from '@/components/ui/toaster'
import { useStartDecisionWrite } from '@/lib/decision-write'
import { isStaleResult, namingStaleTask } from '@/lib/stale-result'
import { resultPlace, type Result } from './hangar-model'

/** What the list says about a result after an accepted write. */
type ListAnswer = 'gone' | 'unread' | 'not-read'

function answer(run: RunSummary | undefined, { version }: Result): ListAnswer {
  return run && resultPlace(run) === 'unread' && observedResult(run) === version ? 'unread' : 'gone'
}

/** Read the lists that show the result again, and find it there. */
export async function readResultAgain(client: QueryClient, result: Result): Promise<ListAnswer> {
  const { projectId, hostId } = result.address
  if (hostId !== undefined) {
    await hostsRunsIndexSync(client).reconcileHosts([hostId])
    const index = client.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)
    const host = index?.hosts.find(item => item.id === hostId)
    if (!host?.loaded || host.stale || host.state !== 'connected') return 'not-read'
    return answer(index?.runs.find(run => run.hostId === hostId && run.projectId === projectId && run.id === result.runId), result)
  }
  await Promise.all([RUNS_INDEX_QUERY_KEY, [projectId, 'runs']].map(queryKey => client.invalidateQueries({ queryKey })))
  const list = client.getQueryCache().find<RunSummary[]>({ queryKey: queryKeys.runs.list(projectId), exact: true })
  if (list?.isActive()) return list.state.status === 'success' ? answer(list.state.data?.find(run => run.id === result.runId), result) : 'not-read'
  const index = client.getQueryState<RunsIndexResponse>(RUNS_INDEX_QUERY_KEY)
  if (index?.status !== 'success') return 'not-read'
  return answer(index.data?.runs.find(run => run.projectId === projectId && run.id === result.runId), result)
}

interface WriteOptions {
  row: Result
  /** A new press. Keeps the text of the result until it is settled, also when its frame is gone. */
  start: () => () => void
  /** Takes the text of the result out of its draft, and gives the way to put it back. */
  takeNote: () => () => void
  onAccepted: () => void
  /** The list must be read again: after the write, and after an Undo. */
  onChanged: () => Promise<void>
  /** The write failed. The reason is there when the task was past this result. */
  onRefused: (reason?: string) => void
}

/** Archive and Mark read of the open result, on the host that owns it. Nothing is shown before the
 *  server accepts: until the list is read again, the result is still in its one place. */
export function useResultWrites({ row, start, takeNote, onAccepted, onChanged, onRefused }: WriteOptions) {
  const lock = useStartDecisionWrite()
  const { address, runId, title, version } = row
  const write = async (request: () => Promise<RunRecord>, accepted?: (putBack: () => void, answer: RunRecord) => void) => {
    const release = lock()
    if (!release) return
    const letGo = start()
    let answered: RunRecord
    try {
      answered = await namingStaleTask(title, request())
    } catch (error) {
      letGo()
      release(formatApiError(error), true)
      const stale = isStaleResult(error)
      onRefused(stale ? formatApiError(error) : undefined)
      if (stale) void onChanged()
      return
    }
    const putBack = takeNote()
    letGo()
    onAccepted()
    release()
    void onChanged()
    accepted?.(putBack, answered)
  }
  const undo = async (task: ArchivedTask, putBack: () => void) => {
    const back = await undoArchive(address, [task], () => void undo(task, putBack))
    // A read from before the Undo still says that the task is archived, and would take the text again.
    await onChanged()
    if (back) putBack()
  }
  return {
    markRead: () => void write(() => setRunRead(runAddress(runId, address), true, version)),
    archive: () => void write(
      () => archiveRun(runAddress(runId, address), true, { expectedResult: version }),
      (putBack, { archiveReceipt }) => toast(archivedToastMessage({ title }), archiveReceipt && {
        action: { label: 'Undo', onAction: () => void undo({ id: runId, title, receipt: archiveReceipt.id }, putBack) },
      }),
    ),
  }
}

/** Reads the list again after a write and reports the answer. It works after the page is left. */
export function useReadResultAgain() {
  const client = useQueryClient()
  return (result: Result) => readResultAgain(client, result)
}
