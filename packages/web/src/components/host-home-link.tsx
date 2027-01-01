import type { ComponentPropsWithRef } from 'react'
import { Link as RouterLink } from 'react-router'

import type { HostState } from '@open-mercato/cezar-api-client'
import { hostHomeHref } from '@/lib/host-context'

/** The link to a server's home, around its header in a list of hosts. `hostId` null is This server.
 *  Another server is a full page load, so only the open one is a router link. */
export function HostHomeLink({ hostId, state, active, connected, ...props }: Omit<ComponentPropsWithRef<'a'>, 'href'> & {
  hostId: string | null
  state: HostState | undefined
  active: boolean
  connected: boolean
}) {
  const shared = { ...props, 'data-host-id': hostId ?? 'local', 'data-host-state': state }
  const to = hostId === null && connected ? '/needs-you?scope=local' : '/'
  return active ? <RouterLink to={to} {...shared} /> : <a href={hostId === null ? to : hostHomeHref(hostId)} {...shared} />
}
