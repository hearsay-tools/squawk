import type { ApiRun } from '@open-mercato/cezar-api-client'
import { apiRunSchema } from '@open-mercato/cezar-api-client/contract/runs'
import { ApiError, getRun } from '@/api/client'
import type { RunAddress } from '@/api/run-address'

/** Start after the edit, never join an older detail query. Only an explicit missing
 * task means gone. Unreadable records also return 404, and prove nothing. */
export async function freshDecisionRun(address: RunAddress): Promise<ApiRun | null | undefined> {
  try {
    const parsed = apiRunSchema.safeParse(await getRun(address))
    return parsed.success && parsed.data.id === address.runId ? parsed.data : undefined
  } catch (error) {
    return error instanceof ApiError && error.status === 404 && error.message === 'not found' ? null : undefined
  }
}
