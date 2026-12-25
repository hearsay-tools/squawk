import { useContext } from 'react'
import { WorkspaceNavCountsContext } from '@/components/shell-contexts'
import { NavCount } from '@/components/nav-count'
import { CockpitLink } from '@/components/cockpit-link'
import { workspaceNavItems, type Navigation } from '@/components/nav-items'
import { NavLink, Outlet, useLocation } from 'react-router'
import {
  SIDEBAR_LIST_BODY_CLASS, SIDEBAR_LIST_GROUP_CLASS, SIDEBAR_LIST_GROUP_LABEL_CLASS, SIDEBAR_LIST_ICON_CLASS, SIDEBAR_LIST_ROW_CLASS, SIDEBAR_LIST_ROW_HOVER_CLASS, SIDEBAR_SELECTED_CLASS,
} from '@/components/nav-row-styles'
import { SettingsIcon } from '@/components/design-icons'
import { SectionPage } from '@/components/section-page'
import { useActiveProjectIdentity } from '@/components/sidebar-project-header'
import { useNavigationItems, useSettingsSections } from '@/lib/capabilities'
import { cn } from '@/lib/utils'
import type { HealthResponse } from '@open-mercato/cezar-api-client'
import { answeredOnce } from '../task-list-parts'
import { settingsEntries, type SettingsScope } from './registry'

/**
 * The Settings section list, the first column of a wide page; a narrow page keeps its section
 * disclosure, and a phone its index cards too.
 *
 * Board "Screen · Settings view, sections": the body is the two groups and nothing else — no
 * "Settings" heading. 12px between groups (the second group adds 6px of its own), rows and labels
 * as the shared list styles.
 *
 * Deviation from the board, by owner request: the project group leads with a "General" row for
 * the project index (`ProjectGeneral`), which was otherwise reachable only through the Settings
 * tab. The global group has no such row because the global area has no index page.
 *
 * A global settings page sits under the `Workspace / All projects` header, so it shows no project
 * group; a Workspace group follows the global one instead (hearsay-tools/squawk#5163).
 */
export function SettingsSidebar({ projectId, projectName, navigation, settings }: {
  settings?: HealthResponse['cockpitSettingsSections']
  navigation?: Navigation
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
        const sections = settingsEntries(scope, settings).map((section) => ({ id: section.id, title: section.title, icon: section.icon, to: `${root}/${section.id}` }))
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
      {scopes.includes('project') ? null : <SettingsWorkspaceNav navigation={navigation} />}
    </div>
  )
}

/** Every Settings route: the section list beside the open section (`SectionPage`). */
export function SettingsLayout({ scope }: { scope: SettingsScope }) {
  const { health, projectId, name } = useActiveProjectIdentity()
  const navigation = useNavigationItems()
  const settings = useSettingsSections()
  // Health names the plugin sections, which sit above other rows: an empty column until then, so
  // no row moves under a pointer (hearsay-tools/squawk#5211).
  const list = navigation === undefined && !answeredOnce(health)
    ? <></>
    : <SettingsSidebar navigation={navigation} settings={settings} projectId={scope === 'project' ? projectId : null} projectName={name ?? null} />
  return (
    <SectionPage list={list}>
      <Outlet />
    </SectionPage>
  )
}

/** Links back to the workspace pages, below a hairline divider. */
function SettingsWorkspaceNav({ navigation }: { navigation: Navigation }) {
  const links = workspaceNavItems(navigation, useContext(WorkspaceNavCountsContext)).filter(item => item.to !== '/settings/global/appearance')
  return (
    <nav aria-label="Workspace" data-slot="settings-workspace-nav" className={cn(SIDEBAR_LIST_GROUP_CLASS, 'mt-[6px] border-t border-border pt-[12px]')}>
      <h3 className={SIDEBAR_LIST_GROUP_LABEL_CLASS}>Workspace</h3>
      {links.map(({ to, label, icon: Icon, external, badge }) => (
        <CockpitLink workspace external={external} aria-label={label} aria-description={badge?.description} key={to} to={to} className={cn(SIDEBAR_LIST_ROW_CLASS, SIDEBAR_LIST_ROW_HOVER_CLASS)}>
          <Icon aria-hidden="true" className={SIDEBAR_LIST_ICON_CLASS} />
          <span className="truncate">{label}</span>
          <NavCount badge={badge} />
        </CockpitLink>
      ))}
    </nav>
  )
}
