import { useEffect, useMemo, useState } from 'react'
import { onlineManager, useMutation, useQuery, useQueryClient, type Query, type UseQueryResult } from '@tanstack/react-query'
import { agentAccountRouteId, DEFAULT_AGENT_ACCOUNT_ID } from '@open-mercato/cezar-api-client/contract/agent-profiles'
import { getApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import type {
  CheckoutProjectInput,
  CreateAgentProfileInput,
  CreateProjectInput,
  ForgeInfo,
  HealthResponse,
  ProjectListEntry,
  ProjectsResponse,
  ProviderId,
  ProviderStatusResponse,
  SelectAgentProfileInput,
  UpdateAgentProfileInput,
  UpdateProjectInput,
} from '@open-mercato/cezar-api-client'
import { liveRefetchInterval } from '@/lib/live-refetch'
import { githubRepoBase, withCurrentRepoName } from '@/lib/github-repo-base'
import { mayNameRenamedRepo, taskReferences, type TaskReferenceInput } from '@/lib/tasks-table'
import { projectForgeInfo } from '@/lib/git-actions'
import { normalizeTagsForDisplay } from '@/lib/project-tags'
import { applyProviderStatusRow, mergeProviderStatusResponse, providerStatusFor } from '@/lib/provider-status'
import { githubPoll } from './github-sync'
import { invalidateRunnerModels } from './model-catalog'
import { configureLiveSession, resetLiveSession } from './live-coordinator'
import { useHostScope, useProjectScope, useQueryScope } from './project-scope-context'
import type { ProjectAddress } from './run-address'
import { subscribeTopic } from './ws'
import { hostScopedKey, queryKeys, workspaceQueryKeys } from './query-keys'
import {
  browseFs,
  checkoutProject,
  connectProvider,
  createAgentProfile,
  createProject,
  getAgentAccountStatus,
  getAgentProfiles,
  getGithub,
  getGithubOwners,
  getHealth,
  getProjects,
  getProviderStatus,
  getWorkspaceConfig,
  getWorkspaceUiState,
  registerProject,
  removeAgentProfile,
  removeProject,
  retryProviderAuth,
  selectAgentProfile,
  updateAgentProfile,
  updateProject,
} from './client'

export function useProviderStatus() {
  const queryClient = useQueryClient()
  const hostId = useHostScope()
  const queryKey = hostScopedKey(hostId, workspaceQueryKeys.providerStatus)
  return useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const requestStart = queryClient.getQueryData<ProviderStatusResponse>(queryKey)
      const response = await getProviderStatus(false, { signal, hostId })
      return mergeProviderStatusResponse(
        requestStart,
        queryClient.getQueryData(queryKey),
        response,
      )
    },
    // One bootstrap per session cache. Runtime incidents arrive over the workspace stream and
    // user-driven Connect/Recheck/Try again actions update this same key immediately; a
    // background interval only re-probes unchanged credentials and can repeatedly challenge a
    // reverse-proxy-authenticated mobile browser. A focus refresh is allowed once the answer is
    // five minutes old, covering credentials changed outside Squawk without permanent polling.
    staleTime: 5 * 60_000,
    refetchInterval: liveRefetchInterval(false),
    refetchOnWindowFocus: true,
  })
}

export function useRefreshProviderStatus() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: () => getProviderStatus(true),
    onMutate: () => queryClient.getQueryData<ProviderStatusResponse>(workspaceQueryKeys.providerStatus),
    onSuccess: (result, _variables, requestStart) => {
      queryClient.setQueryData<ProviderStatusResponse>(
        workspaceQueryKeys.providerStatus,
        (cached) => mergeProviderStatusResponse(requestStart, cached, result),
      )
      void invalidateRunnerModels(queryClient)
    },
  })
}

export function useRetryProviderAuth() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({
      provider,
      authFailureId,
    }: {
      provider: ProviderId
      authFailureId: string
    }) => retryProviderAuth(provider, authFailureId),
    onMutate: () => queryClient.getQueryData<ProviderStatusResponse>(workspaceQueryKeys.providerStatus),
    onSuccess: (result, variables, requestStart) => {
      queryClient.setQueryData<ProviderStatusResponse>(workspaceQueryKeys.providerStatus, (cached) =>
        mergeProviderStatusResponse(requestStart, cached, result, variables.authFailureId))
      void invalidateRunnerModels(queryClient, variables.provider)
    },
  })
}

