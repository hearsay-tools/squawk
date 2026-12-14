import type { QueryClient } from '@tanstack/react-query'
import type {
  HostRunIndexEntry,
  HostsRunsIndexResponse,
  RunRecord,
  RunSummary,
  RunIndexEntry,
  RunsIndexResponse,
} from '@open-mercato/cezar-api-client'
import type { SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type { ProjectAddress, RunAddress } from './run-address'
import { liveBootProject } from './live-coordinator'
import { hostRunDetailKey } from './query-keys'
import { HOSTS_RUNS_INDEX_QUERY_KEY } from './runs-index-sync'

const indexKey = ['workspace', 'runs-index'] as const
const listKey = (address: ProjectAddress) => [address.cacheScope, 'runs', 'list'] as const
const detailKey = (address: RunAddress) =>
  address.hostId === undefined
    ? ([address.cacheScope, 'runs', 'detail', address.runId] as const)
    : hostRunDetailKey(address.hostId, address.projectId, address.runId)
export type AddressSource = RunAddress | (() => RunAddress)
const resolve = (source: AddressSource) => typeof source === 'function' ? source() : source

/** A copy with the receipt absent, matching the server and isUnread. */
function withoutReceipt<T extends { seenAt?: string | undefined }>(run: T): T {
  const { seenAt: _dropped, ...rest } = run
  return rest as T
}

function restoreReceipt<T extends { seenAt?: string | undefined }>(current: T, previous: { seenAt?: string | undefined }): T {
  const rest = withoutReceipt(current)
  return previous.seenAt === undefined ? rest : { ...rest, seenAt: previous.seenAt }
}

function patchReceipt<T extends { seenAt?: string | undefined }>(run: T, read: boolean, seenAt?: string): T {
  return read ? { ...run, seenAt } : withoutReceipt(run)
}

/** Own each cache transaction, including its rollback and reconciliation order. */
function undoChangedFields<T extends RunIndexEntry>(
  current: T,
  previous: T,
  changedKeys: readonly (keyof RunIndexEntry)[],
): T {
  const next: Record<string, unknown> = { ...current }
  const prevRecord = previous as Record<string, unknown>
  for (const key of changedKeys) {
    if (Object.prototype.hasOwnProperty.call(prevRecord, key) && prevRecord[key] !== undefined) {
      next[key] = prevRecord[key]
    } else {
      delete next[key]
    }
  }
  return next as T
}

function diffRowKeys(previous: RunIndexEntry, patched: RunIndexEntry): (keyof RunIndexEntry)[] {
  const keys = new Set([...Object.keys(previous), ...Object.keys(patched)]) as Set<keyof RunIndexEntry>
  const changed: (keyof RunIndexEntry)[] = []
  for (const key of keys) {
    if (!Object.is(previous[key], patched[key])) changed.push(key)
  }
  return changed
}

/**
 * The scopes one local run is cached under: its own project, the scope that holds it, the current
 * scope read at call time, and both keys of the boot project when either names it.
 */
function runScopes(target: ProjectAddress) {
  const boot = liveBootProject()
  const named = [target.projectId, target.cacheScope]
  const aliases = boot !== undefined && named.some(scope => scope === boot || scope === 'default') ? [boot, 'default'] : []
  return [...new Set([...named, ...aliases, queryScope()])]
}

export function createRunCacheWriter(client: QueryClient) {
  /**
   * Mark the WORKSPACE run index stale after a change to one run's read state.
   *
   * The index (`GET /workspace/runs-index`) is a third cache, independent of the project-scoped
   * run list and detail these mutations patch, and it has a 30s staleTime. Without this, opening an
   * unread task from the global Tasks page and coming straight back showed it STILL unread until
   * the next poll or a refresh — which reads as "the click did not work".
   *
   * Invalidate rather than patch, deliberately. Patching would need the run's project id (the index
   * keys on `projectId + id`, because a run id is only unique inside one project), and this
   * mutation knows a run only by id — deriving the project from the router would couple a data hook
   * to a `<Router>` that its own unit tests, and any non-routed caller, do not provide. Nothing is
   * observing the index while you are in a thread, so this costs no request: it simply means the
   * global page's next mount reads the truth instead of a stale snapshot.
   */
  const invalidateIndex = () => { void client.invalidateQueries({ queryKey: indexKey }) }

  /**
   * continue/send refresh the run's OWN project and the CURRENT scope (hearsay-tools/cezarion#2327).
   * An explicit-project request comes from All tasks, whose Resolve conflicts button reads the
   * run under its own project: refreshing only the current scope left that record claiming a
   * session the server had closed. The current scope stays, read at callback time, as before.
   * Callers capture the target when the request starts. The boot project and its `'default'`
   * alias are one project under two keys, so naming either refreshes both.
   */
  function invalidateAfter(action: 'runs' | 'continue' | 'send' | 'index' | 'indexed', address: ProjectAddress | (() => ProjectAddress)) {
    if (action === 'index') return invalidateIndex()
    const target = typeof address === 'function' ? address() : address
    if (target.hostId !== undefined) {
      // Remote host mutations never invalidate local caches or force an extra full
      // `/api/v1/hosts/runs-index` read: the optimistic patch + SSE `host-run-summary` delta
      // settle the host index row, and only that host's cached detail queries refresh.
      if (action === 'indexed') return
      return client.invalidateQueries({ queryKey: ['host', target.hostId, target.projectId, 'runs'] })
    }
    if (action === 'indexed') {
      invalidateIndex()
      void client.invalidateQueries({ queryKey: [queryScope(), 'runs'] })
      void client.invalidateQueries({ queryKey: [target.projectId, 'runs', 'list'] })
      return
    }
    if (action === 'runs') return client.invalidateQueries({ queryKey: [target.cacheScope, 'runs'] })
    return Promise.all(runScopes(target).map(scope => client.invalidateQueries({ queryKey: [scope, 'runs'] })))
      .then(() => undefined)
  }

  /**
   * Write a card the server answered for (submitted, dismissed) into every cached detail of its
   * run, in the same scopes `send` refreshes. Until the refetch lands, the card dock and every
   * other surface read the closed card, so an answered card never counts as open or blocking
   * (hearsay-tools/squawk#5328). Call it before the invalidation: the refetch then cancels any
   * detail read that started before the answer.
   */
  function writeCard(address: RunAddress, card: SupervisorCard) {
    const keys = address.hostId === undefined
      ? runScopes(address).map(scope => [scope, 'runs', 'detail', address.runId])
      : [detailKey(address)]
    for (const key of keys) {
      const run = client.getQueryData<RunRecord>(key)
      if (!run?.cards?.some(entry => entry.id === card.id)) continue
      client.setQueryData<RunRecord>(key, { ...run, cards: run.cards.map(entry => entry.id === card.id ? card : entry) })
    }
  }

  const stampFor = (read: boolean, id: string, updated: RunRecord) =>
    <T extends { id: string; seenAt?: string | undefined }>(run: T): T =>
      run.id === (read ? id : updated.id) ? patchReceipt(run, read, updated.seenAt) : run

  async function patchRemoteRead(address: RunAddress, read: boolean) {
    const id = address.runId
    const now = new Date().toISOString()
    const matchesRow = (run: HostRunIndexEntry) =>
      run.hostId === address.hostId && run.projectId === address.projectId && run.id === id
    const patchHostRow = (update: (run: HostRunIndexEntry) => HostRunIndexEntry) => {
      client.setQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY, current => current === undefined ? current : {
        ...current,
        runs: current.runs.map(run => matchesRow(run) ? update(run) : run),
      })
    }
    const prevDetail = client.getQueryData<RunRecord>(detailKey(address))
    const prevRow = client.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)?.runs.find(matchesRow)
    client.setQueryData<RunRecord>(detailKey(address), run => run ? patchReceipt(run, read, now) : run)
    patchHostRow(run => patchReceipt(run, read, now))
    return {
      id,
      prevList: undefined as RunSummary[] | undefined,
      prevDetail,
      rollback() {
        if (prevDetail) client.setQueryData<RunRecord>(detailKey(address), run => run ? restoreReceipt(run, prevDetail) : run)
        if (prevRow) patchHostRow(run => restoreReceipt(run, prevRow))
      },
      settle(updated: RunRecord) {
        const stamp = stampFor(read, id, updated)
        client.setQueryData<RunRecord>(detailKey(address), current => current ? stamp(current) : updated)
        patchHostRow(stamp)
      },
    }
  }

  async function patchRead(source: AddressSource, read: boolean) {
    const initial = resolve(source)
    if (initial.hostId !== undefined) return patchRemoteRead(initial, read)
    // These keys were captured synchronously by mutate/mutateAsync, before React Query
    // awaits its own callbacks or cancellation. Navigation cannot retarget any phase.
    // Unseen instead intentionally re-reads scope at every old callback boundary.
    await client.cancelQueries({ queryKey: listKey(resolve(source)) })
    await client.cancelQueries({ queryKey: detailKey(resolve(source)) })
    const prevList = client.getQueryData<RunSummary[]>(listKey(resolve(source)))
    const prevDetail = client.getQueryData<RunRecord>(detailKey(resolve(source)))
    const id = resolve(source).runId
    const now = new Date().toISOString()
    client.setQueryData<RunSummary[]>(listKey(resolve(source)), list =>
      list?.map(run => run.id === id ? patchReceipt(run, read, now) : run))
    client.setQueryData<RunRecord>(detailKey(resolve(source)), run => run ? patchReceipt(run, read, now) : run)
    return {
      id, prevList, prevDetail,
      rollback() {
        if (!read) {
          if (prevList) client.setQueryData(listKey(resolve(source)), prevList)
          if (prevDetail) client.setQueryData(detailKey(resolve(source)), prevDetail)
          return
        }
        // Roll back only the receipt. The stream may have advanced unrelated fields or
        // inserted another run while the request was in flight; those changes belong to it.
        const previous = prevList?.find(run => run.id === id)
        if (previous) client.setQueryData<RunSummary[]>(listKey(resolve(source)), list =>
          list?.map(run => run.id === id ? restoreReceipt(run, previous) : run))
        if (prevDetail) client.setQueryData<RunRecord>(detailKey(resolve(source)), run => run ? restoreReceipt(run, prevDetail) : run)
      },
      settle(updated: RunRecord) {
        // A receipt response is an older snapshot: accept its receipt only, preserving
        // newer stream fields such as autoResumeAt and token totals (#auto-resume).
        const stamp = stampFor(read, id, updated)
        client.setQueryData<RunSummary[]>(listKey(resolve(source)), list => list?.map(stamp))
        const target = { ...resolve(source), runId: read ? id : updated.id }
        client.setQueryData<RunRecord>(detailKey(target), current => current ? stamp(current) : updated)
        invalidateIndex()
      },
    }
  }

  async function patchIndex(address: RunAddress, patch: () => (run: RunIndexEntry) => RunIndexEntry) {
    if (address.hostId !== undefined) {
      // Never cancel an in-flight full or gap host index read from a row action, and undo only the
      // fields this action changed so a failed host mutation never drops concurrent events on that
      // row or on any other row/host.
      const previous = client.getQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY)
      const previousRow = previous?.runs.find(
        run => run.hostId === address.hostId && run.projectId === address.projectId && run.id === address.runId,
      )
      const apply = patch()
      const patchedRow = previousRow ? apply(previousRow) : undefined
      const changedKeys = previousRow && patchedRow ? diffRowKeys(previousRow, patchedRow) : []
      client.setQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY, current => current === undefined ? current : {
        ...current,
        runs: current.runs.map(run =>
          run.hostId === address.hostId && run.projectId === address.projectId && run.id === address.runId
            ? { ...apply(run), hostId: run.hostId }
            : run),
      })
      return {
        previous,
        rollback() {
          if (!previousRow || changedKeys.length === 0) return
          client.setQueryData<HostsRunsIndexResponse>(HOSTS_RUNS_INDEX_QUERY_KEY, current => current === undefined ? current : {
            ...current,
            runs: current.runs.map(run =>
              run.hostId === address.hostId && run.projectId === address.projectId && run.id === address.runId
                ? undoChangedFields(run, previousRow, changedKeys)
                : run),
          })
        },
        settle() {
          // Host index rows settle through the optimistic write and the remote host's
          // `host-run-summary` delta without triggering an unrequested full index read.
        },
      }
    }
    await client.cancelQueries({ queryKey: indexKey })
    const previous = client.getQueryData<RunsIndexResponse>(indexKey)
    const apply = patch()
    client.setQueryData<RunsIndexResponse>(indexKey, current => current === undefined ? current : {
      ...current,
      runs: current.runs.map(run => run.projectId === address.projectId && run.id === address.runId ? apply(run) : run),
    })
    return {
      previous,
      rollback() { if (previous) client.setQueryData(indexKey, previous) },
      settle() {
        // Preserve both old spellings, including the late current-scope prefix.
        invalidateAfter('indexed', address)
      },
    }
  }

  return { patchRead, patchIndex, invalidateAfter, writeCard }
}

export type ReadPatch = Awaited<ReturnType<ReturnType<typeof createRunCacheWriter>['patchRead']>>
