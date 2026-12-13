import { matchPath } from 'react-router'

import { stripProjectPrefix } from './project-router'
import { visibleSettingsSections, type SettingsScope } from '@/routes/settings/registry'

export interface PageTitleContext {
  pageLabel: string | null
  taskId: string | null
}

export const PAGE_TITLE_ROUTES = [
  { pattern: '/', pageLabel: 'Tasks' },
  // The global page. It is not project-scoped, so it never carries a `/p/` prefix to strip —
  // but it goes through the same table, because the browser title is one mechanism.
  { pattern: '/tasks', pageLabel: 'All tasks' },
  { pattern: '/tools', pageLabel: 'Workspace tools' },
  { pattern: '/new', pageLabel: 'New task' },
  // The project view and the global `/activity` share one row: the global path has no prefix.
  { pattern: '/activity', pageLabel: 'Activity' },
  // A Git section names itself after `Git`; bare `/git` and a commit keep `Git`, because the
  // table does not know the base branch that titles Recently on <branch>.
  { pattern: '/git/not-landed', pageLabel: 'Git / Not landed' },
  { pattern: '/git/branches', pageLabel: 'Git / All branches' },
  { pattern: '/git/changes', pageLabel: 'Git / Uncommitted changes' },
  { pattern: '/git/cleanup', pageLabel: 'Git / Cleanup' },
  { pattern: '/git/*', pageLabel: 'Git' },
  { pattern: '/github/*', pageLabel: 'GitHub' },
  // The editor names what it edits; `new` is listed before `:id` so it is not read as an id.
  { pattern: '/automations/new', pageLabel: 'Automations / New automation' },
  { pattern: '/automations/:automationId', pageLabel: 'Automations / Edit automation' },
  { pattern: '/automations/*', pageLabel: 'Automations' },
  { pattern: '/skills', pageLabel: 'Skills' },
  { pattern: '/reports', pageLabel: 'Reports' },
  { pattern: '/workflows/*', pageLabel: 'Workflows' },
  { pattern: '/settings/*', pageLabel: 'Settings' },
] as const

/** Browser-title context from the project-relative route map; raw ids are lookup keys only. */
export function pageTitleContext(
  pathname: string,
  availability: { reports?: boolean; activity?: boolean } = {},
): PageTitleContext {
  const projectPath = stripProjectPrefix(pathname)
  const task = matchPath({ path: '/tasks/:id/*', end: true }, projectPath)
  if (task) return { pageLabel: null, taskId: task.params.id ?? null }

  const githubItem = ['/github/issues/:n', '/github/prs/:n', '/github/prs/:n/changes']
    .map((path) => matchPath({ path, end: true }, projectPath))
    .find((match) => match !== null)
  if (githubItem) return { pageLabel: `GitHub / #${githubItem.params.n}`, taskId: null }

  const settings = settingsPageLabel(projectPath)
  if (settings !== null) return { pageLabel: settings, taskId: null }

  // An absent feature's page is Not Found: it takes no page label.
  const absent = (pattern: string) =>
    (pattern === '/reports' && availability.reports === false) || (pattern === '/activity' && availability.activity === false)
  const route = PAGE_TITLE_ROUTES.find(({ pattern }) => !absent(pattern) && matchPath({ path: pattern, end: true }, projectPath))
  return { pageLabel: route?.pageLabel ?? null, taskId: null }
}

/** A Settings page names its section after `Settings`, as a Git page names its view: the project
 *  index is General, and a section is labelled only at the URL it is routed at in its own scope.
 *  Null outside Settings; any other Settings URL keeps plain `Settings`. */
function settingsPageLabel(projectPath: string): string | null {
  if (projectPath === '/settings' || projectPath === '/settings/') return 'Settings / General'
  const global = matchPath({ path: '/settings/global/:section', end: true }, projectPath)
  const project = global ? null : matchPath({ path: '/settings/:section', end: true }, projectPath)
  const section = global ? sectionTitle('global', global.params.section) : project ? sectionTitle('project', project.params.section) : null
  if (section !== null) return `Settings / ${section}`
  return matchPath({ path: '/settings/*', end: true }, projectPath) ? 'Settings' : null
}

function sectionTitle(scope: SettingsScope, id: string | undefined): string | null {
  return visibleSettingsSections(scope).find((section) => section.id === id)?.title ?? null
}