/** The workspace project registry (`GET /api/projects`): the `/p/:projectId` route gate's
 *  known/unknown answer, the boot slug behind the `/p/default` alias, and the list the
 *  unknown-project screen offers. Step 3.3's sidebar reads it too. */
export function useProjects(options: { retryOnMount?: boolean; enabled?: boolean } = {}) {
  const { projectId, hostId } = useProjectScope()
  return useQuery({
    queryKey: hostScopedKey(hostId, workspaceQueryKeys.projects),
    queryFn: ({ signal }) => getProjects({ signal, hostId }),
    // ProjectScopeRoute mounts its scope on error. A child retry on mount would send the
    // gate back to loading, unmount the child and repeat on every failure. Retry stays explicit.
    ...options,
    ...(projectId === null ? {} : { retryOnMount: false }),
  })
}

/** The last read of the project list failed and no earlier list is held. It stays true during a
 *  retry, when the query is pending again, so a page that already shows does not go away. */
export function isProjectListUnavailable(projects: { data: unknown; isFetched: boolean }): boolean {
  return projects.data === undefined && projects.isFetched
}

/** Read an unavailable project list again: one request for each press, joined to a read that
 *  already runs. The result, or the new error, arrives through `useProjects`. */
export function useRetryProjects(): () => void {
  const queryClient = useQueryClient()
  return () => {
    queryClient.fetchQuery({
      queryKey: workspaceQueryKeys.projects,
      queryFn: ({ signal }) => getProjects({ signal }),
      retry: false,
    }).catch(() => {})
  }
}

/** One directory listing for the add-project folder picker (step 4.2). `path: null` asks for
 *  the browse root. Retries are off: the interesting failures here are the deliberate 400/404s
 *  (outside the root, no such directory) — re-asking cannot change those answers, and the
 *  dialog shows the server's own words instead. */
export function useFsBrowse(path: string | null, showHidden = false) {
  return useQuery({
    // `showHidden` is part of the key: the two listings of one directory are different answers,
    // and sharing a cache entry would show whichever caller asked first.
    queryKey: workspaceQueryKeys.fsBrowse(path, showHidden),
    queryFn: ({ signal }) => browseFs(path ?? undefined, { signal, showHidden }),
    retry: false,
  })
}

/**
 * Register a browsed folder (`POST /api/projects`, step 4.2).
 *
 * Invalidates the registry so the sidebar grows the new project WITHOUT a reload — the caller
 * navigates to `/p/<id>/` on success, and the `/p/:projectId` route gate reads that same query
 * to decide the id is known, so a stale list would bounce a just-added project to the
 * unknown-project screen.
 *
 * A 409 (already registered) resolves rather than rejects — see `registerProject` in client.ts;
 * the caller navigates to the existing entry either way.
 */
export function useRegisterProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (root: string) => registerProject(root),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.projects }),
  })
}

/**
 * Deregister a project (`DELETE /api/projects/:projectId`, step 4.4 — Settings → Projects).
 *
 * Same registry invalidation as the two add paths, for the mirror reason: the sidebar must
 * LOSE the group without a reload. The server also emits `project-removed` on the workspace
 * stream, which invalidates the same key for every OTHER open tab (global-events.tsx) — this
 * one is for the tab that pressed the button, whose own answer arrives before the event.
 *
 * No retry: the interesting failures are the deliberate 409s (running tasks, the boot
 * project), and re-asking cannot change those answers.
 *
 * The invalidation is deliberately NOT returned: TanStack awaits a promise a mutation callback
 * returns before running the per-call ones, so returning it would make the caller's `onSuccess`
 * wait for the registry REFETCH. Settings → General removes the project its own URL names and
 * navigates away in that callback — gating that on a second round-trip leaves the user on a page
 * for a project that no longer exists for as long as the refetch takes.
 */
export function useRemoveProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (projectId: string) => removeProject(projectId),
    retry: false,
    onSuccess: (_data, projectId) => {
      // Remove the entry from the cached registry synchronously before caller navigation callbacks
      // run, so navigating to `/` on a `--no-project` server cannot bounce back into the removed
      // project while the invalidation refetch is still in flight.
      queryClient.setQueryData<ProjectsResponse>(workspaceQueryKeys.projects, (current) =>
        current
          ? { ...current, projects: current.projects.filter((project) => project.id !== projectId) }
          : current,
      )
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.projects })
    },
  })
}

