import { pruneThreads } from '@/lib/last-thread'
import { ARCHIVED_WINDOW } from '@/lib/task-groups'
import { useCallback, useEffect, useRef } from 'react'
import {
  hashKey,
  keepPreviousData,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type MutateOptions,
  type UseQueryResult,
} from '@tanstack/react-query'
import { ARCHIVED_RUNS_PAGE_MAX } from '@open-mercato/cezar-api-client/contract/run-limits'
import { TASK_RESULT_DIFF_MAX_CHARS } from '@open-mercato/cezar-api-client/contract/task-result'
import { useHostScope, useQueryScope } from './project-scope-context'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type {
  MessageInput,
  PatchRunInput,
  RunRecord,
  RunsIndexResponse,
} from '@open-mercato/cezar-api-client'
import type { SubmitCardRequest, SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import { toast } from '@/components/ui/toaster'
import { liveRefetchInterval } from '@/lib/live-refetch'
import { projectAddress, runAddress, type ProjectAddress, type RunAddress } from './run-address'
import type { ReadPatch } from './run-cache'
import { isStaleResult } from '@/lib/stale-result'
import { useRunCacheWriter } from './use-run-cache-writer'
import { useLiveRead } from './live-reads'
import { mergeRunsIndexRead, RUNS_INDEX_BACKSTOP_MS, runsIndexSync } from './runs-index-sync'
import { destroyWorker } from './worker-destroy'
import { hostRunDetailKey, hostScopedKey, queryKeys, remoteWrite, workspaceQueryKeys } from './query-keys'
import {
  ApiError,
  continueRun,
  dismissRunCard,
  editQueuedMessage,
  formatApiError,
  getArchivedRuns,
  getArtifact,
  getArtifactMetadata,
  getArtifacts,
  getCockpitTaskItems,
  getFileLink,
  getOpenTargets,
  getRun,
  getRunChanges,
  getRunCommit,
  getRunCommits,
  getRunDiff,
  getRunFile,
  getReportChanges,
  getRunRelationships,
  getRunResult,
  getRuns,
  getRunsIndex,
  patchRun,
  pinRun,
  removeQueuedMessage,
  searchRuns,
  sendMessage,
  setRunRead,
  submitRunCard,
  performWaitRowAction,
  type ContinueOptions,
} from './client'

/** The local "Open in…" targets (#open-in). Machine-level and stable, so it caches broadly;
 *  empty in hosted mode. */
export function useOpenTargets() {
  const projectId = useQueryScope()
  return useQuery({
    queryKey: queryKeys.openTargets(projectId),
    queryFn: ({ signal }) => getOpenTargets({ signal, projectId }),
    staleTime: 5 * 60_000,
  })
}

/** The authoritative run list. */
export function useRuns(enabled = true, projectId?: string) {
  const own = useQueryScope()
  const scope = projectId ?? own
  const hostId = useHostScope()
  return useQuery({
    queryKey: hostScopedKey(hostId, queryKeys.runs.list(scope)),
    queryFn: async ({ signal }) => {
      const address = projectAddress({ projectId: scope, hostId })
      const readAt = Date.now()
      const runs = await getRuns(address, { signal })
      // The drafts to prune are those of this server's tasks.
      if (!signal.aborted && hostId === undefined) pruneThreads([{ id: address.projectId, runs, truncated: runs.filter(run => run.archived).length >= ARCHIVED_WINDOW }], readAt)
      return runs
    },
    enabled,
  })
}

/** The archived runs past the run list's window, `ARCHIVED_RUNS_PAGE_MAX` at a time (#864): the
 *  newest pages, or the matches for `q`. Only while `enabled` — the Archived tab, when the list's
 *  window is full or there is something to search for. */
export function useArchivedRuns(q: string, enabled: boolean) {
  const projectId = useQueryScope()
  const hostId = useHostScope()
  const queryKey = hostScopedKey(hostId, queryKeys.runs.archived(q, projectId))
  return useInfiniteQuery({
    queryKey,
    enabled,
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam, signal }) => getArchivedRuns({ before: pageParam, limit: ARCHIVED_RUNS_PAGE_MAX, q }, { signal, projectId, hostId }),
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    // The previous search's pages stay on screen while the next ones load — but only within one
    // project: another project's archived tasks must never show under this one (#864 review).
    placeholderData: (previous, previousQuery) => (previousQuery !== undefined && hashKey(previousQuery.queryKey.slice(0, -1)) === hashKey(queryKey.slice(0, -1)) ? previous : undefined),
  })
}

