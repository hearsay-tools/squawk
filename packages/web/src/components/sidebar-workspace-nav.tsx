import type { ComponentType, SVGProps } from 'react'
import { ActivityIcon } from 'lucide-react'
import { Link as RouterLink, useLocation } from 'react-router'
import { LayersIcon, Settings2Icon, WrenchIcon } from '@/components/design-icons'
import {
  SIDEBAR_LIST_BODY_CLASS,
  SIDEBAR_LIST_GROUP_CLASS,
  SIDEBAR_LIST_GROUP_LABEL_CLASS,
  SIDEBAR_LIST_ICON_CLASS,
  SIDEBAR_LIST_ROW_CLASS,
  SIDEBAR_LIST_ROW_HOVER_CLASS,
  SIDEBAR_SELECTED_CLASS,
} from '@/components/nav-row-styles'
import { isToolsPathname } from '@/lib/app-shell-route'
import { cn } from '@/lib/utils'

type WorkspaceLink = {
  to: string
  label: string
  icon: ComponentType<SVGProps<SVGSVGElement>>
  /** True when `pathname` (trailing slashes removed) is this link's page. */
  matches: (pathname: string) => boolean
}

/** The global routes, with the project rail's labels and icons. */
const WORKSPACE_LINKS: readonly WorkspaceLink[] = [
  { to: '/tasks', label: 'All tasks', icon: LayersIcon, matches: path => path === '/tasks' },
  { to: '/activity', label: 'All activity', icon: ActivityIcon, matches: path => path === '/activity' },
  { to: '/tools', label: 'Tools', icon: WrenchIcon, matches: isToolsPathname },
  { to: '/settings/global/appearance', label: 'Global settings', icon: Settings2Icon, matches: path => path === '/settings/global' || path.startsWith('/settings/global/') },
]

/**
 * The desktop sidebar body on a global route (hearsay-tools/squawk#4913). The header there says
 * `Workspace / All projects`, so the body lists the workspace pages instead of one project's tasks.
 * The links are plain router links: they must not take the shortcut project's `/p/<id>` prefix.
 */
export function SidebarWorkspaceNav({ onNavigate, activity = true }: {
  onNavigate?: (() => void) | undefined
  /** False once health says the Activity feature is absent: All activity leaves (hearsay-tools/squawk#5313). */
  activity?: boolean | undefined
}) {
  const { pathname } = useLocation()
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  const links = activity ? WORKSPACE_LINKS : WORKSPACE_LINKS.filter(({ to }) => to !== '/activity')
  return (
    <nav aria-label="Workspace" data-slot="sidebar-workspace-nav" className={SIDEBAR_LIST_BODY_CLASS}>
      <div className={SIDEBAR_LIST_GROUP_CLASS}>
        <div className={SIDEBAR_LIST_GROUP_LABEL_CLASS}>Workspace · every project</div>
        {links.map(({ to, label, icon: Icon, matches }) => {
          const active = matches(clean)
          return (
            <RouterLink key={to} to={to} onClick={onNavigate} aria-current={active ? 'page' : undefined}
              className={cn(SIDEBAR_LIST_ROW_CLASS, SIDEBAR_LIST_ROW_HOVER_CLASS, active && SIDEBAR_SELECTED_CLASS)}>
              <Icon className={SIDEBAR_LIST_ICON_CLASS} aria-hidden="true" />
              <span className="truncate">{label}</span>
            </RouterLink>
          )
        })}
      </div>
    </nav>
  )
}
