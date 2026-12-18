import { useContext } from 'react'
import { WorkspaceNavCountsContext } from '@/components/shell-contexts'
import { NavCount } from '@/components/nav-count'
import { useLocation } from 'react-router'
import { CockpitLink } from './cockpit-link'
import { activeNavPath, workspaceNavItems, type Navigation } from './nav-items'
import {
  SIDEBAR_LIST_BODY_CLASS,
  SIDEBAR_LIST_GROUP_CLASS,
  SIDEBAR_LIST_GROUP_LABEL_CLASS,
  SIDEBAR_LIST_ICON_CLASS,
  SIDEBAR_LIST_ROW_CLASS,
  SIDEBAR_LIST_ROW_HOVER_CLASS,
  SIDEBAR_SELECTED_CLASS,
} from '@/components/nav-row-styles'
import { cn } from '@/lib/utils'

/**
 * The desktop sidebar body on a global route (hearsay-tools/squawk#4913). The header there says
 * `Workspace / All projects`, so the body lists the workspace pages instead of one project's tasks.
 * The links are plain router links: they must not take the shortcut project's `/p/<id>` prefix.
 */
export function SidebarWorkspaceNav({ onNavigate, navigation }: {
  onNavigate?: (() => void) | undefined
  navigation: Navigation
}) {
  const { pathname } = useLocation()
  const links = workspaceNavItems(navigation, useContext(WorkspaceNavCountsContext))
  const current = activeNavPath(pathname, links)
  return (
    <nav aria-label="Workspace" data-slot="sidebar-workspace-nav" className={SIDEBAR_LIST_BODY_CLASS}>
      <div className={SIDEBAR_LIST_GROUP_CLASS}>
        <div className={SIDEBAR_LIST_GROUP_LABEL_CLASS}>Workspace · every project</div>
        {links.map(({ to, label, icon: Icon, external, badge }) => {
          const active = current === to
          return (
            <CockpitLink workspace external={external} aria-label={label} aria-description={badge?.description} key={to} to={to} onClick={onNavigate} aria-current={active ? 'page' : undefined}
              className={cn(SIDEBAR_LIST_ROW_CLASS, SIDEBAR_LIST_ROW_HOVER_CLASS, active && SIDEBAR_SELECTED_CLASS)}>
              <Icon className={SIDEBAR_LIST_ICON_CLASS} aria-hidden="true" />
              <span className="truncate">{label}</span>
              <NavCount badge={badge} />
            </CockpitLink>
          )
        })}
      </div>
    </nav>
  )
}