/** The shortest query `GET /workspace/runs-search` accepts. */
export const MIN_RUNS_SEARCH_LENGTH = 2

/**
 * Every project's runs matching `q`, at any age (#864) — what ⌘K adds to the runs it already
 * holds once there is something typed. Off below `MIN_RUNS_SEARCH_LENGTH` characters, which the
 * server refuses; the previous answer stays on screen while the next one loads.
 */
export function useRunsSearch(q: string) {
  const query = q.trim()
  return useQuery({
    queryKey: workspaceQueryKeys.runsSearch(query),
    queryFn: ({ signal }) => searchRuns(query, { signal }),
    enabled: query.length >= MIN_RUNS_SEARCH_LENGTH,
    placeholderData: keepPreviousData,
    staleTime: 10_000,
  })
}

/**
 * Every registered project's recent tasks, slim: ⌘K, the sidebar signals and the global Tasks
 * page. ONE request for the whole registry; N `useProjectRuns` calls would ship full records.
 */
export function useRunsIndex<T>(enabled: boolean, refetchIntervalMs: number | undefined, select: (index: RunsIndexResponse) => T): UseQueryResult<T>
export function useRunsIndex(enabled?: boolean, refetchIntervalMs?: number): UseQueryResult<RunsIndexResponse>
export function useRunsIndex<T = RunsIndexResponse>(enabled = true, refetchIntervalMs: number = RUNS_INDEX_BACKSTOP_MS, select?: (index: RunsIndexResponse) => T) {
  const sync = runsIndexSync(useQueryClient())
  useLiveRead('/api/v1/workspace/runs-index', workspaceQueryKeys.runsIndex, liveRefetchInterval(enabled ? refetchIntervalMs : false), mergeRunsIndexRead)
  return useQuery<RunsIndexResponse, Error, T>({
    queryKey: workspaceQueryKeys.runsIndex,
    queryFn: async ({ signal }) => {
      const readAt = Date.now()
      const snapshot = await getRunsIndex({ signal })
      return sync.merge(snapshot, readAt)
    },
    enabled,
    ...(select ? { select } : {}),
    // `runs-index-cache` preserves unchanged row object identity and WeakMap tables keyed by `runs`;
    // structural sharing deep-walks and clones the whole array on every delta event.
    structuralSharing: false,
    staleTime: 30_000,
    refetchInterval: false,
  })
}

/** Clean up one settled worker (#816). Settles either way by refetching its parent's
 *  relationships, so a freed slot or an incomplete cleanup shows without waiting for SSE. */
export function useDestroyWorker(parentRunId: string) {
  const projectId = useQueryScope()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ workerId, discardWork = false }: { workerId: string; discardWork?: boolean }) => destroyWorker(projectId, workerId, discardWork),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.runs.relationships(parentRunId, projectId) }),
  })
}

/** Complete relationship context, refreshed through the existing global run stream. */
export function useRunRelationships(runId: string, options: { enabled?: boolean; projectId?: string | undefined } = {}) {
  const own = useQueryScope()
  const projectId = options.projectId ?? own
  const hostId = useHostScope()
  return useQuery({
    queryKey: hostScopedKey(hostId, queryKeys.runs.relationships(runId, projectId)),
    queryFn: ({ signal }) => getRunRelationships(runId, { signal, projectId, hostId }),
    enabled: options.enabled ?? true,
  })
}

/** What changed since the task's report of `updatedAt`. The branch, the pull requests and the workers
 *  move without an event of this run, so an open Overview asks again every 30 s. */
export function useReportChanges(id: string, updatedAt: string) {
  return useQuery({
    queryKey: queryKeys.runs.reportChanges(id, updatedAt),
    queryFn: ({ signal }) => getReportChanges(id, { signal }),
    refetchInterval: 30_000,
    staleTime: 0,
    retry: false,
  })
}

export function useCockpitTaskItems(id: string) {
  const key = queryKeys.runs.cockpitItems(id, useQueryScope())
  const address = runAddress(id, { projectId: key[0], hostId: key[4] ?? undefined })
  return useQuery({
    queryKey: key,
    queryFn: ({ signal }) => getCockpitTaskItems(address, { signal }),
    enabled: Boolean(id),
    staleTime: 0,
    retry: false,
  })
}

