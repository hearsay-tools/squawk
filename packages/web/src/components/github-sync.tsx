import { useQueryClient } from '@tanstack/react-query'
import { queryKeys, type useGithubComments } from '@/api/queries'
import type { ForgeSyncState } from '@open-mercato/cezar-api-client/contract/github'
import { RelativeTime } from '@/components/data-primitives'
import { Button } from '@/components/ui/button'

export function GithubSync({ sync, retry, pending, label, failuresOnly }: {
  sync: ForgeSyncState | undefined
  retry: () => void
  pending?: boolean
  label?: string
  failuresOnly?: boolean
}) {
  if (!sync || (sync.status === 'fresh' && !sync.syncedAt)) return null
  const failed = sync.status === 'stale' || sync.status === 'rate-limited'
  if (failuresOnly && !failed) return null
  return (
    <div role="status" className={`my-2 flex min-w-0 flex-wrap items-center gap-x-2 text-xs ${failed ? 'rounded-md border border-pending-strong/40 bg-pending/10 px-3 text-foreground' : 'text-muted-foreground'}`}>
      {label && <strong>{label}</strong>}
      {sync.syncedAt && <RelativeTime iso={sync.syncedAt} prefix="Synced " />}
      {sync.status === 'refreshing' && <span>Updating…</span>}
      {failed && <>
        <span className="min-w-0 flex-1 basis-40 wrap-anywhere py-2">
          {sync.status === 'rate-limited' ? 'Rate limited' : 'Out of date'} · {sync.retryAfter ? `Try again after ${new Date(sync.retryAfter).toLocaleString()}` : sync.error || 'GitHub unavailable'}
        </span>
        <Button type="button" variant="outline" size="sm" disabled={pending} onClick={retry}>Retry</Button>
      </>}
    </div>
  )
}

export function GithubThreadSync({ item, thread }: {
  item: { kind: 'issue' | 'pr'; number: number }
  thread: ReturnType<typeof useGithubComments>
}) {
  const client = useQueryClient()
  return <GithubSync label="Conversation" sync={thread.data?.sync} pending={thread.isFetching}
    retry={() => void client.invalidateQueries({ queryKey: queryKeys.githubComments(item.kind, item.number) })} />
}