/**
 * Edit one registry entry — the per-project concurrency ceiling (spec 2026-07-22) and the
 * grouping tags — from Settings → Projects.
 *
 * **Optimistic, and that is load-bearing rather than cosmetic.** The editors are bound to the
 * server value with no local mirror, so between the PATCH and the refetch the cached project
 * still holds the OLD list. Adding two tags in a row therefore read the stale list twice and the
 * second save overwrote the first: click `api`, click `web`, and `api` was gone — the whole list
 * is replaced wholesale, so a stale read is a silent deletion, not a stale display.
 *
 * Writing the new value into the cache immediately closes that window: the next click composes on
 * top of it. The server's own answer then replaces the row (it is the authority on normalization),
 * and the final invalidate re-reads the registry. A failure rolls the snapshot back, so a refused
 * edit leaves the row exactly as it was.
 *
 * No retry — an out-of-range value or unknown id (400/404) is a deterministic refusal re-asking
 * cannot change.
 */
export function useUpdateProject() {
  const queryClient = useQueryClient()
  return useMutation({
    // Forwarded whole rather than key by key: the body is partial, so an unlisted key would be
    // silently dropped instead of sent — which is how `agentProfile` would have gone missing.
    mutationFn: (variables: { id: string } & UpdateProjectInput) => {
      const { id, ...patch } = variables
      return updateProject(id, patch)
    },
    retry: false,
    onMutate: async ({ id, ...patch }) => {
      await queryClient.cancelQueries({ queryKey: workspaceQueryKeys.projects })
      const previous = queryClient.getQueryData<ProjectsResponse>(workspaceQueryKeys.projects)
      queryClient.setQueryData<ProjectsResponse>(workspaceQueryKeys.projects, (current) =>
        current === undefined
          ? current
          : {
              ...current,
              projects: current.projects.map((project) =>
                project.id === id ? applyProjectPatch(project, patch) : project,
              ),
            },
      )
      return { previous }
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) {
        queryClient.setQueryData(workspaceQueryKeys.projects, context.previous)
      }
    },
    onSuccess: ({ project: updated }) => {
      // The server is the authority on normalization (trim, case-insensitive dedupe, sort), so
      // its entry replaces the optimistic one rather than merging with it.
      queryClient.setQueryData<ProjectsResponse>(workspaceQueryKeys.projects, (current) =>
        current === undefined
          ? current
          : {
              ...current,
              projects: current.projects.map((project) =>
                project.id === updated.id ? updated : project,
              ),
            },
      )
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.projects }),
  })
}

/** One registry entry with a PATCH body applied — the same per-key rule the route follows: a
 *  field changes only when the body NAMED it, and `null` (or, for tags, an empty list) clears. */
function applyProjectPatch(
  project: ProjectListEntry,
  patch: UpdateProjectInput,
): ProjectListEntry {
  const { maxParallel: _mp, tags: _tags, ...rest } = project
  const next: ProjectListEntry = { ...rest }
  const maxParallel = 'maxParallel' in patch ? patch.maxParallel : project.maxParallel
  if (maxParallel !== null && maxParallel !== undefined) next.maxParallel = maxParallel
  const tags = 'tags' in patch && patch.tags !== undefined ? patch.tags : project.tags
  const normalized = tags === null || tags === undefined ? [] : normalizeTagsForDisplay(tags)
  if (normalized.length > 0) next.tags = normalized
  return next
}

/**
 * The three agent-account mutations (spec 2026-07-29-agent-profiles).
 *
 * All three invalidate the PROJECTS list as well as the account list: deleting an account scrubs
 * every project's reference to it server-side, so a projects cache left alone would keep showing
 * a selection that no longer exists.
 */
function useAgentProfileMutation<TVariables>(
  mutationFn: (variables: TVariables) => Promise<unknown>,
) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn,
    retry: false,
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.agentProfiles }),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.projects }),
        queryClient.invalidateQueries({ predicate: ({ queryKey }) => queryKey[1] === 'runner-skills' }),
        invalidateRunnerModels(queryClient),
      ])
    },
    onError: () => {
      // A 409 can mean the host withdrew `remote-settings` while this page was open; re-read
      // capabilities and the account listing so edit controls do not stay stale.
      void queryClient.invalidateQueries({ queryKey: queryKeys.health })
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.agentProfiles, exact: true })
    },
  })
}

