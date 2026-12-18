import { useQuery } from '@tanstack/react-query'
import { cockpitNewTaskOptionsSchema } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { getActiveHostId } from '@/lib/host-context'
import { clientForHost, init, unwrapValidated } from './client-core'
import { useProjectScope } from './project-scope-context'

/** Bind the fetch and the cache to the same host and project even across a Run on change. */
export function useNewTaskOptions(urlProjectId: string | undefined) {
  const hostId = getActiveHostId()
  const scope = useProjectScope()
  const projectId = urlProjectId ?? scope.projectId ?? 'default'
  const query = useQuery({
    queryKey: [projectId, 'new-task-options', hostId],
    queryFn: async ({ signal }) => unwrapValidated(
      await clientForHost(hostId ?? undefined).api.v1.p[':projectId'].cockpit['new-task-options'].$get(
        { param: { projectId } }, init({ signal }),
      ),
      '/cockpit/new-task-options', cockpitNewTaskOptionsSchema,
    ),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  })
  return { hostId, projectId, options: query.isSuccess ? query.data : [] }
}
