import { useMutation, useQueryClient } from '@tanstack/react-query'
import type { CockpitTaskAction } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { toast } from '@/components/ui/toaster'
import { clientForHost, unwrap } from './client-core'
import { queryKeys } from './query-keys'

type RequestAction = Extract<CockpitTaskAction['action'], { kind: 'request' }>

export function useTaskActionRequest(id: string) {
  const client = useQueryClient()
  const runs = queryKeys.runs.all
  const [projectId, , , , host] = queryKeys.runs.cockpitItems(id)
  return useMutation({
    retry: false,
    mutationFn: async ({ actionId, providerId, payload }: RequestAction) => {
      const route = clientForHost(host ?? undefined).api.v1.p[':projectId'].runs[':id']['cockpit-actions'][':actionId']
      return unwrap(await route.$post({
        param: { projectId, id: encodeURIComponent(id), actionId }, json: { providerId, payload },
      }), `/runs/${id}/cockpit-actions/${actionId}`)
    },
    onSuccess: (_, action) => {
      if (action.successToast) toast(action.successToast)
      // The captured project prefix covers list, detail and cockpit-items in one refresh.
      return client.invalidateQueries({ queryKey: runs })
    },
    onError: (error: Error) => toast(error.message, { tone: 'danger' }),
  })
}
