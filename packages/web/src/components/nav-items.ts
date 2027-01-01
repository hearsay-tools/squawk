import type { CockpitNavigationItem } from '@open-mercato/cezar-api-client'
import { ActivityIcon, FileTextIcon, MessageSquareIcon, NetworkIcon, PuzzleIcon, SendIcon } from 'lucide-react'
import { stripProjectPrefix } from '@/lib/project-router'
import { GitBranchIcon, SettingsIcon, SparklesIcon, WorkflowIcon, ZapIcon } from '@/components/design-icons'
import { BellIcon, CircleCheckIcon, Settings2Icon, WrenchIcon } from '@/components/design-icons'
import type { ComponentType, SVGProps } from 'react'

import { GithubIcon } from '@/components/icons'
import type { ProjectSignal, SignalTone } from '@/lib/project-signal'

export type NavCounts = Partial<ProjectSignal>
type NavBadge = { count: number; tone: SignalTone; description: string }

export type NavItem = {
  /** Where the item navigates. Also its identity — `activeNavPath` returns this. */
  to: string
  label: string
  icon: ComponentType<SVGProps<SVGSVGElement>>
  /** Path prefixes that light this item up. See `activeNavPath` for the longest-prefix rule. */
  match: string[]
  /** Optional trailing status affordance. Rendering/data stay with the shell. */
  badge?: NavBadge
  /** Forge-gated (R6 Step 1.1): the item exists only while `/api/health` reports the forge
   *  driver available — see `visibleNavItems`. */
  forge?: boolean
  id: string
  order: number
  mobile?: CockpitNavigationItem['mobile']
  external?: boolean
}

export type Navigation = readonly CockpitNavigationItem[] | undefined

const NEEDS_YOU: NavItem = { id: 'needs-you', order: 10, mobile: 'tab', to: '/needs-you', label: 'Needs you', icon: BellIcon, match: ['/needs-you'] }
const WORKING: NavItem = { id: 'working', order: 15, mobile: 'tab', to: '/working', label: 'Working', icon: ActivityIcon, match: ['/working'] }
const FINISHED: NavItem = { id: 'finished', order: 20, mobile: 'tab', to: '/finished', label: 'Finished', icon: CircleCheckIcon, match: ['/finished'] }

export const NAV_ITEMS: NavItem[] = [
  NEEDS_YOU,
  WORKING,
  FINISHED,
  { id: 'git', order: 30, to: '/git', label: 'Git', icon: GitBranchIcon, match: ['/git'] },
  { id: 'github', order: 40, mobile: 'tab', to: '/github', label: 'GitHub', icon: GithubIcon, match: ['/github'], forge: true },
  { id: 'skills', order: 60, to: '/skills', label: 'Skills', icon: SparklesIcon, match: ['/skills'] },
  { id: 'workflows', order: 70, to: '/workflows', label: 'Workflows', icon: WorkflowIcon, match: ['/workflows'] },
  { id: 'settings', order: 90, to: '/settings', label: 'Settings', icon: SettingsIcon, match: ['/settings'] },
]

const WORKSPACE_ITEMS: NavItem[] = [
  NEEDS_YOU,
  WORKING,
  FINISHED,
  { id: 'tools', order: 30, to: '/tools', label: 'Tools', icon: WrenchIcon, match: ['/tools'] },
  { id: 'hosts', order: 35, to: '/hosts', label: 'Hosts', icon: NetworkIcon, match: ['/hosts'] },
  { id: 'settings', order: 90, to: '/settings/global/appearance', label: 'Global settings', icon: Settings2Icon, match: ['/settings/global'] },
]

const icons = new Map<string, NavItem['icon']>([
  ['activity', ActivityIcon], ['file-text', FileTextIcon], ['message-square', MessageSquareIcon],
  ['network', NetworkIcon], ['zap', ZapIcon], ['send', SendIcon],
])

export function cockpitIcon(icon: string | undefined): NavItem['icon'] {
  return (icon !== undefined ? icons.get(icon) : undefined) ?? PuzzleIcon
}

