import type { CockpitNavigationItem, CockpitPageAction, CockpitScreen } from '@open-mercato/cezar-api-client'

export function bundledNavigation({ activity = true, automations = true, reports = true } = {}): CockpitNavigationItem[] {
  const items: CockpitNavigationItem[] = []
  if (activity) items.push(
    { id: 'activity', scope: 'project', label: 'Activity', order: 20, icon: 'activity', mobile: 'tab', target: { kind: 'page', path: '/activity' } },
    { id: 'all-activity', scope: 'workspace', label: 'All activity', order: 20, icon: 'activity', target: { kind: 'page', path: '/activity' } },
  )
  if (automations) items.push({ id: 'automations', scope: 'project', label: 'Automations', order: 50, icon: 'zap', mobile: 'secondary', target: { kind: 'page', path: '/automations' } })
  if (reports) items.push({ id: 'reports', scope: 'project', label: 'Reports', order: 80, icon: 'file-text', target: { kind: 'page', path: '/reports' } })
  return items
}

export function bundledPageActions({ automations = true } = {}): CockpitPageAction[] {
  return automations
    ? [{ id: 'github-setup-automations', page: '/github', label: 'Set up automations', order: 10, target: { kind: 'page', path: '/automations/new' } }]
    : []
}

export const reportsScreen: CockpitScreen = {
  id: 'reports', scope: 'project', route: '/reports', title: 'Reports', entryUrl: '/api/v1/cockpit/screens/reports/entry.mjs',
}

export const automationsScreen: CockpitScreen = {
  id: 'automations',
  scope: 'project',
  route: '/automations',
  title: 'Automations',
  entryUrl: '/api/v1/cockpit/screens/automations/entry.mjs',
  subRoutes: [
    { path: 'new', title: 'New automation' },
    { path: ':automationId', title: 'Edit automation', checkEntity: true },
    { path: ':automationId/log', checkEntity: true },
  ],
  workspaceEvents: ['automation-change'],
}
