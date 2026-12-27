import { useCallback, useSyncExternalStore } from 'react'
import type { ApiRun, RunSummary, RunsIndexResponse } from '@open-mercato/cezar-api-client'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { runsIndexSync } from '@/api/runs-index-sync'
import { workspaceQueryKeys } from '@/api/query-keys'
import type { EnginePick } from '@/components/engine-pills'
import { needsYouGroups, type NeedsYouRow } from './needs-you-model'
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

/** A card id names one decision. A reply or failure belongs to one wait, not to the whole task. */
export function stateVersion(run: RunSummary, kind: string) {
  const time = kind === 'reply' ? run.humanWaitSince ?? run.replySince : run.finishedAt
  return time ?? run.startedAt ?? run.createdAt
}

/** Group time orders tasks. Only the row's own time can identify a wait beside another card. */
export function decisionSince(run: RunSummary, row: NeedsYouRow) {
  const fallback = run.startedAt ?? run.createdAt
  if (row.card) return row.card.createdAt
  if (row.kind === 'permission') return run.permissionSince ?? fallback
  if (row.kind === 'question') return run.humanWaitSince ?? fallback
  return stateVersion(run, row.kind)
}

function stillOpen(run: RunSummary, decision: string, version: string | null) {
  const row = needsYouGroups([run])[0]?.rows.find(item => item.id === decision)
  if (row) return row.card !== undefined || stateVersion(run, row.kind) === version
  // Cardless failures live in Hangar, not Tower. Keep their retry note while this exact
  // finished result is unread and unarchived; a later finishedAt creates a new identity.
  return decision === 'failed' && run.status === 'failed' && !run.archived && isUnread(run) && stateVersion(run, decision) === version
}

/** Follow successful project and workspace reads even when Tower is no longer mounted. */
const useStore = pageDraftStore(client => {
  const store = createRunDraftStore(empty, draft => draft.edited || draft.text.trim() !== '')
  const prune = (lookup: (project: string, runId: string, hostId?: string) => RunSummary | null | undefined) => {
    for (const key of store.keys('tower')) {
      const [project, runId, decision, version, hostId] = JSON.parse(key) as [string, string, string, string | null, string | undefined]
      const run = lookup(project, runId, hostId)
      if (run === null || (run && !stillOpen(run, decision, version))) store.drop('tower', key)
    }
  }
  // TanStack may structurally share a manual write with cached data. A confirmed archive
  // must be read before that write, from the accepted snapshot, not inferred from identity.
  runsIndexSync(client).onSnapshot(index => prune((project, runId, hostId) => {
    if (index.unread?.includes(project)) return undefined
    return index.runs.find(run => run.projectId === project && run.id === runId && (run as { hostId?: string }).hostId === hostId && run.archived)
  }))
  client.getQueryCache().subscribe(event => {
    if (event.type !== 'updated' || event.action.type !== 'success') return
    const { queryKey, state: { data } } = event.query
    const [scope, resource, action, id] = queryKey
    if (resource === 'runs' && action === 'list' && Array.isArray(data)) {
      prune((project, runId) => scope === project ? data.find(run => run.id === runId) ?? null : undefined)
    } else if (resource === 'runs' && action === 'detail' && data) {
      prune((project, runId) => scope === project && id === runId ? toRunSummary(data as ApiRun) : undefined)
    } else if (scope === workspaceQueryKeys.runsIndex[0] && resource === workspaceQueryKeys.runsIndex[1]) {
      const index = data as RunsIndexResponse
      const manual = event.action.manual
      prune((project, runId, hostId) => {
        if (index.unread?.includes(project)) return undefined
        const run = index.runs.find(item => item.projectId === project && item.id === runId && (item as { hostId?: string }).hostId === hostId)
        if (!run) return index.truncated.includes(project) ? undefined : null
        // patchIndex can archive optimistically. Only a server read confirms that flag;
        // live index changes for unarchived rows still retire answered decisions.
        if (manual && run.archived) return undefined
        return run
      })
    }
  })
  return store
})

export function useDecisionDraft(projectId: string, runId: string, decision: string, version: string | null = null, hostId?: string) {
  const store = useStore()
  // Tower keeps its historical keys. Hangar adds the owning host only when it is needed, so the
  // same project and run id on two connected hosts never share a retry note.
  const key = JSON.stringify(hostId === undefined ? [projectId, runId, decision, version] : [projectId, runId, decision, version, hostId])
  const read = () => store.read('tower', key)
  const draft = useSyncExternalStore(store.subscribe, read, read)
  const update = useCallback((change: (previous: DecisionDraft) => DecisionDraft) => {
    store.write('tower', key, change)
  }, [key, store])
  const clear = useCallback(() => store.drop('tower', key), [key, store])
  return { draft, update, clear }
}