function withCount(item: NavItem, counts: NavCounts): NavItem {
  const { needsYou, inMotion, failedUnread = 0, finishedUnread = 0 } = counts
  if (item === NEEDS_YOU && needsYou) {
    return { ...item, badge: { count: needsYou, tone: 'amber', description: `${needsYou} decision${needsYou === 1 ? '' : 's'}` } }
  }
  if (item === WORKING && inMotion) {
    return { ...item, badge: { count: inMotion, tone: 'violet', description: `${inMotion} working` } }
  }
  const count = failedUnread + finishedUnread
  if (item === FINISHED && count) {
    const description = failedUnread ? `${count} unread, ${failedUnread} failed` : `${count} unread`
    return { ...item, badge: { count, tone: failedUnread ? 'red' : 'green', description } }
  }
  return item
}

function mergeItems(core: NavItem[], navigation: Navigation, scope: CockpitNavigationItem['scope'], counts: NavCounts = {}): NavItem[] {
  const items = core.map(item => withCount(item, counts))
  for (const { id, scope: owner, order, target, label, icon, mobile } of navigation ?? []) {
    if (owner !== scope) continue
    const external = target.kind === 'route'
    items.push({ id, order, to: target.path, label, mobile, external,
      match: external ? [] : [target.path], icon: cockpitIcon(icon) })
  }
  return items.sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

export function visibleNavItems({ forge = false, navigation, ...counts }: { forge?: boolean; navigation?: Navigation } & NavCounts = {}): NavItem[] {
  return mergeItems(NAV_ITEMS.filter(item => !item.forge || forge), navigation, 'project', counts)
}

export function workspaceNavItems(navigation: Navigation, counts?: NavCounts): NavItem[] {
  return mergeItems(WORKSPACE_ITEMS, navigation, 'workspace', counts)
}

/** Does `pathname` sit inside the area rooted at `prefix`?
 *
 *  Segment-aware on purpose: a plain `startsWith` would make `/git` match `/github`, and
 *  would make the `/` root match literally every route.
 */
function inArea(pathname: string, prefix: string): boolean {
  if (prefix === '/') return pathname === '/'
  return pathname === prefix || pathname.startsWith(prefix + '/')
}

/**
 * The `to` of the nav item that owns `pathname`, or null when no item does (e.g. `/new`,
 * which is a full-screen surface with no nav home).
 *
 * Longest matching prefix wins, which is what disambiguates nested areas: the `/` root only
 * matches the exact path (see `inArea`), so every deeper route falls to its own item —
 * `/settings/agent-defaults` lights Settings, `/git/commits` lights Git.
 */
export function activeNavPath(pathname: string, items: readonly NavItem[] = NAV_ITEMS): string | null {
  let best: { to: string; length: number } | null = null
  for (const item of items) {
    for (const prefix of item.match) {
      if (inArea(pathname.toLowerCase(), prefix) && (best === null || prefix.length > best.length)) {
        best = { to: item.to, length: prefix.length }
      }
    }
  }
  return best?.to ?? null
}

/** The nav item that owns `pathname` — the mobile top bar titles itself from this. */
export function activeNavItem(pathname: string, items: readonly NavItem[] = NAV_ITEMS): NavItem | null {
  const to = activeNavPath(pathname, items)
  return items.find((item) => item.to === to) ?? null
}

/**
 * Is `pathname` a mobile PUSHED screen — one opened from a list, that owns its own top bar (back,
 * title, state) and facet tabs instead of the list chrome? A task (`/tasks/:id` and its
 * `/changes` `/commits` `/files` sub-tabs), or one GitHub issue or pull request
 * (`/github/issues/:n`, `/github/prs/:n` and its `/changes`).
 *
 * A `/p/:projectId` prefix is stripped first, so the scoped and flat spellings answer alike.
 */
export function isPushedRoute(pathname: string): boolean {
  return pushedRouteList(pathname) !== null
}

/**
 * The list a pushed screen was opened from, as a flat path: where its Back goes when the app has
 * no history to step back through (a deep link, a reload). Null when `pathname` is not a pushed
 * screen. `search` is the URL's query (`?filter=…`), which a GitHub list takes over.
 */
export function pushedRouteList(pathname: string, search = ''): string | null {
  const flat = stripProjectPrefix(pathname)
  if (/^\/tasks\/[^/]+(?:\/|$)/i.test(flat)) return '/needs-you'
  const item = /^\/github\/(issues|prs)\/\d+(?:\/|$)/i.exec(flat)
  // An item URL carries its list's filter and narrows as its own query, so the list keeps them.
  if (item) return `${item[1]?.toLowerCase() === 'prs' ? '/github/prs' : '/github'}${search}`
  return null
}
