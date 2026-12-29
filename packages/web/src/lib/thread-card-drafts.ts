import { useEffect, useSyncExternalStore } from 'react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { isOpenCardPhase } from '@open-mercato/cezar-api-client/contract/cards'
import { apiRunSchema } from '@open-mercato/cezar-api-client/contract/runs'
import { ApiError, getRun } from '@/api/client'
import { hostRunDetailKey, queryKeys } from '@/api/query-keys'
import type { RunAddress } from '@/api/run-address'
import { useQueryScope } from '@/api/project-scope-context'
import type { EnginePick } from '@/components/engine-pills'
import { createRunDraftStore, pageDraftStore } from '@/routes/task-thread/run-draft-store'
import { observeDecisionRuns } from './decision-drafts'
import { getActiveHostId } from './host-context'
import type { CardFieldEdit } from './supervisor-cards'

interface Form {
  edits: Record<string, CardFieldEdit & { dirty: boolean }>
  picks: Record<string, EnginePick>
  custom: Record<string, CustomChoice>
}

/** Typing the name of an already selected option changes the input, but not the submitted value. */
export interface CustomChoice {
  text: string
  added: boolean
  dirty: boolean
  value: unknown
}

const empty: Form = { edits: {}, picks: {}, custom: {} }
function unsent(form: Form) {
  return Object.keys(form.picks).length > 0 || Object.values(form.edits).some(edit => edit.dirty)
    || Object.values(form.custom).some(choice => choice.dirty)
}
type Forms = Record<string, Form>

/** Start after the edit, never join an older detail query. Only an explicit missing
 * task means gone. Unreadable records also return 404, and prove nothing. */
export async function freshDecisionRun(address: RunAddress): Promise<ApiRun | null | undefined> {
  try {
    const parsed = apiRunSchema.safeParse(await getRun(address))
    return parsed.success && parsed.data.id === address.runId ? parsed.data : undefined
  } catch (error) {
    return error instanceof ApiError && error.status === 404 && error.message === 'not found' ? null : undefined
  }
}

/** All tabs of a stack need a consistent snapshot (even a closed tab's title can be edited).
 * One reload hold per task lasts until the last personal edit goes. */
const useStore = pageDraftStore(client => {
  const store = createRunDraftStore<Forms>({}, forms => Object.values(forms).some(unsent))
  const confirming = new Set<string>()
  function dropWhere(key: string, drop: (id: string, form: Form) => boolean) {
    const forms = store.read('thread', key)
    const entries = Object.entries(forms)
    const kept = entries.filter(([id, form]) => !drop(id, form))
    if (kept.length === entries.length) return
    if (!kept.length) store.drop('thread', key)
    else store.write('thread', key, () => Object.fromEntries(kept))
  }
  function dropSettled(key: string, cards: ApiRun['cards']) {
    if (!cards?.length) return
    const closed = new Set(cards.filter(card => !isOpenCardPhase(card.phase)).map(card => card.id))
    dropWhere(key, id => closed.has(id))
  }
  // Neither list nor detail responses are ordered against edits. A missing id is a
  // reason to check, not a result. Compare each immutable form, not the entire stack.
  async function confirmAbsence(key: string, address: RunAddress) {
    if (confirming.has(key)) return
    confirming.add(key)
    const active = getActiveHostId()
    const before = store.read('thread', key)
    const task = await freshDecisionRun(address)
    confirming.delete(key)
    if (task === undefined || active !== getActiveHostId()) return
    const open = new Set(task?.cards?.filter(card => isOpenCardPhase(card.phase)).map(card => card.id))
    dropWhere(key, (id, form) => form === before[id] && !open.has(id))
  }
  observeDecisionRuns(client, (lookup, manual) => {
    for (const key of store.keys('thread')) {
      const [active, project, id, host, worker] = JSON.parse(key) as [string | null, string, string, string | null, boolean]
      if (active !== getActiveHostId()) continue
      const run = lookup(project, id, host ?? undefined)
      // Workspace indexes list roots only. Project lists can also omit archived workers.
      if (run === undefined || (run === null && worker) || (manual && run?.archived)) continue
      const detail = host ? hostRunDetailKey(host, project, id) : queryKeys.runs.detail(id, project)
      dropSettled(key, client.getQueryData<ApiRun>(detail)?.cards)
      const open = new Set(run?.openCards?.map(card => card.id))
      dropWhere(key, (id, form) => !open.has(id) && !unsent(form))
      if (Object.keys(store.read('thread', key)).some(id => !open.has(id))) {
        void confirmAbsence(key, { projectId: project, runId: id, hostId: host ?? undefined })
      }
    }
  })
  return { ...store, dropSettled, dropWhere }
})

export function useThreadCardDrafts(run: ApiRun, enabled: boolean, projectId?: string, hostId?: string) {
  const store = useStore()
  const scope = useQueryScope()
  const key = JSON.stringify([getActiveHostId(), projectId ?? scope, run.id, hostId, run.delegation?.role === 'worker'])
  const read = () => enabled ? store.read('thread', key) : undefined
  const forms = useSyncExternalStore(store.subscribe, read, read)
  useEffect(() => {
    if (enabled) store.dropSettled(key, run.cards)
  }, [store, key, run.cards, enabled])
  function update(id: string, change: (form: Form) => Form) {
    if (enabled) store.write('thread', key, prev => ({ ...prev, [id]: change(prev[id] ?? empty) }))
  }
  function clear(id: string) {
    if (enabled) store.dropWhere(key, other => other === id)
  }
  return { forms, update, clear }
}
