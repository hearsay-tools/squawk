import type { KitRequestOptions } from './public'
import { ApiError, errorFor, fetchOrThrow, parseJson } from '@/api/client-core'
import { getApiBaseUrl, queryScope } from '@open-mercato/cezar-api-client/utils/project-scope'

export type { KitRequestOptions }

/** Build a scoped API URL for a plugin-owned route. */
export function pluginApiUrl(path: string, scope: 'project' | 'workspace' = 'project', query?: Record<string, string | undefined>): string {
  const base = getApiBaseUrl()
  const prefix = scope === 'workspace' ? `${base}/api/v1` : `${base}/api/v1/p/${encodeURIComponent(queryScope())}`
  const qs = new URLSearchParams()
  if (query) {
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined) qs.set(k, v)
    }
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : ''
  return `${prefix}${path}${suffix}`
}

export const pluginTransport = { request: fetchOrThrow }

/** Call a plugin-owned JSON endpoint and unwrap responses into the cockpit's `ApiError` contract. */
export async function pluginApiRequest<T>(path: string, opts: KitRequestOptions = {}): Promise<T> {
  const url = pluginApiUrl(path, opts.scope ?? 'project', opts.query)
  const headers: Record<string, string> = {}
  let body: string | undefined
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = JSON.stringify(opts.body)
  }
  const res = await pluginTransport.request(url, {
    method: opts.method ?? 'GET',
    headers,
    body: body ?? null,
    signal: opts.signal ?? null,
  })
  if (res.status === 204) return undefined as T
  if (!res.ok) throw errorFor(res.status, res.statusText, await res.text())
  const parsed = parseJson(await res.text())
  if (parsed === undefined) throw new ApiError(res.status, `The plugin endpoint ${path} returned a non-JSON body`)
  return parsed as T
}
