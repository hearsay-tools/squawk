import { useIsMutating, useMutation, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useState } from 'react'

import { createRepoBranch, pullRepo, putConfig } from '@/api/client'
import type { HealthResponse, RepoInfo, RepoPullConfirmation, RepoResponse } from '@open-mercato/cezar-api-client'
import { workspaceQueryKeys } from '@/api/queries'
import { toast } from '@/components/ui/toaster'

/**
 * Patch the cached workspace health snapshot after a branch switch, only when health describes
 * this project scope. Health always describes the boot project (`bootProject`, also reached via
 * the `'default'` alias), and hosted mode trims `health.repo.root` to a basename, so matching on
 * project scope works in both local and hosted mode without comparing absolute host paths.
 */
export function patchHealthRepoBranch(
  current: HealthResponse | undefined,
  scope: string,
  branch: string,
): HealthResponse | undefined {
  if (!current?.repo) return current
  if (current.bootProject === null || (scope !== 'default' && scope !== current.bootProject)) return current
  return { ...current, repo: { ...current.repo, branch } }
}

/** Every read a branch switch or pull changes for project `scope`. The project registry carries
 *  each project's checked-out branch too (the sidebar project header reads it there). */
function refreshCheckout(queryClient: QueryClient, scope: string) {
  return Promise.all([
    queryClient.invalidateQueries({ queryKey: [scope, 'repo'] }),
    queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.health }),
    queryClient.invalidateQueries({ queryKey: workspaceQueryKeys.projects }),
  ])
}

/**
 * `POST /repo/branch` for project `scope`: switch to a branch, or create it from the checkout and
 * switch to it. A success toasts and refreshes the checkout; `onError` shows a refusal, or the
 * caller shows it per call.
 */
/** Every switch or create of one project's checkout shares this key, wherever it was started. */
const switchKey = (scope: string) => [scope, 'repo-branch-switch'] as const

/** True while any switch or create of this project's checkout runs: the Switch rows, the checkout
 *  block and the New branch dialog wait for one another, so a create always starts from the branch
 *  the dialog shows. */
export function useSwitchPending(scope: string): boolean {
  return useIsMutating({ mutationKey: switchKey(scope) }) > 0
}

export function useSwitchBranch(scope: string, onError?: (error: Error) => void) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationKey: switchKey(scope),
    mutationFn: (name: string) => createRepoBranch({ name }, scope),
    onSuccess: async (result) => {
      toast(result.created ? `Created and switched to ${result.branch}` : `Switched to ${result.branch}`)
      // Refresh the rest of both payloads first, then keep the mutation's authoritative checkout
      // even if a read races and briefly returns the previous HEAD.
      await refreshCheckout(queryClient, scope)
      queryClient.setQueryData<RepoResponse>([scope, 'repo'], (current) =>
        current?.info ? { ...current, info: { ...current.info, branch: result.branch } } : current,
      )
      // Health is workspace-level, so only patch it when it describes this project.
      queryClient.setQueryData<HealthResponse>(workspaceQueryKeys.health, (current) =>
        patchHealthRepoBranch(current, scope, result.branch),
      )
    },
    ...(onError ? { onError } : {}),
  })
}

/**
 * The checkout block's three actions (issue 06 §3): pull the checked-out branch (`POST
 * /repo/pull`, with its risk confirmation), switch or create a branch (`POST /repo/branch`) and
 * pick the agents' base branch (`PUT /config`). `scope` is EXPLICIT, the way the rest of the Git
 * sidebar reads its data: the sidebar renders above the `ProjectScopeProvider`, and a pull can
 * outlive navigation to another project, so every request and every refresh names the project
 * the block was drawn for.
 */
export function useGitCheckout(scope: string, info: RepoInfo) {
  const queryClient = useQueryClient()
  const repoKey = [scope, 'repo'] as const
  const [confirmation, setConfirmation] = useState<RepoPullConfirmation | null>(null)
  const onError = (error: Error) => toast(error.message, { tone: 'danger' })

  const refresh = () => refreshCheckout(queryClient, scope)

  const pullMutation = useMutation({
    mutationFn: (input: { branch: string; confirm?: true }) => pullRepo(input, scope),
  })

  const pull = async (confirm = false) => {
    const branch = confirmation?.branch ?? info.branch
    try {
      const result = await pullMutation.mutateAsync(confirm ? { branch, confirm: true } : { branch })
      if ('risks' in result) {
        setConfirmation(result)
        return
      }
      setConfirmation(null)
      toast(result.summary)
      await refresh()
    } catch (error) {
      setConfirmation(null)
      toast(error instanceof Error ? error.message : String(error), { tone: 'danger' })
      // A refused pull can still have moved something; read the checkout again either way.
      await refresh()
    }
  }

  const switchBranch = useSwitchBranch(scope, onError)
  const switching = useSwitchPending(scope)

  const setBase = useMutation({
    mutationFn: (baseBranch: string | null) => putConfig({ baseBranch }, scope),
    onSuccess: (result) => {
      toast(result.baseBranch ? `New tasks now start from ${result.baseBranch}` : 'New tasks now start from the checked-out branch')
      void queryClient.invalidateQueries({ queryKey: repoKey })
      void queryClient.invalidateQueries({ queryKey: [scope, 'config'] })
    },
    onError,
  })

  return {
    switching,
    hasRemote: Boolean(info.remote),
    pull,
    pulling: pullMutation.isPending,
    confirmation,
    dismissConfirmation: () => {
      if (!pullMutation.isPending) setConfirmation(null)
    },
    switchBranch,
    setBase,
  }
}
