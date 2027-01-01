import { workspaceCapacitySchema, type WorkspaceCapacity } from '@open-mercato/cezar-api-client/contract/workspace'
import { defined } from '@open-mercato/cezar-api-client/contract/defined'
import {
  hostResponseSchema, removeHostResponseSchema, type CreateHostInput, type UpdateHostInput,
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
import { clientForHost, init, mainCez, unwrap, unwrapValidated, type ReadOptions } from './client-core'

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

export async function getCapacity(hostId: string | undefined, signal: AbortSignal): Promise<WorkspaceCapacity> {
  const workspace = hostId ? clientForHost(hostId).api.v1.workspace : mainCez.api.v1.workspace
  return unwrapValidated(await workspace.capacity.$get({}, init({ signal })), '/workspace/capacity', workspaceCapacitySchema)
}

const connections = mainCez.api.v1.hosts
const writeOptions = (revision?: string, timeoutMs = 30_000) => ({
  init: { signal: AbortSignal.timeout(timeoutMs) },
  headers: revision ? { 'If-Match': revision } : {},
})

export async function addMainHost(json: CreateHostInput) {
  return unwrapValidated(await connections.$post({ json }, writeOptions()), '/hosts', hostResponseSchema)
}

export async function updateMainHost(id: string, revision: string, json: UpdateHostInput) {
  const response = await connections[':id'].$patch({ param: { id }, json }, writeOptions(revision))
  return unwrapValidated(response, '/hosts/:id', hostResponseSchema)
}

export async function removeMainHost(id: string, revision: string) {
  const response = await connections[':id'].$delete({ param: { id } }, writeOptions(revision))
  return unwrapValidated(response, '/hosts/:id', removeHostResponseSchema)
}

export async function retryMainHost(id: string, revision: string) {
  // Only bound the browser wait. The supervisor can still finish SSH setup.
  const response = await connections[':id'].retry.$post({ param: { id } }, writeOptions(revision, 6000))
  return unwrapValidated(response, '/hosts/:id/retry', hostResponseSchema)
}
