import { ActivityIcon } from 'lucide-react'
import { Link, NavLink, useLocation } from 'react-router'
import {
  SIDEBAR_LIST_BODY_CLASS, SIDEBAR_LIST_GROUP_CLASS, SIDEBAR_LIST_GROUP_LABEL_CLASS, SIDEBAR_LIST_ICON_CLASS, SIDEBAR_LIST_ROW_CLASS, SIDEBAR_LIST_ROW_HOVER_CLASS, SIDEBAR_SELECTED_CLASS,
} from '@/components/nav-row-styles'
import { LayersIcon, SettingsIcon, WrenchIcon } from '@/components/design-icons'
import { useActivityAvailability } from '@/lib/capabilities'
import { cn } from '@/lib/utils'
import { visibleSettingsSections, type SettingsScope } from './registry'

/** The workspace pages, with the labels and icons of the Workspace sidebar on `/tasks`. */
const WORKSPACE_LINKS = [
  { to: '/tasks', label: 'All tasks', icon: LayersIcon },
  { to: '/activity', label: 'All activity', icon: ActivityIcon },
  { to: '/tools', label: 'Tools', icon: WrenchIcon },
] as const

/**
 * Desktop view navigation; mobile keeps its section disclosure and index cards.
 *
 * Board "Screen · Settings view, sections": the body is the two groups and nothing else — no
 * "Settings" heading (the view tab above already says it). 12px body padding, 12px between
 * groups (the second group adds 6px of its own), rows and labels as the shared list styles.
 *
 * Deviation from the board, by owner request: the project group leads with a "General" row for
 * the project index (`ProjectGeneral`), which was otherwise reachable only through the Settings
 * tab. The global group has no such row because the global area has no index page.
 *
 * A global settings page sits under the `Workspace / All projects` header, so it shows no project
 * group; a Workspace group follows the global one instead (hearsay-tools/squawk#5163).
 */
export function SettingsSidebar({ projectId, projectName }: {
  projectId: string | null
  projectName: string | null
}) {
  const { pathname } = useLocation()
  // A global settings page shows only the global group; a project page keeps "This project" first.
  const onGlobal = /^\/settings\/global(?:\/|$)/.test(pathname)
  const scopes: readonly SettingsScope[] = projectId === null || onGlobal ? ['global'] : ['project', 'global']
  return (
    <div data-slot="settings-sidebar" className={SIDEBAR_LIST_BODY_CLASS}>
      {scopes.map((scope: SettingsScope) => {
        const label = scope === 'project' ? `This project${projectName ? ` · ${projectName}` : ''}` : 'Global · every project'
        const root = scope === 'project' && projectId !== null ? `/p/${encodeURIComponent(projectId)}/settings` : '/settings/global'
        const sections = visibleSettingsSections(scope).map((section) => ({ id: section.id, title: section.title, icon: section.icon, to: `${root}/${section.id}` }))
        const entries = scope === 'project' ? [{ id: 'general', title: 'General', icon: SettingsIcon, to: root }, ...sections] : sections
        return (
          <nav key={scope} aria-label={label} data-slot="settings-nav" data-scope={scope} className={cn('flex flex-col gap-px', scope !== scopes[0] && 'pt-[6px]')}>
            <h3 title={label} className={SIDEBAR_LIST_GROUP_LABEL_CLASS}>{label}</h3>
            {entries.map(({ id, title, icon: Icon, to }) => (
              <NavLink
                key={id}
                to={to}
                end
                data-section={id}
                className={({ isActive }) => cn(SIDEBAR_LIST_ROW_CLASS, SIDEBAR_LIST_ROW_HOVER_CLASS, isActive && SIDEBAR_SELECTED_CLASS)}
              >
                <Icon aria-hidden="true" className={SIDEBAR_LIST_ICON_CLASS} />
                <span className="truncate">{title}</span>
              </NavLink>
            ))}
          </nav>
        )
      })}
      {scopes.includes('project') ? null : <SettingsWorkspaceNav />}
    </div>
  )
}

/** Links back to the workspace pages, below a hairline divider. */
function SettingsWorkspaceNav() {
  // All activity leaves once health says the Activity feature is absent (hearsay-tools/squawk#5313).
  const activityAbsent = useActivityAvailability() === 'absent'
  const links = activityAbsent ? WORKSPACE_LINKS.filter(({ to }) => to !== '/activity') : WORKSPACE_LINKS
  return (
    <nav aria-label="Workspace" data-slot="settings-workspace-nav" className={cn(SIDEBAR_LIST_GROUP_CLASS, 'mt-[6px] border-t border-border pt-[12px]')}>
      <h3 className={SIDEBAR_LIST_GROUP_LABEL_CLASS}>Workspace</h3>
      {links.map(({ to, label, icon: Icon }) => (
        <Link key={to} to={to} className={cn(SIDEBAR_LIST_ROW_CLASS, SIDEBAR_LIST_ROW_HOVER_CLASS)}>
          <Icon aria-hidden="true" className={SIDEBAR_LIST_ICON_CLASS} />
          <span className="truncate">{label}</span>
        </Link>
      ))}
    </nav>
  )
}
