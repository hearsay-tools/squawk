import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { PermissionDecision } from '@open-mercato/cezar-api-client'
import { projectCacheScopes } from './project-cache'
import { decidePermission } from './client'
import { useHostScope } from './project-scope-context'
import { remoteWrite } from './query-keys'
import { runAddress } from './run-address'
import { useRunCacheWriter } from './use-run-cache-writer'
import { queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'

/** Decisions never retry automatically or fall back to a chat message/continuation. */
export function usePermissionDecision(runId: string, projectId = queryScope()) {
  const queryClient = useQueryClient()
  const writer = useRunCacheWriter()
  const hostId = useHostScope()
  const address = runAddress(runId, { projectId, hostId })
  return useMutation({
    ...remoteWrite(address),
    mutationFn: (decision: PermissionDecision) => decidePermission(address, decision),
    retry: false,
    networkMode: 'always',
    onSettled: () => {
      if (hostId !== undefined) {
        void writer.invalidateAfter('send', address)
        return
      }
      for (const scope of projectCacheScopes(queryClient, projectId)) {
        void queryClient.invalidateQueries({ queryKey: [scope, 'runs'] })
      }
    },
  })
}