export function useCreateAgentProfile() {
  return useAgentProfileMutation((input: CreateAgentProfileInput) => createAgentProfile(input))
}

export function useUpdateAgentProfile() {
  return useAgentProfileMutation((variables: { id: string } & UpdateAgentProfileInput) => {
    const { id, ...patch } = variables
    return updateAgentProfile(id, patch)
  })
}

export function useRemoveAgentProfile() {
  return useAgentProfileMutation((id: string) => removeAgentProfile(id))
}

/** Point one project's provider at an account (spec 2026-07-29-agent-profiles). */
export function useSelectAgentProfile() {
  return useAgentProfileMutation((input: SelectAgentProfileInput) => selectAgentProfile(input))
}

/**
 * One account's auth state — the GAP-FILLER, not the normal path.
 *
 * The listing carries a status whenever the server has one cached, which after the boot warm is
 * almost always. This covers the rest: an account added mid-session, or a cache that has aged out.
 * Each row asks for its own in parallel, so the pane still paints from the spawn-free listing and
 * fills dots in as answers arrive rather than blocking on a spawn per provider AND per account.
 */
export function useAgentAccountStatus(routeId: string, enabled: boolean) {
  return useQuery({
    queryKey: workspaceQueryKeys.agentAccountStatus(routeId),
    queryFn: ({ signal }) => getAgentAccountStatus(routeId, { signal }),
    // Only when the listing had nothing cached to give us. The server warms this at boot and keeps
    // a connected answer for minutes, so in the normal case the listing already carries it and this
    // never fires — no request, no CLI spawn, no "Checking…" flicker.
    enabled,
    staleTime: 60_000,
    retry: false,
  })
}

/**
 * Sign IN to one agent account — the last mile of "add account → Connect → the CLI creates the
 * folder", which is the documented first-run sequence and the only way a second login can be
 * created from Squawk.
 *
 * Invalidates both the account listing and the provider card: the login the user just opened is
 * for a named account, but the terminal they finish it in can equally be the discovered one, and a
 * stale card is what makes people press Connect twice.
 */
export function useConnectAgentAccount() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: ({ provider, profileId }: { provider: ProviderId; profileId?: string }) =>
      connectProvider(provider, profileId),
    retry: false,
    onSuccess: async (_result, { provider }) => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.agentProfiles }),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.providerStatus }),
        invalidateRunnerModels(queryClient, provider, 'none'),
      ])
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.health })
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.agentProfiles, exact: true })
    },
  })
}

/**
 * Re-probe ONE account for real (`?refresh=1`), for the "Recheck" the pane offers beside
 * Connect — the affordance the cached-by-default listing is designed around.
 *
 * Writes the answer straight into the per-account status cache so the row updates without a second
 * round-trip, and never retries: the interesting failures here are the server's own refusals.
 */
export function useRecheckAgentAccount() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (routeId: string) => getAgentAccountStatus(routeId, { refresh: true }),
    retry: false,
    onMutate: () => queryClient.getQueryData<ProviderStatusResponse>(workspaceQueryKeys.providerStatus),
    onSuccess: (answer, routeId, before) => {
      const { provider, status, authFailureId } = answer.status
      const defaultRoute = agentAccountRouteId({ provider, id: DEFAULT_AGENT_ACCOUNT_ID, isDefault: true })
      // Only a verified default can clear the provider incident. Keep newer events and pending toggles.
      if (routeId === defaultRoute && status === 'connected' && !authFailureId) {
        queryClient.setQueryData<ProviderStatusResponse>(workspaceQueryKeys.providerStatus, cached => {
          if (providerStatusFor(cached, provider)?.authFailureId !== providerStatusFor(before, provider)?.authFailureId) return cached
          return applyProviderStatusRow(cached, { provider, status })
        })
      }
      queryClient.setQueryData(workspaceQueryKeys.agentAccountStatus(routeId), answer)
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.agentProfiles, exact: true })
      void invalidateRunnerModels(queryClient, answer.status.provider)
    },
  })
}

