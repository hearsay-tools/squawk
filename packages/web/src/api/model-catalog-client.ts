import { DEFAULT_AGENT_ACCOUNT_ID } from '@open-mercato/cezar-api-client/contract/agent-profiles'
import type { ModelDiscoveryRunner, RunnerModelCatalogResponse } from '@open-mercato/cezar-api-client'
import { clientForHost, init, unwrap, type ReadOptions } from './client-core'

/**
 * Host-local model catalog, separated by the optional selected account. With `projectId`, the
 * catalog of that project: a runner applies its project's own config. Without it, the catalog a
 * neutral directory gives.
 */
export async function getRunnerModels(
  runner: ModelDiscoveryRunner,
  opts?: ReadOptions,
  profileId?: string | null,
  projectId?: string | null,
): Promise<RunnerModelCatalogResponse> {
  return unwrap(await clientForHost(opts?.hostId).api.v1.models.$get({ query: {
    runner,
    ...(profileId && profileId !== DEFAULT_AGENT_ACCOUNT_ID ? { profileId } : {}),
    ...(projectId ? { projectId } : {}),
  } }, init(opts)), '/models')
}
