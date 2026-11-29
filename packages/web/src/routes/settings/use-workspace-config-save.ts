import { useMutation, useQueryClient } from '@tanstack/react-query'

import { putWorkspaceConfig } from '@/api/client'
import { workspaceQueryKeys } from '@/api/queries'
import type { SetWorkspaceConfigInput } from '@open-mercato/cezar-api-client'
import { toast } from '@/components/ui/toaster'

/** One partial write of the workspace config: the merged answer lands in the config query, and a
 *  refusal shows the server's own words as a danger toast. */
export function useWorkspaceConfigSave() {
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (patch: SetWorkspaceConfigInput) => putWorkspaceConfig(patch),
    onSuccess: (result) => queryClient.setQueryData(workspaceQueryKeys.config, result),
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })
}
