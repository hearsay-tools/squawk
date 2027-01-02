import { updateGuidanceSchema, type UpdateGuidanceRequest } from '@open-mercato/cezar-api-client/contract/update-guidance'
import { mainCez, unwrapValidated } from './client-core'

/** Never cache, retry or send a continuation through the selected project's host. */
export async function requestUpdateGuidance(json: UpdateGuidanceRequest, signal: AbortSignal) {
  const response = await mainCez.api.v1['update-guidance'].$post({ json }, {
    headers: { 'x-hsq-direct': '1' }, init: { signal, cache: 'no-store', redirect: 'error' },
  })
  return unwrapValidated(response, '/update-guidance', updateGuidanceSchema)
}
