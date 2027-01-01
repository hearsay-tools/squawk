import { keepPreviousData, useIsMutating, useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { normalizeSidebarLimits } from '@open-mercato/cezar-api-client/contract/workspace'
import type { SessionContextRole, SetAgentConfigInput, SetSessionContextInput } from '@open-mercato/cezar-api-client'
import { useHostScope, useQueryScope } from './project-scope-context'
import { hostScopedKey, queryKeys } from './query-keys'
import type { FinishGithubAppRegistrationInput, GithubLoginResponse, SetGithubLoginInput, StartGithubAppInput } from '@open-mercato/cezar-api-client/contract/github-login-requests'
import {
  getAgentConfig,
  getAgentConfigFile,
  getGithubLogin,
  getSessionContext,
  postSessionContextPreview,
  putSessionContext,
  getConfig,
  getRepo,
  getRepoBranches,
  getRepoChanges,
  getRepoCommit,
  getUiState,
  getWorkflows,
  getWorktrees,
  putAgentConfigFile,
  putGithubLogin,
  finishGithubApp,
  finishGithubAppRegistration,
  getGithubAppOwner,
  startGithubApp,
  deleteGithubApp,
  getGithubAppPermissions,
} from './client'

export function useWorkflows() {
  const projectId = useQueryScope()
  const hostId = useHostScope()
  return useQuery({
    queryKey: hostScopedKey(hostId, [projectId, 'workflows']),
    queryFn: ({ signal }) => getWorkflows({ signal, projectId, hostId }),
  })
}

export function useRepo(projectId?: string) {
  const scope = useQueryScope()
  return useProjectRepo(projectId ?? scope)
}

/** `useRepo` with an EXPLICIT scope, for the Git section list. The key
 *  is `queryKeys.repo`'s shape, so the list and the routed view share one cache entry and every
 *  `queryKeys.repo` invalidation reaches both. */
export function useProjectRepo(scope: string) {
  const hostId = useHostScope()
  return useQuery({
    queryKey: hostScopedKey(hostId, [scope, 'repo']),
    queryFn: ({ signal }) => getRepo({ signal, hostId }, scope),
  })
}

/** The classified branch list (`GET /repo/branches`, issue 08): Not landed, Cleanup's branch card
 *  and All branches' class labels. Invalidated by run events and every repo refresh. */
export function useRepoBranches(enabled = true) {
  return useQuery({
    queryKey: queryKeys.repoBranches,
    queryFn: ({ signal }) => getRepoBranches({ signal }),
    enabled,
  })
}

/** The classified branch list (`GET /repo/branches`, issue 08) for an EXPLICIT scope: the Git
 *  sidebar's Not landed count reads it above the `ProjectScopeProvider`. Shares
 *  `queryKeys.repoBranches`' entry for the project on screen, so its invalidations reach both. */
export function useProjectRepoBranches(scope: string) {
  return useQuery({
    queryKey: [scope, 'repo', 'branches'] as const,
    queryFn: ({ signal }) => getRepoBranches({ signal }, scope),
  })
}

/** The main working tree's structured diff behind the repo view's Changes section (R5 1.7).
 *  Same 409 stance as `useRunChanges`: "not a git repository" is an answer, not a hiccup. */
export function useRepoChanges() {
  return useQuery({
    queryKey: queryKeys.repoChanges,
    queryFn: ({ signal }) => getRepoChanges({ signal }),
    retry: false,
  })
}

/** One commit's structured diff (R5 repo view). A 409 ("unknown commit") is an answer retries
 *  cannot change. Cached per sha — commit history is immutable, so revisits are free. */
export function useRepoCommit(sha: string | undefined) {
  return useQuery({
    queryKey: queryKeys.repoCommit(sha ?? ''),
    queryFn: ({ signal }) => getRepoCommit(sha as string, { signal }),
    enabled: Boolean(sha),
    retry: false,
  })
}

/** The Settings → Agent defaults knobs (R6 1.5): base branch, default runner, system prompt, per-runner
 *  model presets. Task-start surfaces read this project-scoped query for both runner and model
 *  defaults; `/api/health` is workspace-level and intentionally describes only the boot repo. */
export function useConfig(projectId?: string, enabled = true) {
  const own = useQueryScope()
  const scope = projectId ?? own
  const hostId = useHostScope()
  return useQuery({
    queryKey: hostScopedKey(hostId, [scope, 'config']),
    queryFn: ({ signal }) => getConfig({ signal, projectId: scope, hostId }),
    enabled,
  })
}

/** The worktree management panel (#483). Invalidated by the global event stream when a run
 *  finishes or is reclaimed, so the on-disk list and total stay live while the panel is open. */
export function useWorktrees() {
  return useQuery({
    queryKey: queryKeys.worktrees,
    queryFn: ({ signal }) => getWorktrees({ signal }),
  })
}

/**
 * `useWorktrees` for an EXPLICIT project scope (the Git section list). Shares
 * `queryKeys.worktrees`' entry for the project on screen, so the global stream's worktrees
 * invalidation keeps it live.
 */
export function useProjectWorktrees(scope: string) {
  return useQuery({
    queryKey: [scope, 'worktrees'] as const,
    queryFn: ({ signal }) => getWorktrees({ signal }, scope),
    // Existence must be current on every activation: an inactive project's run stream is
    // ignored, so a worktree deleted or recreated while another project was on screen would
    // otherwise be trusted for the default five minutes when the user comes back (A → B → A).
    // Zero staleness only refetches on mount, key change and focus — no polling.
    staleTime: 0,
  })
}

/** Explicit scope for shell consumers above ProjectScopeProvider, sharing the routed cache key. */
export function useProjectUiState(projectId: string, enabled = true) {
  const hostId = useHostScope()
  return useQuery({
    queryKey: hostScopedKey(hostId, [projectId, 'ui-state']),
    queryFn: ({ signal }) => getUiState({ signal, hostId }, projectId),
    // Cached state may come from an older server or predate validation. Keep the bag open.
    select: state => state.sidebarLimits === undefined ? state : { ...state, sidebarLimits: normalizeSidebarLimits(state.sidebarLimits) },
    enabled,
  })
}

export function useUiState(enabled = true, projectId?: string) {
  const scope = useQueryScope()
  return useProjectUiState(projectId ?? scope, enabled)
}

/** The selected project's Cockpit and Agents logins (Settings → GitHub login). */
export function useGithubLogin() {
  return useQuery({
    queryKey: queryKeys.githubLogin,
    queryFn: ({ signal }) => getGithubLogin({ signal }),
  })
}

/** Save the answer to a change of the logins. Issues, pull requests and checks are what the Cockpit login can see. An App
 *  that is added again or finished can make that login work, so the entry tells, not the request. */
function saveGithubLogins(queryClient: QueryClient, key: typeof queryKeys.githubLogin, result: GithubLoginResponse): void {
  const before = queryClient.getQueryData<GithubLoginResponse>(key)
  // The query client keeps the object of an entry that did not change.
  const after = queryClient.setQueryData<GithubLoginResponse>(key, result)
  if (after?.cockpit !== before?.cockpit) void queryClient.invalidateQueries({ queryKey: [key[0], 'github'] })
}

export function usePutGithubLogin() {
  const queryClient = useQueryClient()
  // The scope at render time: the check can end after a project switch.
  const key = queryKeys.githubLogin
  return useMutation({
    mutationKey: key,
    mutationFn: (body: SetGithubLoginInput) => putGithubLogin(body),
    onSuccess: result => saveGithubLogins(queryClient, key, result),
  })
}

/** Save a GitHub App with its key. The finished request goes at once, because it holds the key. */
export function useAddGithubApp() {
  const queryClient = useQueryClient()
  const key = queryKeys.githubLogin
  return useMutation({
    mutationKey: key,
    mutationFn: (app: { appId: number; privateKey: string }) => putGithubLogin(app),
    gcTime: 0,
    onSuccess: result => saveGithubLogins(queryClient, key, result),
  })
}

function useGithubAppChange(change: (appId: number) => Promise<GithubLoginResponse>) {
  const queryClient = useQueryClient()
  const key = queryKeys.githubLogin
  return useMutation({ mutationKey: key, mutationFn: change, onSuccess: result => saveGithubLogins(queryClient, key, result) })
}
export function useFinishGithubApp() { return useGithubAppChange(finishGithubApp) }
export function useDeleteGithubApp() { return useGithubAppChange(deleteGithubApp) }

/** The permissions of an App in the selected project, an error when it is not installed there. It asks GitHub when
 *  the list opens, or only on `refetch` when it is not `enabled`, and saves no answer. */
export function useGithubAppPermissions(appId: number, enabled = true) {
  return useQuery({
    enabled,
    queryKey: queryKeys.githubAppPermissions(appId),
    queryFn: ({ signal }) => getGithubAppPermissions(appId, { signal }),
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
  })
}

/** The owner of the project's repository, for the form of a new App. It asks GitHub when the form opens. */
export function useGithubAppOwner() {
  return useQuery({ queryKey: queryKeys.githubAppOwner, queryFn: ({ signal }) => getGithubAppOwner({ signal }), gcTime: 0, staleTime: Infinity, retry: false })
}

export function useStartGithubApp() {
  return useMutation({ mutationFn: (body: StartGithubAppInput) => startGithubApp(body), gcTime: 0 })
}

/** Exchange the code from GitHub. The finished request goes at once, because it holds the code. A failure can leave an unfinished App, so the list is read again. */
export function useFinishGithubAppRegistration() {
  const queryClient = useQueryClient()
  const key = queryKeys.githubLogin
  return useMutation({
    mutationKey: key,
    mutationFn: (body: FinishGithubAppRegistrationInput) => finishGithubAppRegistration(body),
    gcTime: 0,
    onSettled: () => queryClient.invalidateQueries({ queryKey: key, exact: true }),
  })
}

/** Whether a change of the logins runs. Each answer holds both logins, so an older one must not arrive after a newer one. */
export function useGithubLoginSaving(): boolean {
  return useIsMutating({ mutationKey: queryKeys.githubLogin, exact: true }) > 0
}

/** The selected project's agent-owned config files and precedence metadata. */
export function useAgentConfig() {
  return useQuery({
    queryKey: queryKeys.agentConfig,
    queryFn: ({ signal }) => getAgentConfig({ signal }),
  })
}

export function useAgentConfigFile(id: string | null) {
  return useQuery({
    queryKey: queryKeys.agentConfigFile(id ?? ''),
    queryFn: ({ signal }) => getAgentConfigFile(id as string, { signal }),
    enabled: id !== null,
  })
}

/** The selected project's `context.yaml` (Settings → Session context). */
export function useSessionContext() {
  return useQuery({
    queryKey: queryKeys.sessionContext,
    queryFn: ({ signal }) => getSessionContext({ signal }),
  })
}

/** The server's render of a draft: its problems and each block. Keeps the last answer while the next loads. */
export function useSessionContextPreview(content: string, role: SessionContextRole, sharedKey = '') {
  return useQuery({
    queryKey: queryKeys.sessionContextPreview(content, role, sharedKey),
    queryFn: ({ signal }) => postSessionContextPreview({ content, role }, { signal }),
    placeholderData: keepPreviousData,
    staleTime: 0,
    // Each edit asks again, and a refused draft (400) stays refused: show the failure at once.
    retry: false,
  })
}

export function usePutSessionContext() {
  const queryClient = useQueryClient()
  return useMutation({
    // The key is taken when the save starts, with the request: a save that ends after a project
    // switch writes only the project it started in.
    onMutate: () => ({ fileKey: queryKeys.sessionContext }),
    mutationFn: (body: SetSessionContextInput) => putSessionContext(body),
    onSuccess: (result, _body, context) => {
      if (context) queryClient.setQueryData(context.fileKey, result)
    },
  })
}

export function usePutAgentConfigFile(id: string) {
  const queryClient = useQueryClient()
  // Capture the scope at hook render time. A save may finish after the user has
  // switched projects; recomputing these getters in onSuccess would otherwise
  // write the previous project's response into the newly active cache.
  const listingKey = queryKeys.agentConfig
  const fileKey = queryKeys.agentConfigFile(id)
  return useMutation({
    mutationFn: (body: SetAgentConfigInput) => putAgentConfigFile(id, body),
    onSuccess: (result) => {
      queryClient.setQueryData(fileKey, result)
      void queryClient.invalidateQueries({ queryKey: listingKey })
    },
  })
}
