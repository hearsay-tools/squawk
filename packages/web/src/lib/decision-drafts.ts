import { useCallback, useSyncExternalStore } from 'react'
import type { ApiRun, RunSummary, RunsIndexResponse } from '@open-mercato/cezar-api-client'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { workspaceQueryKeys } from '@/api/query-keys'
import type { EnginePick } from '@/components/engine-pills'
import { needsYouGroups } from './needs-you-model'
import type { CardFieldEdit } from './supervisor-cards'
import { createRunDraftStore, pageDraftStore } from '@/routes/task-thread/run-draft-store'

interface DecisionDraft {
  edits: Record<string, CardFieldEdit>
  picks: Record<string, EnginePick>
  text: string
  edited: boolean
}

const empty: DecisionDraft = { edits: {}, picks: {}, text: '', edited: false }

/** A card has its own version. A reply or failure belongs to one wait, not to the whole task. */
export function stateVersion(run: RunSummary, kind: string) {
  const time = kind === 'reply' ? run.humanWaitSince ?? run.replySince : run.finishedAt
  return time ?? JSON.stringify([run.startedAt ?? run.createdAt, run.statePreview?.text, run.error])
}

function stillOpen(run: RunSummary, decision: string, version: string) {
  const row = needsYouGroups([run])[0]?.rows.find(item => item.id === decision)
  if (!row) return false
  // Older indexes have no content version. The next detail read can check it.
  return row.card ? !row.card.updatedAt || row.card.updatedAt === version : stateVersion(run, row.kind) === version
}

/** Follow successful project and workspace reads even when Tower is no longer mounted. */
const useStore = pageDraftStore(client => {
  const store = createRunDraftStore(empty, draft => draft.edited || draft.text.trim() !== '')
  const prune = (lookup: (project: string, runId: string) => RunSummary | null | undefined) => {
    for (const key of store.keys('tower')) {
      const [project, runId, decision, version] = JSON.parse(key) as [string, string, string, string]
      const run = lookup(project, runId)
      if (run === null || (run && !stillOpen(run, decision, version))) store.drop('tower', key)
    }
  }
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
      prune((project, runId) => index.unread?.includes(project) ? undefined
        : index.runs.find(run => run.projectId === project && run.id === runId) ?? (index.truncated.includes(project) ? undefined : null))
    }
  })
  return store
})

export function useDecisionDraft(projectId: string, runId: string, decision: string, version: string) {
  const store = useStore()
  const key = JSON.stringify([projectId, runId, decision, version])
  const read = () => store.read('tower', key)
  const draft = useSyncExternalStore(store.subscribe, read, read)
  const update = useCallback((change: (previous: DecisionDraft) => DecisionDraft) => {
    store.write('tower', key, change)
  }, [key, store])
  const clear = useCallback(() => store.drop('tower', key), [key, store])
  return { draft, update, clear }
}
