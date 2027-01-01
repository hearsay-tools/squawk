import type { QueryClient } from '@tanstack/react-query'
import { useCallback, useSyncExternalStore } from 'react'
import type { ApiRun, HostsRunsIndexResponse, RunSummary, RunsIndexResponse } from '@open-mercato/cezar-api-client'
import { observedResult } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { HOSTS_RUNS_INDEX_QUERY_KEY, hostsRunsIndexSync, runsIndexSync } from '@/api/runs-index-sync'
import { workspaceQueryKeys } from '@/api/query-keys'
import { useHostScope } from '@/api/project-scope-context'
import type { RunAddress } from '@/api/run-address'
import { freshDecisionRun } from './fresh-decision-run'
import { getActiveHostId } from './host-context'
import type { EnginePick } from '@/components/engine-pills'
import { needsYouGroups, type NeedsYouRow } from './needs-you-model'
import { ARCHIVED_WINDOW } from './task-groups'
import { isUnread } from './read-state'
import type { CardFieldEdit } from './supervisor-cards'
import { createRunDraftStore, pageDraftStore } from '@/routes/task-thread/run-draft-store'

interface DecisionDraft {
  edits: Record<string, CardFieldEdit>
  picks: Record<string, EnginePick>
  text: string
  edited: boolean
}

const empty: DecisionDraft = { edits: {}, picks: {}, text: '', edited: false }

/** When the wait or the finish of a row without a card began. It orders and words the row. */
function stateTime(run: RunSummary, kind: string) {
  const time = kind === 'reply' ? run.humanWaitSince ?? run.replySince : run.finishedAt
  return time ?? run.startedAt ?? run.createdAt
}

/** A card id names one decision. A reply belongs to one wait, a failure or a review to one result
 *  (`observedResult`): two of them can have the same time. */
export function stateVersion(run: RunSummary, kind: string) {
  return kind === 'reply' || (run.resultId ?? run.finishedAt) === undefined ? stateTime(run, kind) : observedResult(run)
}

/** Group time orders tasks. Only the row's own time can identify a wait beside another card. */
export function decisionSince(run: RunSummary, row: NeedsYouRow) {
  const fallback = run.startedAt ?? run.createdAt
  if (row.card) return row.card.createdAt
  if (row.kind === 'permission') return run.permissionSince ?? fallback
  if (row.kind === 'question') return run.humanWaitSince ?? fallback
  return stateTime(run, row.kind)
}

/** Names one decision of a task. Two failures at the same time are two decisions. */
export function decisionKey(run: RunSummary, row: NeedsYouRow) {
  if (row.card) return null
  return row.kind === 'failed' || row.kind === 'review' ? stateVersion(run, row.kind) : decisionSince(run, row)
}

function stillOpen(run: RunSummary, decision: string, version: string | null) {
  if (decision === 'result') return isUnread(run) && observedResult(run) === version
  const row = needsYouGroups([run])[0]?.rows.find(item => item.id === decision)
  return row && (row.card !== undefined || stateVersion(run, row.kind) === version)
}

type Lookup = (project: string, runId: string, hostId?: string) => RunSummary | null | undefined

function workspaceRead(index: RunsIndexResponse): Lookup {
  return (project, id, host) => {
    if (host !== undefined || index.unread?.includes(project) || index.truncated.includes(project)) return undefined
    return index.runs.find(run => run.projectId === project && run.id === id) ?? null
  }
}

function hostsRead(index: HostsRunsIndexResponse): Lookup {
  return (project, id, hostId) => {
    const host = index.hosts.find(item => item.id === hostId)
    if (!host?.loaded || host.stale || host.state !== 'connected' || host.truncated.includes(project)) return undefined
    // The host does not say which project it could not read, so no row at all proves nothing.
    const runs = index.runs.filter(run => run.hostId === hostId && run.projectId === project)
    return runs.length === 0 ? undefined : runs.find(run => run.id === id) ?? null
  }
}

function queryRead(key: readonly unknown[], data: unknown): Lookup | undefined {
  const [scope, resource, action, id] = key
  if (resource === 'runs' && action === 'list' && Array.isArray(data)) {
    const truncated = data.filter(run => run.archived).length >= ARCHIVED_WINDOW
    return (project, runId, host) => !host && scope === project && !truncated ? data.find(run => run.id === runId) ?? null : undefined
  }
  if (resource === 'runs' && action === 'detail') {
    return (project, runId, host) => !host && scope === project && id === runId ? toRunSummary(data as ApiRun) : undefined
  }
  if (scope === 'host' && id === 'runs' && key[4] === 'detail') {
    return (project, runId, host) => host === resource && project === action && runId === key[5] ? toRunSummary(data as ApiRun) : undefined
  }
  if (workspaceQueryKeys.runsIndex.every((part, i) => part === key[i])) return workspaceRead(data as RunsIndexResponse)
  if (HOSTS_RUNS_INDEX_QUERY_KEY.every((part, i) => part === key[i])) return hostsRead(data as HostsRunsIndexResponse)
  return undefined
}

type Prune = (lookup: Lookup, manual?: boolean) => void
const observers = new WeakMap<QueryClient, Set<Prune>>()