/**
 * Clone a GitHub repo into the checkout root and register it (`POST /api/projects/checkout`,
 * step 4.3). Same registry invalidation as `useRegisterProject` and for the same reason — the
 * caller navigates to `/p/<id>/`, and the route gate reads that query to decide the id is known.
 *
 * No retry: a clone is a long, side-effecting call. Re-running it after a failure would race
 * the server's own cleanup of the partial directory and land on the 409 instead of the real
 * error, which is precisely the confusing outcome the cleanup exists to prevent.
 */
export function useCheckoutProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: CheckoutProjectInput) => checkoutProject(input),
    retry: false,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.projects }),
  })
}

/** Create and register a new project (spec 2026-10-15-create-new-project). */
export function useCreateProject() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (input: CreateProjectInput) => createProject(input),
    retry: false,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.projects }),
  })
}

/** Who a new GitHub repository may belong to. `enabled` is the dialog being open: `gh api` is a
 *  network call, so nothing reads it until someone is about to choose. No retry — a failure is
 *  an answer ("GitHub unavailable"), and the local project stays available. */
export function useGithubOwners({ enabled }: { enabled: boolean }) {
  return useQuery({
    queryKey: workspaceQueryKeys.githubOwners,
    queryFn: ({ signal }) => getGithubOwners({ signal }),
    enabled,
    staleTime: 60_000,
    retry: false,
  })
}

/**
 * The ONE session-long `health` topic subscription. Call it exactly once, at the app root
 * (`GlobalEventsProvider`) — never from `useHealth`.
 */
export function useHealthSubscription(): void {
  const queryClient = useQueryClient()
  useEffect(() => {
    let releaseTopic: (() => void) | undefined

    const syncTransport = (): void => {
      const health = queryClient.getQueryData<HealthResponse>(queryKeys.health)
      if (!health) return
      configureLiveSession({ bootProject: health.bootProject === undefined ? 'default' : health.bootProject, apiBase: getApiBaseUrl() })
      releaseTopic ??= subscribeTopic('health', (data) => {
        queryClient.setQueryData(queryKeys.health, data as HealthResponse)
      })
    }

    syncTransport()
    const releaseCache = queryClient.getQueryCache().subscribe(syncTransport)
    return () => {
      releaseCache()
      releaseTopic?.()
      resetLiveSession()
    }
  }, [queryClient])
}

/** Version + update check + repo/branch + tool probes. Feeds the sidebar's repo and version
 *  chips and (Step 4.2) the Tools menu. */
export function useHealth(enabled = true) {
  const hostId = useHostScope()
  return useQuery({
    enabled,
    queryKey: hostScopedKey(hostId, workspaceQueryKeys.health),
    queryFn: ({ signal }) => getHealth({ signal, hostId }),
  })
}

/**
 * The GitHub web root (`https://github.com/owner/repo`) of the project currently on screen, or
 * undefined when it cannot be proven — the only authority `taskIssueUrl` may synthesize a link
 * against (#526).
 */
export function useProjectRepoBase(
  explicitProjectId?: string,
  options?: { retryOnMount?: boolean; enabled?: boolean },
): string | undefined {
  return useProjectRepoAddress(explicitProjectId, options).base
}

/** A reader that needs to distinguish an unknown address from a failed lookup can retry both sources. */
export function useProjectRepoAddress(explicitProjectId?: string, options?: { retryOnMount?: boolean; enabled?: boolean }) {
  const healthQuery = useHealth(options?.enabled)
  const registry = useProjects(options)
  const health = healthQuery.data
  const projects = registry.data?.projects
  const scope = useProjectScope()
  // A surface standing in a project other than the routed one (the sidebar's per-project lists)
  // names it; everyone else reads the route's.
  const projectId = explicitProjectId ?? scope.projectId
  const scopedId = projectId ?? health?.bootProject ?? undefined
  const registered = scopedId === undefined ? undefined : projects?.find((project) => project.id === scopedId)
  const isBootProject = health?.bootProject !== null && (projectId === null || projectId === health?.bootProject)
  const base = registered?.repoUrl || (isBootProject ? githubRepoBase(health?.repo?.remote) : undefined)
  return { base, registered, healthQuery, registry }
}

/** Longer than the server gives one GitHub command (30 s at most), so its own reason normally comes first. */
const REPO_NAME_TIMEOUT_MS = 45_000

/** The age is the query client's `staleTime`. */
const OLD_REPO_NAME = 'GitHub gave the repository name more than 5 minutes ago.'

