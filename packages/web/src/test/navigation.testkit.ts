import type { CockpitNavigationItem } from '@open-mercato/cezar-api-client'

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

export const reportsScreen = {
  id: 'reports', scope: 'project', route: '/reports', title: 'Reports', entryUrl: '/api/v1/cockpit/screens/reports/entry.mjs',
} as const

export const automationsScreen = {
  id: 'automations', scope: 'project', route: '/automations', title: 'Automations', entryUrl: '/api/v1/cockpit/screens/automations/entry.mjs',
} as const
