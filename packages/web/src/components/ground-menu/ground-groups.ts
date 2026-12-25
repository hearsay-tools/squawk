import type { NavItem } from '@/components/nav-items'
import { shellRoute } from '@/lib/app-shell-route'
import { isStation } from '@/lib/station-model'

export interface GroundGroup {
  scope: 'project' | 'workspace'
  label: string
  items: readonly NavItem[]
  /** The item that owns the open page. */
  current: NavItem | null
}

/**
 * Every navigation item that is not a station, in the group of its scope and the order of its
 * navigation (`.ai/specs/2026-12-18-four-stations-shell.md` §5). All projects has no project
 * pages, so `project` null gives the workspace group only.
 */
export function groundGroups({ project, projectItems, workspaceItems, pathname }: {
  project: { name: string } | null
  /** `visibleNavItems(…)` of the open project. */
  projectItems: readonly NavItem[]
  /** `workspaceNavItems(…)`. */
  workspaceItems: readonly NavItem[]
  pathname: string
}): GroundGroup[] {
  const inProject = shellRoute(pathname, '', false).currentProjectId !== null
  const group = (scope: GroundGroup['scope'], label: string, navigation: readonly NavItem[]): GroundGroup => {
    const items = navigation.filter((item) => !isStation(item))
    const { current } = shellRoute(pathname, '', false, navigation)
    const owns = (scope === 'project') === inProject && current !== null && items.includes(current)
    return { scope, label, items, current: owns ? current : null }
  }
  return [
    ...(project ? [group('project', project.name, projectItems)] : []),
    group('workspace', 'Workspace', workspaceItems),
  ].filter(({ items }) => items.length > 0)
}
