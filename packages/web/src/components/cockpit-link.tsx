import type { ComponentPropsWithRef } from 'react'
import { Link as RouterLink } from 'react-router'
import { useActiveProjectId } from '@/lib/project-router'
import { isHostPrefixed } from '@/lib/host-context'
import { cockpitRouteHref } from '@/lib/cockpit-route'

type PageProps = Omit<ComponentPropsWithRef<'a'>, 'href'> & { to: string }

export function CockpitLink({ to, external, workspace, ...props }: PageProps & {
  external?: boolean | undefined
  workspace?: boolean
}) {
  if (external) return <a {...props} href={cockpitRouteHref(to)} target="_blank" rel="noopener noreferrer" />
  if (workspace && isHostPrefixed() && (to === '/hosts' || to.startsWith('/hosts#'))) return <a {...props} href={to} />
  return workspace ? <RouterLink {...props} to={to} /> : <ProjectPageLink {...props} to={to} />
}

function ProjectPageLink({ to, ...props }: PageProps) {
  // Project navigation and task-line targets are always flat, even when they start with /p/.
  const projectId = useActiveProjectId()
  const path = projectId === null ? to : `/p/${encodeURIComponent(projectId)}${to}`
  return <RouterLink {...props} to={path} />
}
