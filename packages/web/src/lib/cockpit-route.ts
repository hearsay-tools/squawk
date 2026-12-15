import { getApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'

/** A registered literal handler already has its API version. Only the host gateway is missing. */
export function cockpitRouteHref(path: string): string {
  return `${getApiBaseUrl()}${path}`
}
