import { useQuery, useQueryClient } from '@tanstack/react-query'
import { cockpitNewTaskOptionsSchema } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { getActiveHostId } from '@/lib/host-context'
import { clientForHost, init, unwrapValidated } from './client-core'
import { useProjectScope } from './project-scope-context'

/** Bind the fetch and the cache to the same host and project even across a Run on change. */
export function useNewTaskOptions(urlProjectId: string | undefined) {
  const scope = useProjectScope()
  const documentHost = getActiveHostId()
  const hostId = scope.hostId ?? documentHost
  // An in-place remote form belongs to its scope, not the project in the page URL.
  const projectId = scope.hostId === undefined && urlProjectId !== undefined ? urlProjectId : scope.projectId ?? 'default'
  const client = useQueryClient()
  const queryKey = [projectId, 'new-task-options', hostId]
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => unwrapValidated(
      await clientForHost(hostId ?? undefined).api.v1.p[':projectId'].cockpit['new-task-options'].$get(
        { param: { projectId } }, init({ signal }),
      ),
      '/cockpit/new-task-options', cockpitNewTaskOptionsSchema,
    ),
    retry: false,
    staleTime: 0,
  })
  const ready = query.isSuccess && query.fetchStatus === 'idle'
  const errored = query.isError
  // Invalidation can land between render and a keyboard submit, before React sees the change.
  const confirmed = () => {
    const state = client.getQueryState(queryKey)
    return ready && state?.status === 'success' && !state.isInvalidated && state.fetchStatus === 'idle'
      && state.data === query.data && documentHost === getActiveHostId()
  }
  return {
    hostId,
    projectId,
    // Keep the last settled options while revalidating so plugin rows do not flicker in and out.
    options: errored ? [] : query.data ?? [],
    ready,
    errored,
    confirmed,
    failed: errored && query.fetchStatus === 'idle',
    retry: () => void query.refetch(),
  }
}
