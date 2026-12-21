import { activeNavItem, workspaceNavItems, type Navigation } from './nav-items'
import { isToolsPathname } from '@/lib/app-shell-route'
import type { AppShellProps } from '@/components/app-shell'

export type MobileWorkspaceScopeInfo = {
  scope: string
  page: string
}

/** Fallback page labels for direct `<AppShell>` mounts on global routes without `breadcrumb`. */
export function globalRouteFallbackLabel(pathname: string, navigation?: Navigation): string | null {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  const lower = clean.toLowerCase()
  if (lower === '/needs-you') return 'Needs you'
  if (lower === '/working') return 'Working'
  if (lower === '/finished') return 'Finished'
  if (isToolsPathname(clean)) return 'Tools'
  if (lower === '/settings/global' || lower.startsWith('/settings/global/')) return 'Settings'
  return activeNavItem(clean, workspaceNavItems(navigation))?.label ?? null
}

/** Resolve the mobile top bar's workspace scope on global routes (`currentProjectId === null`). */
export function mobileWorkspaceScope(
  pathname: string,
  currentProjectId: string | null,
  breadcrumb: AppShellProps['breadcrumb'],
  navigation: Navigation,
): MobileWorkspaceScopeInfo | null {
  if (currentProjectId !== null) return null
  if (breadcrumb?.project) return { scope: breadcrumb.project, page: breadcrumb.page }
  const page = globalRouteFallbackLabel(pathname, navigation)
  return page ? { scope: 'Workspace', page } : null
}