/** One run, authoritative. `id` may be absent while a route param is still unresolved. */
export function useRun(id: string | undefined) {
  const projectId = useQueryScope()
  const hostId = useHostScope()
  return useQuery({
    queryKey: hostScopedKey(hostId, queryKeys.runs.detail(id ?? '', projectId)),
    queryFn: ({ signal }) => getRun(runAddress(id as string, { projectId, hostId }), { signal }),
    enabled: Boolean(id),
  })
}

/**
 * One run of a NAMED project (local or remote host) — what a surface outside `/p/:projectId`
 * has to use.
 */
export function useProjectRun(
  projectId: string | undefined,
  id: string | undefined,
  enabled = true,
  options?: {
    staleTime?: number
    refetchOnMount?: boolean | 'always'
    /** Absent: the host of the scope. */
    hostId?: string | undefined
    /** How often a task of another host is read again, in ms. A task of this one is live already. */
    remoteRefreshMs?: number
  },
) {
  const scopeHost = useHostScope()
  const hostId = options?.hostId ?? scopeHost
  return useQuery({
    queryKey:
      hostId === undefined
        ? ([projectId ?? 'default', 'runs', 'detail', id ?? ''] as const)
        : hostRunDetailKey(hostId, projectId ?? 'default', id ?? ''),
    queryFn: ({ signal }) => getRun(runAddress(id as string, { projectId: projectId as string, hostId }), { signal }),
    enabled: enabled && Boolean(projectId) && Boolean(id),
    ...(options?.staleTime !== undefined ? { staleTime: options.staleTime } : {}),
    ...(options?.refetchOnMount !== undefined ? { refetchOnMount: options.refetchOnMount } : {}),
    ...(hostId !== undefined && options?.remoteRefreshMs !== undefined ? { refetchInterval: liveRefetchInterval(options.remoteRefreshMs) } : {}),
  })
}

export function useRunDiff(id: string | undefined, projectId?: string) {
  const hostId = useHostScope()
  return useQuery({
    queryKey: hostScopedKey(hostId, projectId ? [projectId, 'runs', 'diff', id ?? ''] : queryKeys.runs.diff(id ?? '')),
    queryFn: ({ signal }) => getRunDiff(id as string, { signal, hostId, ...(projectId ? { projectId } : {}) }),
    enabled: Boolean(id),
  })
}

/** The structured session diff behind the Changes tab (R5). A 409 (for example, a reclaimed
 *  worktree whose directory is unavailable) is a real answer, not a network hiccup — retrying
 *  cannot change it, so retries are off and the view renders the server's own reason. */
export function useRunChanges(id: string | undefined, live = false) {
  useLiveRead(id ? `/api/v1/p/${queryScope()}/runs/${encodeURIComponent(id)}/changes` : undefined, queryKeys.runs.changes(id ?? ''), liveRefetchInterval(live ? 4000 : false))
  return useQuery({
    queryKey: queryKeys.runs.changes(id ?? ''),
    queryFn: ({ signal }) => getRunChanges(id as string, { signal }),
    enabled: Boolean(id),
    retry: false,
    refetchInterval: false,
    refetchOnWindowFocus: true,
    staleTime: 0,
  })
}

/** Revision/snapshot key for stored task results so re-execution and reclaim select a fresh cache entry. */
export function runResultVersion(
  run: Pick<RunRecord, 'executionRevision' | 'result' | 'worktreeReclaimedAt'>,
): string {
  return `${run.executionRevision ?? 0}:${run.result?.snapshotId ?? ''}:${run.worktreeReclaimedAt ?? ''}`
}

/** Read-only task result (`GET /runs/:id/result`), used for stored diffs after worktree removal. */
export function useRunResult(
  id: string | undefined,
  options: {
    includeDiff?: boolean | undefined
    maxChars?: number | undefined
    projectId?: string | undefined
    enabled?: boolean | undefined
    /** Optional snapshot/revision key so external Continue + reclaim refreshes even within default staleTime. */
    version?: string | number | undefined
  } = {},
) {
  const includeDiff = options.includeDiff === true
  const maxChars = includeDiff ? (options.maxChars ?? TASK_RESULT_DIFF_MAX_CHARS) : undefined
  const hostId = useHostScope()
  return useQuery({
    queryKey: hostScopedKey(hostId, queryKeys.runs.result(id ?? '', includeDiff, maxChars, options.projectId, options.version)),
    queryFn: ({ signal }) =>
      getRunResult(id as string, {
        signal,
        hostId,
        includeDiff,
        ...(maxChars === undefined ? {} : { maxChars }),
        ...(options.projectId ? { projectId: options.projectId } : {}),
      }),
    enabled: Boolean(id) && (options.enabled ?? true),
    retry: false,
    refetchOnWindowFocus: true,
    staleTime: 0,
  })
}

