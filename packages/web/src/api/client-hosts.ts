import { defined } from '@open-mercato/cezar-api-client/contract/defined'
import {
  hostsListResponseSchema,
  hostsProjectsResponseSchema,
  hostsRunsIndexResponseSchema,
  hostsRunsSearchResponseSchema,
  hostsSignalsResponseSchema,
} from '@open-mercato/cezar-api-client/contract/hosts'
import type {
  HealthResponse,
  HostsListResponse,
  HostsProjectsResponse,
  HostsRunsIndexResponse,
  HostsRunsSearchResponse,
  HostsSignalsResponse,
  SetWorkspaceUiStateInput,
  WorkspaceUiState,
} from '@open-mercato/cezar-api-client'
import { init, mainCez, unwrap, unwrapValidated, type ReadOptions } from './client-core'

/**
 * Main-server API calls that always address the cockpit's main server regardless of any active
 * `/h/<hostId>` prefix (spec § Architecture 4, hearsay-tools/squawk#4540).
 */

export async function getMainHealth(opts?: ReadOptions): Promise<HealthResponse> {
  return unwrap(
    await mainCez.api.v1.health.$get({}, init(opts)),
    '/health',
  )
}

export async function getMainHosts(opts?: ReadOptions): Promise<HostsListResponse> {
  return unwrapValidated(
    await mainCez.api.v1.hosts.$get({}, init(opts)),
    '/hosts',
    hostsListResponseSchema,
  )
}

export async function getMainHostsProjects(opts?: ReadOptions): Promise<HostsProjectsResponse> {
  return unwrapValidated(
    await mainCez.api.v1.hosts.projects.$get({}, init(opts)),
    '/hosts/projects',
    hostsProjectsResponseSchema,
  )
}

export async function getMainHostsSignals(opts?: ReadOptions): Promise<HostsSignalsResponse> {
  return unwrapValidated(
    await mainCez.api.v1.hosts.signals.$get({}, init(opts)),
    '/hosts/signals',
    hostsSignalsResponseSchema,
  )
}

export async function getMainHostsRunsIndex(
  opts?: ReadOptions & { hostId?: string | undefined },
): Promise<HostsRunsIndexResponse> {
  return unwrapValidated(
    await mainCez.api.v1.hosts['runs-index'].$get(
      { query: opts?.hostId ? { hostId: opts.hostId } : {} },
      init(opts),
    ),
    '/hosts/runs-index',
    hostsRunsIndexResponseSchema,
  )
}

export async function searchMainHostsRuns(
  q: string,
  opts?: ReadOptions & { limit?: number | undefined },
): Promise<HostsRunsSearchResponse> {
  return unwrapValidated(
    await mainCez.api.v1.hosts['runs-search'].$get(
      { query: { q, ...(opts?.limit !== undefined ? { limit: opts.limit } : {}) } },
      init(opts),
    ),
    '/hosts/runs-search',
    hostsRunsSearchResponseSchema,
  )
}

export async function getMainWorkspaceUiState(opts?: ReadOptions): Promise<WorkspaceUiState> {
  return unwrap(
    await mainCez.api.v1.workspace['ui-state'].$get({}, init(opts)),
    '/workspace/ui-state',
  )
}

export async function putMainWorkspaceUiState(
  patch: SetWorkspaceUiStateInput,
  opts: { keepalive?: boolean | undefined } = {},
): Promise<WorkspaceUiState> {
  return unwrap(
    await mainCez.api.v1.workspace['ui-state'].$put(
      { json: patch },
      { init: { ...defined({ keepalive: opts.keepalive }) } },
    ),
    '/workspace/ui-state',
  )
}
