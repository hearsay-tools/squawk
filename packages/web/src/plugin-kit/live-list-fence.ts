import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import { useQuery, useQueryClient, type InfiniteData, type Query, type QueryClient } from '@tanstack/react-query'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { liveTransport, onLiveTransport } from '@/api/live-coordinator'
import { allowedLiveRead } from '@/api/live-protocol'
import { subscribeLiveRead } from '@/api/live-reads'
import { subscribeTopic } from '@/api/ws'
import { pluginApiRequest } from './plugin-api'
import type { ListDetailFrame, ListDetailItem, ListDetailPage, ListDetailScreenProps } from './public'

function decode(value: unknown, snapshot: boolean): ListDetailFrame | undefined {
  if (!value || typeof value !== 'object') return
  const { epoch, generation, metadataGeneration, type } = value as Partial<ListDetailFrame>
  if (typeof epoch !== 'string' || !epoch || typeof generation !== 'number' || typeof metadataGeneration !== 'number') return
  if (![generation, metadataGeneration].every(n => Number.isSafeInteger(n) && n >= 0)) return
  if (snapshot) return { epoch, generation, metadataGeneration, type: 'snapshot' }
  if (type === 'snapshot' || type === 'metadata' || type === 'content') return value as ListDetailFrame
}

type Patch<T> = (item: T, frame: ListDetailFrame) => T

/** Keep frames only until the entire in-flight infinite query settles. A later fetch
 * is authoritative, so no frame log survives to overwrite its newer values. */
export class LiveListFence<T extends ListDetailItem> {
  readonly key: readonly string[]
  private state?: ListDetailFrame
  private revision = 0
  private content = 0
  private pending = new Map<Query, ListDetailFrame[]>()
  private trailing = new Set<Query>()
  patch: Patch<T> | undefined

  constructor(private client: QueryClient, private project: string, route: string) {
    this.key = [project, 'list-detail', route]
  }

  // Do not publish a page read before a reset, or stale search membership.
  // Earlier pages of the same flight still need trailing invalidation.
  async read(q: string, signal: AbortSignal, fetch: () => Promise<ListDetailPage<T>>) {
    const version = () => q.trim() ? this.revision : this.content
    for (;;) {
      signal.throwIfAborted()
      const start = version()
      const page = await fetch()
      if (start === version()) return page
    }
  }

  watch() {
    const off = this.client.getQueryCache().subscribe(({ query, type }) => {
      if (type !== 'removed' && query.state.fetchStatus !== 'idle') return
      const frames = this.pending.get(query)
      this.pending.delete(query)
      const retry = this.trailing.delete(query)
      if (type === 'removed') return
      if (frames && query.state.status === 'success') this.apply(query, frames)
      if (retry) queueMicrotask(() => {
        if (this.client.getQueryCache().get(query.queryHash) === query) this.invalidate(query)
      })
    })
    return () => { off(); this.pending.clear(); this.trailing.clear() }
  }

  private apply(query: Query, frames: ListDetailFrame[]) {
    const patch = this.patch
    if (!patch) return
    this.client.setQueryData<InfiniteData<ListDetailPage<T>>>(query.queryKey, data => data && ({
      ...data,
      pages: data.pages.map(page => ({ ...page, items: page.items.map(item => frames.reduce<T>(patch, item)) })),
    }))
  }

  private invalidate(query: Query) {
    if (query.state.fetchStatus !== 'idle') this.trailing.add(query)
    void this.client.invalidateQueries({ queryKey: query.queryKey, exact: true, refetchType: 'active' }, { cancelRefetch: false })
  }

  receive(value: unknown, source: 'topic' | 'poll' = 'topic') {
    const frame = decode(value, source === 'poll')
    if (!frame) return
    const old = this.state
    const reset = old && old.epoch !== frame.epoch
    const reconnect = source === 'topic' && frame.type === 'snapshot'
    if (old && !reset) {
      if (frame.generation < old.generation || frame.metadataGeneration < old.metadataGeneration) return
      if (!reconnect && frame.generation === old.generation && frame.metadataGeneration === old.metadataGeneration) return
    }
    this.state = frame
    const incremental = this.patch && frame.type === 'metadata' && (!old || (!reset &&
      frame.generation === old.generation && frame.metadataGeneration === old.metadataGeneration + 1))
    this.reconcile(frame, Boolean(incremental))
  }

  private reconcile(frame: ListDetailFrame, incremental: boolean) {
    this.revision++
    if (!incremental) {
      this.content++
      this.pending.clear()
    }
    const cache = this.client.getQueryCache()
    for (const query of cache.findAll({ queryKey: this.key })) {
      const unfiltered = query.queryKey[3] === 'list' && !String(query.queryKey[4]).trim()
      if (incremental && unfiltered) {
        if (query.state.fetchStatus !== 'idle') this.pending.set(query, [...this.pending.get(query) ?? [], frame])
        this.apply(query, [frame])
      } else if (!incremental || query.queryKey[3] === 'list') this.invalidate(query)
    }
    if (!incremental) {
      for (const query of cache.findAll({ queryKey: [this.project, 'runs', 'artifacts'] })) this.invalidate(query)
    }
  }
}

const intervalMs = 5_000

export function useListFence<T extends ListDetailItem>({ route, patchItemMetadata, liveTopicPrefix, liveStatePath }: ListDetailScreenProps<T>) {
  const client = useQueryClient()
  const project = queryScope()
  const fence = useMemo(() => new LiveListFence<T>(client, project, route), [client, project, route])
  useLayoutEffect(() => { fence.patch = patchItemMetadata }, [fence, patchItemMetadata])
  useLayoutEffect(() => fence.watch(), [fence])
  useEffect(() => {
    if (liveTopicPrefix) return subscribeTopic(`${liveTopicPrefix}${project}`, value => fence.receive(value))
  }, [liveTopicPrefix, project, fence])
  const transport = useSyncExternalStore(onLiveTransport, liveTransport)
  const path = transport === 'finite' ? liveStatePath : undefined
  const sharedPath = `/api/v1/p/${encodeURIComponent(project)}${path}`
  const shared = path && allowedLiveRead(sharedPath)
  // The shared owner has a closed path allowlist. Other plugin paths stay local to
  // the document. Both paths need the first request now, not after five seconds.
  useQuery({
    queryKey: [project, 'list-state', route, path], enabled: Boolean(path), staleTime: 0,
    refetchInterval: path && !shared ? intervalMs : false,
    queryFn: async ({ signal }) => {
      const state = await pluginApiRequest(path!, { signal })
      if (!signal.aborted) fence.receive(state, 'poll')
      return state ?? null
    },
  })
  useEffect(() => {
    if (shared) return subscribeLiveRead({ path: sharedPath, intervalMs }, (value, error) => {
      if (!error) fence.receive(value, 'poll')
    })
  }, [shared, sharedPath, fence])
  return fence
}