/** Cached Files listing/preview per (run, path): '' is the root, undefined is no selection.
 *  Like /changes, a 409 (no worktree) cannot change through retries, so retries are off. */
export function useRunFile(id: string | undefined, path: string | undefined) {
  return useQuery({
    queryKey: queryKeys.runs.file(id ?? '', path ?? ''),
    queryFn: ({ signal }) => getRunFile(id as string, path as string, { signal }),
    enabled: Boolean(id) && path !== undefined,
    retry: false,
  })
}

export function useFileLink(id: string, path: string | null) {
  return useQuery({ queryKey: [queryScope(), 'runs', 'file-link', id, path], queryFn: ({ signal }) => getFileLink(id, path!, { signal }), enabled: path !== null, retry: false })
}

export function useArtifact(id: string, artifactId: string | null) {
  return useQuery({ queryKey: [queryScope(), 'runs', 'artifact', id, artifactId], queryFn: ({ signal }) => getArtifact(id, artifactId!, { signal }), enabled: artifactId !== null, retry: false })
}

/** `owner`: the artifact's project, for a view that shows a card or link of another project. */
export function useArtifactMetadata(runId: string, artifactId: string | null, owner?: string) {
  const scope = useQueryScope()
  const projectId = owner ?? scope
  const hostId = useHostScope()
  return useQuery({ queryKey: hostScopedKey(hostId, [projectId, 'runs', 'artifact-metadata', runId, artifactId]), queryFn: ({ signal }) => getArtifactMetadata(runId, artifactId!, { signal, projectId, hostId }), enabled: artifactId !== null, retry: false })
}

export function useArtifacts(id: string, enabled = true) {
  return useQuery({ queryKey: [queryScope(), 'runs', 'artifacts', id], queryFn: ({ signal }) => getArtifacts(id, { signal }), enabled, retry: false, staleTime: 0, refetchOnWindowFocus: true })
}

/**
 * Read `key` once more each time its open reader stops being live. The poll stops with the task, and
 * its last answer can be from before the last commit. Only a read that starts after the page knows
 * that the task ended has every commit, so a read that is still pending is cancelled first.
 */
function useReadOnEnd(key: readonly unknown[], live: boolean) {
  const queryClient = useQueryClient()
  const hash = hashKey(key)
  const last = useRef({ hash, live })
  useEffect(() => {
    const ended = last.current.hash === hash && last.current.live && !live
    last.current = { hash, live }
    if (!ended) return
    const query = { exact: true, queryKey: JSON.parse(hash) as unknown[] }
    void queryClient.cancelQueries(query).then(() => queryClient.invalidateQueries(query))
  }, [queryClient, hash, live])
}

/** A run's commit list (Commits tab). Read when the tab opens and when the task ends; polls while
 *  active so new commits appear as the agent works. A 409 from an unavailable backing directory is
 *  a real answer retries can't change. */
export function useRunCommits(id: string | undefined, live = false) {
  const queryKey = queryKeys.runs.commits(id ?? '')
  useLiveRead(id ? `/api/v1/p/${queryScope()}/runs/${encodeURIComponent(id)}/commits` : undefined, queryKey, liveRefetchInterval(live ? 5000 : false))
  useReadOnEnd(queryKey, live)
  return useQuery({
    queryKey,
    queryFn: ({ signal }) => getRunCommits(id as string, { signal }),
    enabled: Boolean(id),
    retry: false,
    refetchInterval: false,
    staleTime: 0,
  })
}

/** One of a run's commits, structured like the Changes tab. */
export function useRunCommit(id: string | undefined, sha: string | undefined) {
  return useQuery({
    queryKey: queryKeys.runs.commit(id ?? '', sha ?? ''),
    queryFn: ({ signal }) => getRunCommit(id as string, sha as string, { signal }),
    enabled: Boolean(id) && Boolean(sha),
    retry: false,
  })
}

/** Rename a run (#389): `PATCH /api/runs/:id`. Invalidates `runs.*` so the list and the detail
 *  view refetch the authoritative record. The run header's inline title edit sits on this. */
