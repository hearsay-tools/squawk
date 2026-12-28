import { useMutation, useQueryClient, type InfiniteData } from '@tanstack/react-query'
import type { GithubData } from '@open-mercato/cezar-api-client'

import { getGithub } from '@/api/client'
import { queryKeys, refreshGithubReaders } from '@/api/queries'
import type { GithubPageParam } from '@/api/github-pages'
import { toast } from '@/components/ui/toaster'

import { GITHUB_PAGE_SIZE } from './github-sidebar-model'
import { refetchExactItem, type ExactTarget } from './use-github-selection'

/** Refresh the first page and its mounted readers. Only the detail mounts a comments query. */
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

      // A list refresh does not evict reference status. Ask the mounted batches for a
      // fresh read too, after cancelling any initial reads that could overwrite it.
      const dependent = {
        queryKey: key.slice(0, 2),
        predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
          ['comments', 'comment-counts', 'checks', 'search', 'ref-status'].includes(String(queryKey[2])),
      }
      client.removeQueries({ ...dependent, type: 'inactive' })
      await client.cancelQueries(dependent)
      void refreshGithubReaders(client, dependent)
    },
    onError: (error) => toast(error.message, { tone: 'danger' }),
  })
}
