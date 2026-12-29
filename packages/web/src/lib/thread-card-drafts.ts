import { useEffect, useSyncExternalStore } from 'react'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { isOpenCardPhase } from '@open-mercato/cezar-api-client/contract/cards'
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

/** All tabs of a stack need a consistent snapshot (even a closed tab's title can be edited).
 * One reload hold per task lasts until the last personal edit goes. */
const useStore = pageDraftStore(client => {
  const store = createRunDraftStore<Forms>({}, forms => Object.values(forms).some(unsent))
  function dropExcept(key: string, open: ReadonlySet<string>) {
    const forms = store.read('thread', key)
    const ids = Object.keys(forms)
    if (ids.every(id => open.has(id))) return
    const kept = ids.filter(id => open.has(id))
    if (!kept.length) store.drop('thread', key)
    else store.write('thread', key, () => Object.fromEntries(kept.map(id => [id, forms[id]!])))
  }
  observeDecisionRuns(client, (lookup, manual) => {
    for (const key of store.keys('thread')) {
      const [active, project, id, host, worker] = JSON.parse(key) as [string | null, string, string, string | null, boolean]
      if (active !== getActiveHostId()) continue
      const run = lookup(project, id, host ?? undefined)
      // Workspace indexes list roots only. Project lists can also omit archived workers.
      if (run === undefined || (run === null && worker) || (manual && run?.archived)) continue
      dropExcept(key, new Set(run?.openCards?.map(card => card.id)))
    }
  })
  return { ...store, dropExcept }
})

export function useThreadCardDrafts(run: ApiRun, enabled: boolean, projectId?: string, hostId?: string) {
  const store = useStore()
  const scope = useQueryScope()
  const key = JSON.stringify([getActiveHostId(), projectId ?? scope, run.id, hostId, run.delegation?.role === 'worker'])
  const read = () => enabled ? store.read('thread', key) : undefined
  const forms = useSyncExternalStore(store.subscribe, read, read)
  useEffect(() => {
    if (enabled) store.dropExcept(key, new Set(run.cards?.filter(card => isOpenCardPhase(card.phase)).map(card => card.id)))
  }, [store, key, run.cards, enabled])
  function update(id: string, change: (form: Form) => Form) {
    if (enabled) store.write('thread', key, prev => ({ ...prev, [id]: change(prev[id] ?? empty) }))
  }
  function clear(id: string) {
    const current = read()
    if (current?.[id]) store.dropExcept(key, new Set(Object.keys(current).filter(other => other !== id)))
  }
  return { forms, update, clear }
}