/**
 * GitHub's current name for the repository of the project. Throws, so a later failure keeps the name
 * already known. Every started read ends: a page that waits for the name has no other way out.
 */
async function readRepoName({ projectId, hostId }: ProjectAddress, opts: { refresh: boolean; signal?: AbortSignal }) {
  const deadline = new AbortController()
  const signal = opts.signal ? AbortSignal.any([opts.signal, deadline.signal]) : deadline.signal
  signal.throwIfAborted()
  const timer = setTimeout(() => deadline.abort(new DOMException('GitHub did not give the repository name in time.', 'TimeoutError')), REPO_NAME_TIMEOUT_MS)
  // Raced, because an abort alone does not end a transport that ignores it.
  const aborted = new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
  })
  try {
    const { available, repo, reason, sync } = await Promise.race([
      getGithub({ limit: 1, projectId, refresh: opts.refresh }, { signal, hostId }),
      aborted,
    ])
    if (!available || !repo) throw new Error(reason ?? 'GitHub is unavailable.')
    return { repo, sync }
  } finally {
    clearTimeout(timer)
  }
}
type RepoName = Awaited<ReturnType<typeof readRepoName>>

/** A person's Retry. Offline it fails at once, and nothing is sent later. */
async function retryRepoName(project: ProjectAddress): Promise<RepoName> {
  if (!onlineManager.isOnline()) throw new Error('Offline.')
  return readRepoName(project, { refresh: true })
}

/** The name from the newer list. While a Retry runs, the server answers other reads from the list it saved before. */
function newerRepoName(held: RepoName | undefined, next: RepoName): RepoName {
  // A missing or invalid time is NaN, which is never older.
  return Date.parse(next.sync?.syncedAt ?? '') < Date.parse(held?.sync?.syncedAt ?? '') ? held! : next
}

/** A failure this recent still holds for a part of the page that mounts now. */
const REPO_NAME_FAILURE_MS = 60_000

/**
 * Parts of one page mount at different times. After a failed read, one that mounts while another shows
 * the recent failure shows it too. An old failure is read again: not every page offers Retry.
 */
function firstReaderRetries() {
  const retryOnMount = (query: Query<RepoName>): boolean =>
    Date.now() - query.state.errorUpdatedAt >= REPO_NAME_FAILURE_MS
    || query.observers.every(({ options }) => options.enabled === false || options.retryOnMount === retryOnMount)
  return retryOnMount
}

/** What a read says about the name it gave: whether it still holds, or why a person has to ask again. */
function repoNameState(lookup: UseQueryResult<RepoName>): { failure?: string | undefined; confirmed: boolean } {
  if (lookup.error) return { failure: lookup.error.message, confirmed: false }
  if (!lookup.data) return { confirmed: false }
  const { status, error } = lookup.data.sync ?? {}
  if (status === 'stale' || status === 'rate-limited') return { failure: error ?? 'GitHub is unavailable.', confirmed: false }
  // The query's own timer renders the page again when the answer gets old. It sends nothing.
  if (lookup.isStale) return { failure: lookup.isFetching ? undefined : OLD_REPO_NAME, confirmed: false }
  return { confirmed: status !== 'refreshing' }
}

/**
 * The repository of the project on screen, under every name a link of `run` can carry
 * (hearsay-tools/squawk#6127). GitHub is asked for the current name only when the task, or `url`,
 * names another repository on the remote's host. Until it answers, and when it cannot, only the
 * remote's own name and the last name GitHub gave match. That last name can be older than the
 * rename, so a link that does not match is another repository's only when `name` is confirmed:
 * by a read that did not fail, and only while its answer is not stale.
 */
