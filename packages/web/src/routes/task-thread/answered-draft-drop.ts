import type { QueryClient } from '@tanstack/react-query'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { isOpenCardPhase, type SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'

type ListRow = Pick<RunSummary, 'id' | 'waitingOn' | 'openCards'> & {
  waits?: unknown
  cards?: readonly SupervisorCard[] | undefined
}

const isRunList = (key: readonly unknown[]) =>
  key.length === 3 && typeof key[0] === 'string' && key[1] === 'runs' && key[2] === 'list'

function openQuestionCardIds(row: ListRow): string[] {
  if (Array.isArray(row.cards)) {
    return row.cards
      .filter((card) => isOpenCardPhase(card.phase) && card.kind === 'question')
      .map((card) => card.id)
  }
  return (row.openCards ?? [])
    .filter((card) => card.kind === 'question')
    .map((card) => card.id)
}

function hasStandaloneHumanWait(row: ListRow): boolean {
  if (Array.isArray(row.waits)) return questionWaits(row as Parameters<typeof questionWaits>[0])
  return row.waitingOn?.kind === 'human' && row.waitingOn.shown === true
}

/**
 * Whether a run-list row has any open question whose draft must stay alive: any open `question`
 * card (blocking or nonblocking), or an open human question wait (`waitingOn.kind === 'human'`).
 * With `askId`, only that question's card counts.
 */
export function rowQuestionWaits(row: ListRow, askId?: string): boolean {
  const cards = openQuestionCardIds(row)
  if (askId === undefined ? cards.length > 0 : cards.includes(askId)) return true
  return hasStandaloneHumanWait(row)
}

/**
 * Call `drop` for a run whose questions all closed, and `dropClosed` for specific `question` cards
 * that closed while other open questions remain, read from the run lists in the cache. Works while
 * no view of the run is mounted (including Activity drawer drafts). A run absent from a list keeps
 * its draft. Returns the unsubscribe.
 */
export function dropDraftsWhenAnswered(
  client: QueryClient,
  drop: (runId: string) => void,
  dropClosed?: (runId: string, closedIds: readonly string[]) => void,
): () => void {
  const cache = client.getQueryCache()
  const seen = new Map<string, ReadonlyMap<string, { waits: boolean; cardIds: readonly string[] }>>()
  const observe = (hash: string, data: unknown, live: boolean) => {
    if (!Array.isArray(data)) return
    const before = seen.get(hash)
    const now = new Map<string, { waits: boolean; cardIds: readonly string[] }>()
    for (const row of data as ListRow[]) {
      if (typeof row?.id !== 'string') continue
      const cardIds = openQuestionCardIds(row)
      const waits = cardIds.length > 0 || hasStandaloneHumanWait(row)
      now.set(row.id, { waits, cardIds })
      const prev = before?.get(row.id)
      if (!live || !prev) continue
      if (!waits && prev.waits) {
        drop(row.id)
      } else if (dropClosed && prev.cardIds.length > 0) {
        const closedIds = prev.cardIds.filter((id) => !cardIds.includes(id))
        if (closedIds.length > 0) dropClosed(row.id, closedIds)
      }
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
