import { isToolsPathname } from '@/lib/app-shell-route'
import type { AppShellProps } from '@/components/app-shell'

export type MobileWorkspaceScopeInfo = {
  scope: string
  page: string
}

/** Fallback page labels for direct `<AppShell>` mounts on global routes without `breadcrumb`. */
export function globalRouteFallbackLabel(pathname: string): string | null {
  const clean = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  if (clean === '/tasks') return 'All tasks'
  if (clean === '/activity') return 'Activity'
  if (isToolsPathname(clean)) return 'Tools'
  if (clean === '/settings/global' || clean.startsWith('/settings/global/')) return 'Settings'
  return null
}

/** Resolve the mobile top bar's workspace scope on global routes (`currentProjectId === null`). */
export function mobileWorkspaceScope(
  pathname: string,
  currentProjectId: string | null,
  breadcrumb: AppShellProps['breadcrumb'],
  activity = true,
): MobileWorkspaceScopeInfo | null {
  if (currentProjectId !== null) return null
  if (breadcrumb?.project) return { scope: breadcrumb.project, page: breadcrumb.page }
  const fallback = globalRouteFallbackLabel(pathname)
  if (!fallback) return null
  // Without the Activity feature `/activity` renders Not Found, as the container's breadcrumb says.
  return { scope: 'Workspace', page: fallback === 'Activity' && !activity ? 'Not found' : fallback }
}