/** Only successful reads can retire a draft. Undefined means the read cannot speak for this run. */
export function observeDecisionRuns(client: QueryClient, listener: Prune) {
  // Each index sync has one snapshot callback. Register it once for both stores.
  const existing = observers.get(client)
  if (existing) {
    existing.add(listener)
    return
  }
  const listeners = new Set([listener])
  observers.set(client, listeners)
  const prune: Prune = (lookup, manual) => listeners.forEach(fn => fn(lookup, manual))
  runsIndexSync(client).onSnapshot(index => prune(workspaceRead(index)))
  hostsRunsIndexSync(client).onSnapshot(index => prune(hostsRead(index)))
  client.getQueryCache().subscribe(event => {
    if (event.type !== 'updated' || event.action.type !== 'success') return
    const { queryKey, state: { data } } = event.query
    if (!data) return
    const lookup = queryRead(queryKey, data)
    if (lookup) prune(lookup, event.action.manual)
  })
}

/** Follow successful project and workspace reads even when Tower is no longer mounted. */
const useStore = pageDraftStore(client => {
  const store = createRunDraftStore(empty, draft => draft.edited || draft.text.trim() !== '')
  // Closure belongs to one immutable draft, not to future edits under the same key.
  const held = new Map<string, { holders: number; closed?: DecisionDraft }>()
  const confirming = new Map<string, { draft: DecisionDraft; again: boolean; reopened: boolean }>()
  function cancelClosure(key: string) {
    confirming.delete(key)
    const inUse = held.get(key)
    if (inUse) delete inUse.closed
  }
  function clear(key: string) {
    // Undo may restore the same object. No earlier check can retire that restored note.
    cancelClosure(key)
    store.drop('tower', key)
  }
  async function confirmClosed(key: string, address: RunAddress, decision: string, version: string | null): Promise<void> {
    const draft = store.read('tower', key)
    if (held.get(key)?.closed === draft) return
    const pending = confirming.get(key)
    if (pending?.draft === draft) {
      // A real closure can arrive while a stale absence is being checked.
      pending.again = true
      return
    }
    const check = { draft, again: false, reopened: false }
    confirming.set(key, check)
    const active = getActiveHostId()
    const task = await freshDecisionRun(address)
    if (confirming.get(key) !== check) return
    confirming.delete(key)
    if (active !== getActiveHostId() || store.read('tower', key) !== draft) return
    if (task === undefined || (task && stillOpen(toRunSummary(task), decision, version))) {
      if (check.again) await confirmClosed(key, address, decision, version)
      return
    }
    if (check.reopened) return confirmClosed(key, address, decision, version)
    const inUse = held.get(key)
    if (inUse) inUse.closed = draft
    else store.drop('tower', key)
  }
  const prune = (lookup: Lookup, manual = false) => {
    for (const key of store.keys('tower')) {
      const [project, runId, decision, version, hostId] = JSON.parse(key) as [string, string, string, string | null, string | undefined]
      // A receipt or archive in a manual patch can still roll back. Only an accepted
      // snapshot or a successful request can retire the result's text.
      if (manual && decision === 'result') continue
      const run = lookup(project, runId, hostId)
      if (manual && run?.archived) continue
      if (run === undefined) continue
      if (run && stillOpen(run, decision, version)) {
        // Either snapshot could be stale. Settle the conflict with one later read.
        const pending = confirming.get(key)
        if (pending) pending.reopened = true
        const inUse = held.get(key)
        if (!inUse?.closed || inUse.closed !== store.read('tower', key)) continue
        delete inUse.closed
      }
      void confirmClosed(key, { projectId: project, runId, hostId }, decision, version)
    }
  }
  observeDecisionRuns(client, prune)
  /** Until the last release, a read that closes the decision does not take the text from the user. */
  const hold = (key: string) => {
    const inUse = held.get(key) ?? { holders: 0 }
    inUse.holders += 1
    held.set(key, inUse)
    return () => {
      inUse.holders -= 1
      if (inUse.holders > 0) return
      held.delete(key)
      if (inUse.closed === store.read('tower', key)) store.drop('tower', key)
    }
  }
  return { ...store, hold, clear }
})

export function useDecisionDraft(projectId: string, runId: string, decision: string, version: string | null = null, host?: string) {
  const store = useStore()
  const scopeHost = useHostScope()
  const hostId = host ?? scopeHost
  // Tower keeps its historical keys. The owning host comes in only when it is another one, so the
  // same project and run id on two connected hosts never share a retry note.
  const key = JSON.stringify(hostId === undefined ? [projectId, runId, decision, version] : [projectId, runId, decision, version, hostId])
  const read = () => store.read('tower', key)
  const draft = useSyncExternalStore(store.subscribe, read, read)
  const update = useCallback((change: (previous: DecisionDraft) => DecisionDraft) => {
    store.write('tower', key, change)
  }, [key, store])
  const clear = useCallback(() => store.clear(key), [key, store])
  const hold = useCallback(() => store.hold(key), [key, store])
  /** Clears the draft, and gives the way to put it back. A newer text stays. */
  const take = useCallback(() => {
    const taken = store.read('tower', key)
    store.clear(key)
    return () => store.write('tower', key, previous => previous.text.trim() === '' ? taken : previous)
  }, [key, store])
  /** Clears this one draft. Each edit makes a new draft, which stays, also with the same words. */
  const release = useCallback((own: DecisionDraft) => {
    if (store.read('tower', key) === own) store.clear(key)
  }, [key, store])
  return { draft, update, clear, hold, take, release }
}
