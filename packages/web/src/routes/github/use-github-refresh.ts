import { useMutation, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import type { GithubData } from '@open-mercato/cezar-api-client'

import { getGithub } from '@/api/client'
import { queryKeys } from '@/api/queries'
import type { GithubPageParam } from '@/api/github-pages'
import { toast } from '@/components/ui/toaster'

import { GITHUB_PAGE_SIZE } from './github-sidebar-model'
import { refetchExactItem, type ExactTarget } from './use-github-selection'

/** Refresh the first page and its mounted readers. Both an expanded row and a
 * detail page mount a comments query, including when there is no number in the URL. */
export function useGithubRefresh() {
  const client = useQueryClient()
  return useMutation({
    mutationFn: async (exact: ExactTarget | null) => {
      const key = queryKeys.githubPages(GITHUB_PAGE_SIZE)
      // A closed issue or merged PR can recover independently of the open list.
      void refetchExactItem(client, exact)
      const data = await getGithub({ refresh: true, limit: GITHUB_PAGE_SIZE })
      if (key[0] !== queryKeys.githubPages(GITHUB_PAGE_SIZE)[0]) return
      // Discard pages cut against old cursors, including any still in flight.
      await client.cancelQueries({ queryKey: key, exact: true })
      client.setQueryData<InfiniteData<GithubData, GithubPageParam>>(key, { pages: [data], pageParams: [{}] })

      // The server evicts these on list refresh. Mounted readers send refresh=1
      // even on a list fallback. Cancel pending initial reads before invalidation.
      const dependent = {
        queryKey: key.slice(0, 2),
        predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
          ['comments', 'comment-counts', 'checks', 'search'].includes(String(queryKey[2])),
      }
      client.removeQueries({ ...dependent, type: 'inactive' })
      await client.cancelQueries(dependent)
      void client.invalidateQueries({ ...dependent, type: 'active' })
    },
    onError: (error) => toast(error.message, { tone: 'danger' }),
  })
}
