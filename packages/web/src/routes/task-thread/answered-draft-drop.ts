import type { QueryClient } from '@tanstack/react-query'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'

type ListRow = Pick<RunSummary, 'id' | 'waitingOn' | 'openCards'> & { waits?: unknown }

const isRunList = (key: readonly unknown[]) =>
  key.length === 3 && typeof key[0] === 'string' && key[1] === 'runs' && key[2] === 'list'

/**
 * `questionWaits` read from a run-list row. A summary carries no `waits`, so it reads the
 * summary's projection: an open blocking `question` card, or `waitingOn` is `human` and `shown`
 * (an open human wait with its `askSeq`). That does not check that the wait carries a question;
 * such a row keeps the draft.
 */
export function rowQuestionWaits(row: ListRow): boolean {
  if (Array.isArray(row.waits)) return questionWaits(row as Parameters<typeof questionWaits>[0])
  if (row.openCards?.some((card) => card.kind === 'question' && card.blocking)) return true
  return row.waitingOn?.kind === 'human' && row.waitingOn.shown === true
}

/**
 * Call `drop` for a run whose question is answered or closed, read from the run lists in the
 * cache: the lists the global stream patches and reconciliation refetches. So it works while no
 * view of the run is mounted. A run drops only when a list that showed its question waiting no
 * longer does. A run absent from a list keeps its draft: it can be another project's list that
 * is not loaded, so absence does not say the question was answered. Returns the unsubscribe.
 */
export function dropDraftsWhenAnswered(client: QueryClient, drop: (runId: string) => void): () => void {
  const cache = client.getQueryCache()
  const seen = new Map<string, ReadonlyMap<string, boolean>>()
  const observe = (hash: string, data: unknown, live: boolean) => {
    if (!Array.isArray(data)) return
    const before = seen.get(hash)
    const now = new Map<string, boolean>()
    for (const row of data as ListRow[]) {
      if (typeof row?.id !== 'string') continue
      const waits = rowQuestionWaits(row)
      now.set(row.id, waits)
      if (live && !waits && before?.get(row.id) === true) drop(row.id)
    }
    seen.set(hash, now)
  }
  for (const query of cache.getAll()) {
    if (isRunList(query.queryKey)) observe(query.queryHash, query.state.data, false)
  }
  return cache.subscribe((event) => {
    if (!isRunList(event.query.queryKey)) return
    if (event.type === 'removed') seen.delete(event.query.queryHash)
    else if (event.type === 'updated' && event.action.type === 'success') observe(event.query.queryHash, event.query.state.data, true)
  })
}