export function usePatchRun(id: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (patch: PatchRunInput) => patchRun(id, patch),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.runs.all }),
  })
}

/**
 * Mark one run read (#unread-done-items): `POST /api/runs/:id/read`.
 */
export function useMarkRunSeen(address?: ProjectAddress) {
  const writer = useRunCacheWriter()
  const projectId = address?.projectId
  const hostId = address?.hostId
  type Receipt = RunAddress & { id: string; expectedResult: string | undefined }
  type Snapshot = ReadPatch
  const mutation = useMutation<RunRecord, Error, Receipt, Snapshot>({
    mutationFn: ({ expectedResult, ...target }) => setRunRead(target, true, expectedResult),
    onMutate: (target) => writer.patchRead(target, true),
    onError: (error, target, snapshot) => {
      snapshot?.rollback()
      if (isStaleResult(error)) void writer.invalidateAfter('runs', target)
    },
    onSuccess: (updated, _target, snapshot) => snapshot?.settle(updated),
  })
  const capture = useCallback((id: string, expectedResult: string | undefined): Receipt => {
    return { ...runAddress(id, { projectId, hostId }), id, expectedResult }
  }, [projectId, hostId])
  // Preserve the existing string-variable API, including per-call callbacks and variables.
  type Options = MutateOptions<RunRecord, Error, string, Snapshot> & { /** The result that the user saw. */ expectedResult?: string }
  const callbacks = useCallback((options?: Options): MutateOptions<RunRecord, Error, Receipt, Snapshot> => ({
    onSuccess: (data, receipt, snapshot, context) => options?.onSuccess?.(data, receipt.id, snapshot, context),
    onError: (error, receipt, snapshot, context) => options?.onError?.(error, receipt.id, snapshot, context),
    onSettled: (data, error, receipt, snapshot, context) => options?.onSettled?.(data, error, receipt.id, snapshot, context),
  }), [])
  const { mutate, mutateAsync } = mutation
  const mutateSeen = useCallback((id: string, options?: Options) => mutate(capture(id, options?.expectedResult), callbacks(options)), [mutate, capture, callbacks])
  const mutateSeenAsync = useCallback((id: string, options?: Options) => mutateAsync(capture(id, options?.expectedResult), callbacks(options)), [mutateAsync, capture, callbacks])
  return {
    ...mutation,
    variables: mutation.variables?.id,
    mutate: mutateSeen,
    mutateAsync: mutateSeenAsync,
  }
}

/**
 * Put one finished run back to unread (#775): `POST /api/runs/:id/unread`.
 */
export function useMarkRunUnseen(address?: ProjectAddress) {
  const writer = useRunCacheWriter()
  const projectId = address?.projectId
  const hostId = address?.hostId
  return useMutation({
    mutationFn: (id: string) => setRunRead(runAddress(id, { projectId, hostId }), false),
    // Preserve late scope reads when no explicit address is supplied; keep explicit host/project intact.
    onMutate: (id: string) => writer.patchRead(() => runAddress(id, { projectId, hostId }), false),
    onError: (_error, _id, context) => context?.rollback(),
    onSuccess: (updated, _id, context) => context?.settle(updated),
  })
}

/**
 * Pin one task to the top of its project's list, or unpin it (#935) — `POST /api/v1/runs/:id/pin`.
 */
export function usePinRun(address?: ProjectAddress) {
  const writer = useRunCacheWriter()
  return useMutation({
    mutationFn: ({ id, pinned }: { id: string; pinned: boolean }) =>
      pinRun(runAddress(id, address), pinned),
    onError: (error: Error) => toast(`Could not update pin. ${formatApiError(error)} Please retry.`, { tone: 'danger' }),
    // Capture before the request: navigation during the round trip must not retarget invalidation.
    onMutate: () => address ?? projectAddress(),
    // Hierarchical keys: this covers the list AND the open thread's own record.
    onSuccess: (_updated, _variables, context) =>
      writer.invalidateAfter('runs', context),
  })
}

/** Deliver a reply into a live session (`POST /api/runs/:id/messages`). */
export function useSendMessage(id: string, projectId?: string, hostId?: string) {
  const writer = useRunCacheWriter()
  return useMutation({
    ...remoteWrite(runAddress(id, { projectId, hostId })),
    mutationFn: (message: MessageInput) => sendMessage(runAddress(id, { projectId, hostId }), message),
    onMutate: () => projectAddress({ projectId, hostId }),
    onSuccess: (_result, _message, address) => writer.invalidateAfter('send', address),
    onError: (error, _message, address) => {
      if (error instanceof ApiError && error.status === 409 && address) {
        void writer.invalidateAfter('send', address)
      }
    },
  })
}

