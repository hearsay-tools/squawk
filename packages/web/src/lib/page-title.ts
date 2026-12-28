import { ACTIVE_FILTER_LABEL, parseGithubFilter } from '@/routes/github/github-filter-names'
import { matchScreen } from './plugin-screens'
import type { CockpitScreen, HealthResponse } from '@open-mercato/cezar-api-client'
import { activeNavItem, visibleNavItems, workspaceNavItems, type Navigation } from '@/components/nav-items'
import { matchPath, matchRoutes } from 'react-router'

import { PROJECT_ONLY, stripProjectPrefix } from './project-router'
import { settingsEntries, type SettingsScope } from '@/routes/settings/registry'

export interface PageTitleContext {
  pageLabel: string | null
  taskId: string | null
}

export const PAGE_TITLE_ROUTES = [
  { pattern: '/', pageLabel: 'Needs you' },
  { pattern: '/needs-you', pageLabel: 'Needs you' },
  { pattern: '/working', pageLabel: 'Working' },
  { pattern: '/finished', pageLabel: 'Finished' },
  { pattern: '/tools', pageLabel: 'Workspace tools' },
  { pattern: '/new', pageLabel: 'New task' },
  // A Git section names itself after `Git`; bare `/git` and a commit keep `Git`, because the
  // table does not know the base branch that titles Recently on <branch>.
  { pattern: '/git/not-landed', pageLabel: 'Git / Not landed' },
  { pattern: '/git/branches', pageLabel: 'Git / All branches' },
  { pattern: '/git/changes', pageLabel: 'Git / Uncommitted changes' },
  { pattern: '/git/cleanup', pageLabel: 'Git / Cleanup' },
  { pattern: '/git/*', pageLabel: 'Git' },
  { pattern: '/github/*', pageLabel: 'GitHub' },
  { pattern: '/skills', pageLabel: 'Skills' },
  { pattern: '/workflows/*', pageLabel: 'Workflows' },
  { pattern: '/settings/*', pageLabel: 'Settings' },
] as const

/** Browser-title context from the project-relative route map; raw ids are lookup keys only. */
export function pageTitleContext(
  pathname: string,
  navigation?: Navigation,
  screens?: HealthResponse['cockpitScreens'],
  sections?: HealthResponse['cockpitSettingsSections'],
  search = '',
): PageTitleContext {
  if (PROJECT_ONLY.test(pathname)) return { pageLabel: null, taskId: null }
  const projectPath = stripProjectPrefix(pathname)
  const task = matchPath({ path: '/tasks/:id/*', end: true }, projectPath)
  if (task) return { pageLabel: null, taskId: task.params.id ?? null }

  const github = githubPageLabel(projectPath, search)
  if (github !== null) return { pageLabel: github, taskId: null }

  const settings = settingsPageLabel(projectPath, sections)
  if (settings !== null) return { pageLabel: settings, taskId: null }

  const route = PAGE_TITLE_ROUTES.find(({ pattern }) => matchPath({ path: pattern, end: true }, projectPath))
  if (route) return { pageLabel: route.pageLabel, taskId: null }
  const scope = projectPath === pathname ? 'workspace' : 'project'
  const items = scope === 'workspace' ? workspaceNavItems(navigation) : visibleNavItems({ navigation })
  const owner = activeNavItem(projectPath, items)
  const screen = matchScreen(projectPath, scope, screens)
  const baseLabel = owner?.label ?? screen?.title ?? null
  if (baseLabel === null) return { pageLabel: null, taskId: null }
  const subTitle = screen ? screenSubRouteTitle(screen, projectPath) : null
  return { pageLabel: subTitle ? `${baseLabel} / ${subTitle}` : baseLabel, taskId: null }
}

function screenSubRouteTitle(screen: CockpitScreen, projectPath: string): string | null {
  if (!screen.subRoutes?.length) return null
  const matched = matchRoutes(
    screen.subRoutes.map((subRoute) => ({ path: `${screen.route}/${subRoute.path}`, subRoute })),
    projectPath,
  )?.[0]
  return matched?.route.subRoute.title ?? null
}

/** A Settings page names its section after `Settings`, as a Git page names its view: the project
 *  index is General, and a section is labelled only at the URL it is routed at in its own scope.
 *  Null outside Settings; any other Settings URL keeps plain `Settings`. */
function settingsPageLabel(projectPath: string, sections: HealthResponse['cockpitSettingsSections']): string | null {
  if (projectPath === '/settings' || projectPath === '/settings/') return 'Settings / General'
  const global = matchPath({ path: '/settings/global/:section', end: true }, projectPath)
  const project = global ? null : matchPath({ path: '/settings/:section', end: true }, projectPath)
  const section = global ? sectionTitle('global', global.params.section, sections) : project ? sectionTitle('project', project.params.section, sections) : null
  if (section !== null) return `Settings / ${section}`
  return matchPath({ path: '/settings/*', end: true }, projectPath) ? 'Settings' : null
}

function sectionTitle(scope: SettingsScope, id: string | undefined, sections: HealthResponse['cockpitSettingsSections']): string | null {
  return settingsEntries(scope, sections).find((section) => section.id === id)?.title ?? null
}

function githubPageLabel(projectPath: string, search: string): string | null {
  const githubItem = ['/github/issues/:n', '/github/prs/:n', '/github/prs/:n/changes']
    .map((path) => matchPath({ path, end: true }, projectPath))
    .find((match) => match !== null)
  if (githubItem) return `GitHub / #${githubItem.params.n}`

  if (matchPath('/github', projectPath) || matchPath('/github/prs', projectPath)) {
    const raw = new URLSearchParams(search).get('filter')
    const filter = parseGithubFilter(matchPath('/github', projectPath) ? 'issues' : 'prs', raw)
    if (filter && filter === raw) return `GitHub / ${ACTIVE_FILTER_LABEL[filter]}`
  }

  return null
}
