import { createContext, useContext } from 'react'
import type { HostSummary } from '@open-mercato/cezar-api-client'
import { hostPackagesResponseSchema } from '@open-mercato/cezar-api-client/contract/hosts'
import { pluginOperationSchema, pluginsInstalledResponseSchema, type PluginOperationRequest } from '@open-mercato/cezar-api-client/contract/plugin-management'
import { init, mainCez, unwrapValidated } from './client-core'

/** A panel never derives its target from the current project or URL. Null is reserved for Settings. */
export interface PackageTarget {
  host: HostSummary
  name: string
  version: string | undefined
  generation: string
  key: readonly string[]
  refresh: () => void
  submitted: () => void
  refused: (error: Error) => void
}
export const PackageContext = createContext<PackageTarget | null>(null)
export const usePackageTarget = () => useContext(PackageContext)
export const packages = mainCez.api.v1.hosts[':id'].packages
export const sharedHome = 'Servers that share this Squawk home share its installed plugins.'

function connection({ revision, connectionId }: HostSummary) {
  if (!revision || !connectionId) throw new Error('Check the host connection again.')
  return { revision, connectionId }
}

export function remoteBinding({ host, generation }: PackageTarget) {
  return { param: { id: host.id }, query: { ...connection(host), generation } }
}

export function mainOptions(generation?: string, signal?: AbortSignal) {
  const headers = { 'x-hsq-package-main': '1', ...(generation ? { 'x-hsq-package-generation': generation } : {}) }
  return { ...init({ signal }), headers }
}

export async function readPackages(host: HostSummary, generation: string | undefined, signal: AbortSignal) {
  if (host.id === 'local') {
    const response = await mainCez.api.v1.plugins.installed.$get({}, mainOptions(generation, signal))
    const data = await unwrapValidated(response, '/plugins/installed', pluginsInstalledResponseSchema)
    const current = response.headers.get('x-hsq-package-generation')
    if (!current || (generation && current !== generation)) throw new Error('Check this server again.')
    return { ...data, target: { generation: current, settingsAdmin: true, port: null } }
  }
  const query = { ...connection(host), ...(generation ? { generation } : {}) }
  const response = await packages.installed.$get({ param: { id: host.id }, query }, init({ signal }))
  const data = await unwrapValidated(response, '/packages/installed', hostPackagesResponseSchema)
  if (generation && data.target.generation !== generation) throw new Error('Check the host again.')
  return data
}

export async function readOperation(target: PackageTarget, signal: AbortSignal) {
  const response = target.host.id === 'local'
    ? await mainCez.api.v1.plugins.operations.current.$get({}, mainOptions(target.generation, signal))
    : await packages.operations.current.$get(remoteBinding(target), init({ signal }))
  return unwrapValidated(response, '/packages/operations/current', pluginOperationSchema.nullable())
}

export async function startOperation(target: PackageTarget, request: PluginOperationRequest) {
  const { host, generation } = target
  const response = host.id === 'local'
    ? await mainCez.api.v1.plugins.operations.$post({ json: { generation, request } }, mainOptions(generation))
    : await packages.operations.$post({ param: { id: host.id }, json: { ...connection(host), generation, request } })
  return unwrapValidated(response, '/packages/operations', pluginOperationSchema)
}
