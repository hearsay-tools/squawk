import type { ComponentPropsWithRef } from 'react'
import { Link as RouterLink } from 'react-router'
import { Link } from '@/lib/project-router'
import { cockpitRouteHref } from '@/lib/cockpit-route'

export function CockpitLink({ to, external, workspace, ...props }: Omit<ComponentPropsWithRef<'a'>, 'href'> & {
  to: string
  external?: boolean | undefined
  workspace?: boolean
}) {
  if (external) return <a {...props} href={cockpitRouteHref(to)} target="_blank" rel="noopener noreferrer" />
  return workspace ? <RouterLink {...props} to={to} /> : <Link {...props} ref={props.ref ?? null} to={to} />
}
