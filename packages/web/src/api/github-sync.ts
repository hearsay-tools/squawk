import type { ForgeSyncState } from '@open-mercato/cezar-api-client/contract/github'

type Synced = { sync?: ForgeSyncState | undefined }

/** A short HTTP poll is independent of the normal list and reference recheck timers. */
export function githubPoll({ state }: { state: { data?: Synced | undefined; error?: unknown } }) {
  const sync = state.data?.sync
  return !state.error && sync?.status === 'refreshing' ? sync.pollAfterMs ?? false : false
}

export function githubPagesPoll({ state }: { state: { data?: { pages: Synced[] } | undefined; error?: unknown } }) {
  if (state.error) return false
  const delays = state.data?.pages.flatMap(data => githubPoll({ state: { data } }) || []) ?? []
  return delays.length ? Math.min(...delays) : false
}

/** Report the most actionable observation, without hiding a failure on a later page. */
export function githubSync(...sources: (Synced | undefined)[]) {
  const states = sources.map(source => source?.sync)
  return states.find(sync => sync?.status === 'rate-limited' || sync?.status === 'stale')
    ?? states.find(sync => sync?.status === 'refreshing') ?? states.find(Boolean)
}
