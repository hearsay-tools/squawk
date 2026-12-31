import { useMemo, useRef, useState } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { isSweepable, observedResult } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { ARCHIVE_READ_MAX_IDS } from '@open-mercato/cezar-api-client/contract/run-requests'
import { archiveFinished, formatApiError } from '@/api/client'
import { projectAddress, type ProjectAddress } from '@/api/run-address'
import { hostsRunsIndexSync, RUNS_INDEX_QUERY_KEY } from '@/api/runs-index-sync'
import { archivedToastMessage, undoArchive, type ArchivedTask } from '@/components/sidebar-archive'
import { toast } from '@/components/ui/toaster'
import { skippedLines } from '@/lib/stale-result'
import type { TaskRowModel } from '@/lib/task-model'
import { hostIsOffline, resultPlace } from './hangar-model'

interface Group {
  address: ProjectAddress
  label: string
  rows: TaskRowModel[]
}

/** Capture each owner before the first request. The user can change projects before Undo. */
function byOwner(rows: readonly TaskRowModel[]) {
  const groups = new Map<string, Group>()
  for (const row of rows) {
    const address = projectAddress(row)
    const key = JSON.stringify([address.hostId, address.projectId])
    let group = groups.get(key)
    if (!group) {
      const label = `${row.hostLabel ?? address.hostId ?? 'This server'} / ${row.projectName ?? address.projectId}`
      group = { address, label, rows: [] }
      groups.set(key, group)
    }
    group.rows.push(row)
  }
  return [...groups.values()]
}

/** A refusal stops only this project. Even its earlier batches keep their Undo. */
async function archiveGroup({ address, label, rows }: Group) {
  const archived: string[] = []
  const undo: ArchivedTask[] = []
  const skipped: { title: string; reason: string }[] = []
  const titles = new Map(rows.map(row => [row.runId, row.title]))
  const titleOf = (id: string) => titles.get(id) ?? id
  let failure: string | undefined
  try {
    for (let i = 0; i < rows.length; i += ARCHIVE_READ_MAX_IDS) {
      const results = rows.slice(i, i + ARCHIVE_READ_MAX_IDS).map(({ run }) => ({ id: run.id, expectedResult: observedResult(run) }))
      const answer = await archiveFinished(address, { results })
      // `archived` in the response counts workers too. Only the roots have rows on Hangar.
      archived.push(...answer.ids)
      undo.push(...Object.entries(answer.receipts).map(([id, receipt]) => ({ id, title: titleOf(id), receipt })))
      skipped.push(...answer.skipped.map(({ id, reason }) => ({ title: titleOf(id), reason })))
    }
  } catch (error) {
    failure = `${label}: ${formatApiError(error)}`
  }
  return { address, archived, undo, skipped, failure }
}

/** No guessed cache edits. The authoritative lists reconcile the draft store too: a frame that
 *  still shows an unsent note keeps its hold through Archive and Undo. */
async function refresh(client: QueryClient, groups: readonly Pick<Group, 'address'>[]) {
  const hosts = new Set<string>()
  const keys: (readonly string[])[] = []
  for (const { address: { hostId, projectId } } of groups) {
    if (hostId === undefined) keys.push([projectId, 'runs'])
    else hosts.add(hostId)
  }
  if (keys.length) keys.push(RUNS_INDEX_QUERY_KEY)
  await Promise.all([
    ...keys.map(queryKey => client.invalidateQueries({ queryKey })),
    ...(hosts.size ? [hostsRunsIndexSync(client).reconcileHosts([...hosts])] : []),
  ])
}

type Undoable = Pick<Group, 'address'> & { undo: ArchivedTask[] }

/** Undo on the owner of each archive, then read its lists again. Shared by the bulk action and one row. */
export async function undoGroups(client: QueryClient, groups: Undoable[]) {
  await Promise.all(groups.map(group => undoArchive(group.address, group.undo,
    undo => void undoGroups(client, [{ ...group, undo }]))))
  await refresh(client, groups)
}

async function archiveRead(client: QueryClient, rows: readonly TaskRowModel[]) {
  const answers = await Promise.all(byOwner(rows).map(archiveGroup))
  const taken = answers.filter(answer => answer.undo.length > 0)
  const failures = answers.flatMap(answer => answer.failure ? [answer.failure] : [])
  const skipped = answers.flatMap(answer => answer.skipped)
  const count = answers.reduce((sum, answer) => sum + answer.archived.length, 0)
  const success = count ? archivedToastMessage({ count }) : ''
  const failure = failures.length ? `Archive read results failed on ${failures.join('; ')}` : ''
  const summary = [success, failure].filter(Boolean).join('. ') || 'No results archived'
  toast([summary, ...(skipped.length ? ['Not archived:', ...skippedLines(skipped)] : [])].join('\n'), {
    tone: failures.length ? 'danger' : 'default',
    ...(taken.length ? { action: { label: 'Undo', onAction: () => void undoGroups(client, taken) } } : {}),
  })
  // The host may have taken the tasks even if its answer never arrived.
  await refresh(client, answers)
}

/** Both pages pass their filtered rows, never their unfiltered counts or the whole project. */
export function useArchiveRead(rows: readonly TaskRowModel[], filtering = false) {
  const client = useQueryClient()
  const busy = useRef(false)
  const [pending, setPending] = useState(false)
  // Do not offer the previous search result while the workspace query is catching up.
  const targets = useMemo(() => filtering ? [] : rows.filter(row =>
    resultPlace(row.run) === 'read' && isSweepable(row.run) && !hostIsOffline(row)), [rows, filtering])
  const onArchiveRead = () => {
    if (busy.current || !targets.length) return
    busy.current = true
    setPending(true)
    void archiveRead(client, targets).finally(() => {
      busy.current = false
      setPending(false)
    })
  }
  return { targets, archivePending: pending, onArchiveRead }
}