export function useTaskRepoBase(run: TaskReferenceInput | null, url?: string) {
  const { base } = useProjectRepoAddress()
  const scope = useQueryScope()
  const hostId = useHostScope()
  const nameKey = (target: { base: string; scope: string; hostId: string | undefined }) =>
    hostScopedKey(target.hostId, queryKeys.githubRepoName(target.base, target.scope))
  const urls = run ? [url, ...taskReferences(run, base).map((reference) => reference.url)] : []
  const queryClient = useQueryClient()
  const [retryOnMount] = useState(firstReaderRetries)
  const lookup = useQuery({
    enabled: urls.some((candidate) => mayNameRenamedRepo(candidate, base)),
    // The remote is part of the key: an answer for a previous project or remote never lands here.
    queryKey: nameKey({ base: base ?? '', scope, hostId }),
    queryFn: ({ signal }) => readRepoName({ projectId: scope, hostId }, { refresh: false, signal }),
    retry: false,
    retryOnMount,
    refetchInterval: githubPoll,
    // Runs for every write to this key, so also for the answer of a Retry.
    structuralSharing: (held, next) => newerRepoName(held as RepoName | undefined, next as RepoName),
  })
  const [failedRetry, setFailedRetry] = useState<{ base: string; scope: string; hostId: string | undefined; message: string; endedAt: number }>()
  // A person's Retry is a request of its own, the only one that passes the server's cache and failure
  // pause. It carries its target, so it cannot act for another project or read.
  const retry = useMutation({
    // Never paused: on reconnect, reads that waited resume only after every paused mutation ends.
    networkMode: 'always',
    mutationFn: (target: { base: string; scope: string; hostId: string | undefined }) => retryRepoName({ projectId: target.scope, hostId: target.hostId }),
    onSuccess: (data, target) => queryClient.setQueryData(nameKey(target), data),
    onError: (error, target) => setFailedRetry({ ...target, message: error.message, endedAt: Date.now() }),
  })
  const onScreen = (target?: { base: string; scope: string; hostId: string | undefined }) =>
    target?.scope === scope && target.base === base && target.hostId === hostId
  const retrying = retry.isPending && onScreen(retry.variables)
  const repo = lookup.data?.repo
  const repoBase = useMemo(() => withCurrentRepoName(base, repo), [base, repo])
  const { failure, confirmed } = repoNameState(lookup)
  const retryEndedLast = failedRetry !== undefined && onScreen(failedRetry)
    && failedRetry.endedAt > Math.max(lookup.dataUpdatedAt, lookup.errorUpdatedAt)
  return {
    repoBase,
    name: {
      // The reason of the attempt that ended last. A failed Retry changes only this text.
      failure: failure !== undefined && retryEndedLast ? failedRetry.message : failure,
      confirmed,
      // Not while another read runs: that one may hang, and the newer list wins anyway.
      retrying,
      retry: () => retry.mutate({ base: base ?? '', scope, hostId }),
    },
  }
}

/**
 * The forge of the project on screen, or of `explicitProjectId` (hearsay-tools/squawk#4684):
 * what Draft PR reads before the click. `forge` is undefined while it is not known; `ready` says
 * health and the project registry have both answered.
 */
export function useProjectForge(explicitProjectId?: string): { forge: ForgeInfo | null | undefined; ready: boolean } {
  const health = useHealth().data
  const projects = useProjects().data?.projects
  const scope = useProjectScope()
  const scopedId = explicitProjectId ?? scope.projectId ?? health?.bootProject
  return {
    forge: projectForgeInfo(scopedId, projects, health?.bootProject, health?.forge),
    ready: health !== undefined && projects !== undefined,
  }
}

/** The cross-project GUI state (`~/.cezar/ui-state.json`). Read once and cached — the sidebar
 *  applies its own writes optimistically and PUTs behind a debounce, so nothing polls this. */
export function useWorkspaceUiState(enabled = true) {
  return useQuery({
    queryKey: workspaceQueryKeys.uiState,
    queryFn: ({ signal }) => getWorkspaceUiState({ signal }),
    enabled,
  })
}

/** The global settings slice of `~/.cezar/config.json` — Settings → Resources (step 3.5) and
 *  the Projects pane's checkout root (step 4.4). Not scope-led: one workspace, one answer. */
export function useWorkspaceConfig() {
  const hostId = useHostScope()
  return useQuery({
    queryKey: hostScopedKey(hostId, workspaceQueryKeys.config),
    queryFn: ({ signal }) => getWorkspaceConfig({ signal, hostId }),
  })
}

/**
 * Every agent account on this machine (spec 2026-07-29-agent-profiles).
 *
 * Read by three surfaces — the Accounts settings section, the per-project picker in Settings →
 * Agents, and the composer's override — so it is one cached query rather than three fetches.
 * Not scope-led: one machine, one set of accounts.
 */
export function useAgentProfiles() {
  const hostId = useHostScope()
  return useQuery({
    queryKey: hostScopedKey(hostId, workspaceQueryKeys.agentProfiles),
    queryFn: ({ signal }) => getAgentProfiles({ signal, hostId }),
  })
}