/** Reopen a closed run's last agent session (`POST /api/runs/:id/continue`), starting it on an
 *  opening prompt. */
export function useContinueRun(id: string, projectId?: string, hostId?: string) {
  const writer = useRunCacheWriter()
  return useMutation({
    ...remoteWrite(runAddress(id, { projectId, hostId })),
    mutationFn: (opts: ContinueOptions = {}) => continueRun(runAddress(id, { projectId, hostId }), opts),
    onMutate: () => projectAddress({ projectId, hostId }),
    onSuccess: (_result, _opts, address) => writer.invalidateAfter('continue', address),
    onError: (error, _opts, address) => {
      if (isStaleResult(error) && address) void writer.invalidateAfter('continue', address)
    },
  })
}

/** Edit a message stacked on a queued run (`PATCH /api/runs/:id/queued-messages/:msgId`, #472). */
export function useEditQueuedMessage(id: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ msgId, message }: { msgId: string; message: MessageInput }) =>
      editQueuedMessage(id, msgId, message),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.runs.all }),
  })
}

/** Remove a message stacked on a queued run (`DELETE /api/runs/:id/queued-messages/:msgId`). */
export function useRemoveQueuedMessage(id: string) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (msgId: string) => removeQueuedMessage(id, msgId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: queryKeys.runs.all }),
  })
}

function invalidateAfterCardMutation(
  queryClient: ReturnType<typeof useQueryClient>,
  writer: ReturnType<typeof useRunCacheWriter>,
  address: ProjectAddress,
) {
  void writer.invalidateAfter('send', address)
  if (address.hostId === undefined) {
    void writer.invalidateAfter('index', address)
    void queryClient.invalidateQueries({ queryKey: ['workspace', 'activity'] })
  }
}

interface CardMutationOptions<TResult> {
  /** The card the server answered with; it is written into the cached run before the refetch. */
  answeredCard?: (result: TResult) => SupervisorCard
  invalidateOnErrorStatuses?: readonly number[]
}

function useCardMutation<TResult, TVariables>(
  runId: string,
  projectId: string | undefined,
  hostId: string | undefined,
  mutationFn: (variables: TVariables) => Promise<TResult>,
  { answeredCard, invalidateOnErrorStatuses = [409] }: CardMutationOptions<TResult> = {},
) {
  const queryClient = useQueryClient()
  const writer = useRunCacheWriter()
  return useMutation({
    ...remoteWrite(runAddress(runId, { projectId, hostId })),
    retry: false,
    mutationFn,
    onMutate: () => projectAddress({ projectId, hostId }),
    onSuccess: (result, _variables, address) => {
      if (!address) return
      if (answeredCard) writer.writeCard({ ...address, runId }, answeredCard(result))
      invalidateAfterCardMutation(queryClient, writer, address)
    },
    onError: (error, _variables, address) => {
      if (error instanceof ApiError && invalidateOnErrorStatuses.includes(error.status) && address) {
        invalidateAfterCardMutation(queryClient, writer, address)
      }
    },
  })
}

/** Submit an open Supervisor Card and refresh run detail, summaries, index, and Activity. */
export function useSubmitRunCard(runId: string, projectId?: string, hostId?: string) {
  return useCardMutation(runId, projectId, hostId, ({ cardId, ...submission }: SubmitCardRequest & { cardId: string }) =>
    submitRunCard(projectId, runId, cardId, submission, hostId), { answeredCard: (result) => result.card })
}

/** Dismiss an open non-blocking Supervisor Card and refresh run detail, summaries, index, and Activity. */
export function useDismissRunCard(runId: string, projectId?: string, hostId?: string) {
  return useCardMutation(runId, projectId, hostId, (cardId: string) => dismissRunCard(projectId, runId, cardId, hostId), {
    answeredCard: (result) => result.card,
  })
}

/** Perform one action of one wait row and refresh run detail, summaries, index, and Activity. */
export function useWaitRowAction(runId: string) {
  const projectId = useQueryScope()
  return useCardMutation(
    runId,
    projectId,
    undefined,
    (request: { waitId: string; rowId: string; actionId: string }) => performWaitRowAction(runId, request, { projectId }),
    { invalidateOnErrorStatuses: [404, 409] },
  )
}
