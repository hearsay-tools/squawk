import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { PermissionDecision } from '@open-mercato/cezar-api-client'
import { projectCacheScopes } from './project-cache'
import { decidePermission } from './client'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'

/** Decisions never retry automatically or fall back to a chat message/continuation. */
export function usePermissionDecision(runId: string, projectId = queryScope()) {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (decision: PermissionDecision) => decidePermission(runId, decision, projectId),
    retry: false,
    networkMode: 'always',
    onSettled: () => {
      for (const scope of projectCacheScopes(queryClient, projectId)) {
        void queryClient.invalidateQueries({ queryKey: [scope, 'runs'] })
      }
    },
  })
}
