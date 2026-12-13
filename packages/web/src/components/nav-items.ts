import { ActivityIcon, FileTextIcon } from 'lucide-react'
import { stripProjectPrefix } from '@/lib/project-router'
import { GitBranchIcon, SettingsIcon, SparklesIcon, WorkflowIcon, ZapIcon } from '@/components/design-icons'
import { ListTodoIcon } from '@/components/design-icons'
import type { ComponentType, SVGProps } from 'react'

import { GithubIcon } from '@/components/icons'

export type NavItem = {
  /** Where the item navigates. Also its identity — `activeNavPath` returns this. */
  to: string
  label: string
  icon: ComponentType<SVGProps<SVGSVGElement>>
  /** Path prefixes that light this item up. See `activeNavPath` for the longest-prefix rule. */
  match: string[]
  /** Optional trailing status affordance. Rendering/data stay with the shell. */
  badge?: 'tasks-unread'
  /** Forge-gated (R6 Step 1.1): the item exists only while `/api/health` reports the forge
   *  driver available — see `visibleNavItems`. */
  forge?: boolean
  /** Automations-gated (#801): the item exists only while `/api/health` reports
   *  `capabilities.automations` — automations are on unless `CEZ_AUTOMATIONS=0`. Independent of
   *  `forge`: a schedule needs no GitHub remote (#766), so the item carries this gate ALONE; the
   *  editor disables its GitHub kind when the forge is unavailable. See `visibleNavItems`. */
  automations?: boolean
  /** Reports-gated (hearsay-tools/squawk#4570): the item hides when `/api/health` omits
   *  `capabilities.reports: true` (reports bundled feature absent). See `visibleNavItems`. */
  reports?: boolean
  /** Activity-gated (hearsay-tools/squawk#5313): the item hides when `/api/health` omits
   *  `capabilities.activity: true` (Activity bundled feature absent). See `visibleNavItems`. */
  activity?: boolean
}

/** The sidebar nav from the spec's "App shell & navigation" section, in mockup order.
 *
 *  `match` exists because a nav item is active for a whole *area*, not just its own URL:
 *  the spec requires Tasks to stay active while a task thread (`/tasks/:id`) is open.
 */
export const NAV_ITEMS: NavItem[] = [
  { to: '/', label: 'Tasks', icon: ListTodoIcon, match: ['/', '/tasks'], badge: 'tasks-unread' },
  { to: '/activity', label: 'Activity', icon: ActivityIcon, match: ['/activity'], activity: true },
  { to: '/git', label: 'Git', icon: GitBranchIcon, match: ['/git'] },
  { to: '/github', label: 'GitHub', icon: GithubIcon, match: ['/github'], forge: true },
  { to: '/automations', label: 'Automations', icon: ZapIcon, match: ['/automations'], automations: true },
  { to: '/skills', label: 'Skills', icon: SparklesIcon, match: ['/skills'] },
  { to: '/workflows', label: 'Workflows', icon: WorkflowIcon, match: ['/workflows'] },
  { to: '/reports', label: 'Reports', icon: FileTextIcon, match: ['/reports'], reports: true },
  { to: '/settings', label: 'Settings', icon: SettingsIcon, match: ['/settings'] },
]

/** What `/api/health` says exists. Forge and automations default to `false`; reports and activity
 *  default to `true` so a default install keeps those items while health is loading. */
export type NavAvailability = {
  /** `forge.available` (spec §"GitHub tab (forge tab)"). */
  forge?: boolean
  /** `automationsAvailable(health)` from `lib/capabilities.ts`: on unless `CEZ_AUTOMATIONS=0`. */
  automations?: boolean
  /** `reportsAvailability(health) !== 'absent'` from `lib/capabilities.ts`. */
  reports?: boolean
  /** `activityAvailability(health) !== 'absent'` from `lib/capabilities.ts`. */
  activity?: boolean
}

/**
 * The nav items a surface should actually render: a gated item drops out — nav item AND tab —
 * unless the health payload says its feature is there. The forge-gated GitHub item needs the
 * forge driver (spec §"GitHub tab (forge tab)"); the Automations item needs
 * `capabilities.automations`, which is on unless `CEZ_AUTOMATIONS=0`, and no forge; the Reports
 * and Activity items stay visible while health is loading and drop out when `capabilities.reports`
 * or `capabilities.activity` is absent.
 *
 * Gates are ANDed per item, never ORed, so an item may carry more than one of them.
 *
 * Forge and automations default to absent while health is still unknown, on the shell's honesty
 * rule; reports and activity default to shown so a default install does not flash on load. The sidebar, the
 * More sheet, the mobile tab bar and the ⌘K palette's Views group all render through this, so they
 * can never disagree.
 */
export function visibleNavItems({
  forge = false,
  automations = false,
  reports = true,
  activity = true,
}: NavAvailability = {}): NavItem[] {
  return NAV_ITEMS.filter((item) =>
    (item.forge ? forge : true)
    && (item.automations ? automations : true)
    && (item.reports ? reports : true)
    && (item.activity ? activity : true))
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
export function activeNavPath(pathname: string): string | null {
  let best: { to: string; length: number } | null = null
  for (const item of NAV_ITEMS) {
    for (const prefix of item.match) {
      if (inArea(pathname, prefix) && (best === null || prefix.length > best.length)) {
        best = { to: item.to, length: prefix.length }
      }
    }
  }
  return best?.to ?? null
}

/** The nav item that owns `pathname` — the mobile top bar titles itself from this. */
export function activeNavItem(pathname: string): NavItem | null {
  const to = activeNavPath(pathname)
  return NAV_ITEMS.find((item) => item.to === to) ?? null
}

/**
 * Is `pathname` a mobile PUSHED screen — one opened from a list, that owns its own top bar (back,
 * title, state) and facet tabs instead of the list chrome? A task (`/tasks/:id` and its
 * `/changes` `/commits` `/files` sub-tabs), or one GitHub issue or pull request
 * (`/github/issues/:n`, `/github/prs/:n` and its `/changes`).
 *
 * The `/tasks` INDEX is not one: that is the all-projects overview, a list like any other. A
 * `/p/:projectId` prefix is stripped first, so the scoped and flat spellings answer alike.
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
  if (/^\/tasks\/[^/]+(?:\/|$)/.test(flat)) return '/'
  const item = /^\/github\/(issues|prs)\/\d+(?:\/|$)/.exec(flat)
  // An item URL carries its list's filter and narrows as its own query, so the list keeps them.
  if (item) return `${item[1] === 'prs' ? '/github/prs' : '/github'}${search}`
  return null
}

/** The tab bar's fixed slots: the views that stay one tap away. Everything else lives in More. */
export const TAB_BAR_PATHS: readonly string[] = ['/', '/activity', '/github']

/** The `to` of every nav item the More sheet lists (Git, Skills, Workflows, Reports, Settings, and the
 *  flagged Automations) — used to light the More tab when the current route belongs to one. */
export const MORE_SHEET_PATHS: readonly string[] = ['/git', '/skills', '/workflows', '/reports', '/settings', '/automations']
