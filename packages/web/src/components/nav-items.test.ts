// @vitest-environment node

import { describe, expect, it } from 'vitest'

import { NAV_ITEMS, activeNavItem, activeNavPath, isPushedRoute, pushedRouteList, visibleNavItems } from './nav-items'
import { activityAvailable, automationsAvailable, reportsAvailable } from '@/lib/capabilities'

/** Which nav item owns a URL. This is the rule that decides what the user sees lit up, and it
 *  is not a plain equality check — items own areas, and the Settings area nests. */
describe('activeNavPath', () => {
  const cases: Array<[pathname: string, active: string | null]> = [
    // Tasks owns the overview *and* every task surface (spec: "clicking a row opens
    // /tasks/:id with Tasks still active").
    ['/', '/'],
    ['/tasks/abc123', '/'],
    ['/tasks/abc123/changes', '/'],
    ['/tasks/abc123/files', '/'],

    ['/inbox', null],
    ['/activity', '/activity'],
    ['/git', '/git'],
    ['/github', '/github'],
    ['/github/issues/42', '/github'],
    ['/github/prs/7', '/github'],
    ['/workflows', '/workflows'],
    ['/workflows/ship-it', '/workflows'],

    // Skills is its own top-level surface now (was /settings/skills).
    ['/skills', '/skills'],

    // The nested Settings area: deeper routes fall to the Settings item.
    ['/settings', '/settings'],
    ['/settings/appearance', '/settings'],
    ['/settings/agent-defaults', '/settings'],

    // Full-screen surfaces with no nav home — nothing may light up.
    ['/new', null],
    ['/nope-404', null],
  ]

  for (const [pathname, active] of cases) {
    it(`${pathname} → ${active ?? 'no active item'}`, () => {
      expect(activeNavPath(pathname)).toBe(active)
    })
  }

})

describe('activeNavItem', () => {
  it('returns the item, so the mobile bar can title itself', () => {
    expect(activeNavItem('/tasks/abc123')?.label).toBe('Tasks')
    expect(activeNavItem('/skills')?.label).toBe('Skills')
  })

  it('returns null off-nav', () => {
    expect(activeNavItem('/new')).toBeNull()
  })
})

describe('NAV_ITEMS', () => {
  // Every item must be reachable by its own URL, or a click would navigate somewhere that
  // does not light the item the user just clicked.
  it('each item is the active item for its own `to`', () => {
    for (const item of NAV_ITEMS) {
      expect(activeNavPath(item.to)).toBe(item.to)
    }
  })
})

/** The gates: the GitHub item exists exactly while health reports the forge driver (R6 Step 1.1),
 *  and the Automations item exactly while it reports `capabilities.automations` (#801; no forge
 *  needed since schedules, #766). Each gate owns ONLY its own item, and all default to absent while health is unknown. */
describe('visibleNavItems', () => {
  const labelsOf = (opts?: Parameters<typeof visibleNavItems>[0]) =>
    visibleNavItems(opts).map((item) => item.label)

  // A schedule needs no GitHub remote (#766), so a forge-less repo keeps the Automations item.
  it('without a forge, only the GitHub item drops out; Automations stays', () => {
    expect(labelsOf({ forge: false, automations: true })).toEqual([
      'Tasks',
      'Activity',
      'Git',
      'Automations',
      'Skills',
      'Workflows',
      'Reports',
      'Settings',
    ])
  })

  it('keeps Inbox out of the full navigation', () => {
    expect(labelsOf({ forge: true, automations: true })).toEqual([
      'Tasks',
      'Activity',
      'Git',
      'GitHub',
      'Automations',
      'Skills',
      'Workflows',
      'Reports',
      'Settings',
    ])
  })

  it('with automations disabled, exactly the Automations item drops out (#801)', () => {
    expect(labelsOf({ forge: true, automations: false })).toEqual([
      'Tasks',
      'Activity',
      'Git',
      'GitHub',
      'Skills',
      'Workflows',
      'Reports',
      'Settings',
    ])
  })

  // The opt-in is the item's only gate: a forge alone does not resurrect it, which is the whole
  // point of #801 — every project with a GitHub remote used to see the tab.
  it('a forge alone does not bring Automations back', () => {
    expect(labelsOf({ forge: true, })).not.toContain('Automations')
  })

  it('drops gated items when nothing is available', () => {
    expect(labelsOf({ forge: false, automations: false })).toEqual([
      'Tasks',
      'Activity',
      'Git',
      'Skills',
      'Workflows',
      'Reports',
      'Settings',
    ])
  })

  it('defaults to absent — the nav claims nothing before health answers', () => {
    expect(labelsOf()).toEqual(labelsOf({ forge: false, automations: false }))
  })

  it('shows Automations only for a payload that says automations: true (hearsay-tools/squawk#1401)', () => {
    const shown = (health: Parameters<typeof automationsAvailable>[0]) =>
      labelsOf({ forge: true, automations: automationsAvailable(health) }).includes('Automations')
    expect(shown({ capabilities: { automations: true } })).toBe(true)
    expect(shown({ capabilities: { automations: false } })).toBe(false)
    expect(shown({ capabilities: {} })).toBe(false)
    expect(shown(undefined)).toBe(false)
  })

  it('drops Reports when reports is false and keeps it by default (hearsay-tools/squawk#4570)', () => {
    expect(labelsOf({ forge: true, automations: true, reports: false })).toEqual([
      'Tasks',
      'Activity',
      'Git',
      'GitHub',
      'Automations',
      'Skills',
      'Workflows',
      'Settings',
    ])
    expect(labelsOf({ reports: reportsAvailable({ capabilities: { reports: true } }) })).toContain('Reports')
    expect(labelsOf({ reports: reportsAvailable({ capabilities: {} }) })).not.toContain('Reports')
  })

  it('drops Activity when activity is false and keeps it by default (hearsay-tools/squawk#5313)', () => {
    expect(labelsOf({ forge: true, automations: true, activity: false })).not.toContain('Activity')
    expect(labelsOf({ forge: true, automations: true })).toContain('Activity')
    expect(labelsOf({ activity: activityAvailable({ capabilities: { activity: true } }) })).toContain('Activity')
    expect(labelsOf({ activity: activityAvailable({ capabilities: {} }) })).not.toContain('Activity')
  })

})

describe('isPushedRoute', () => {
  const cases: Array<[pathname: string, pushed: boolean]> = [
    ['/tasks/abc123', true],
    ['/tasks/abc123/changes', true],
    ['/tasks/abc123/commits', true],
    ['/tasks/abc123/commits/deadbeef', true],
    ['/tasks/abc123/files', true],
    ['/p/cezar/tasks/abc123', true],
    ['/p/cezar/tasks/abc123/files', true],
    // One issue or pull request is a pushed screen; the GitHub lists are not.
    ['/github/issues/142', true],
    ['/github/prs/42', true],
    ['/github/prs/42/changes', true],
    ['/p/cezar/github/issues/142', true],
    ['/github', false],
    ['/github/prs', false],
    ['/github/issues/abc', false],
    // The all-projects overview is a list, not a pushed screen.
    ['/tasks', false],
    ['/tasks/', false],
    ['/compare', false],
    ['/', false],
    ['/p/cezar', false],
    ['/git', false],
    ['/p/cezar/git/commits', false],
    ['/settings/agent-defaults', false],
    ['/new', false],
  ]
  for (const [pathname, pushed] of cases) {
    it(`${pathname} → ${pushed}`, () => {
      expect(isPushedRoute(pathname)).toBe(pushed)
    })
  }
})

describe('pushedRouteList', () => {
  it.each([
    ['/tasks/abc123/files', '/'],
    ['/p/cezar/github/issues/142', '/github'],
    ['/github/prs/42/changes', '/github/prs'],
    ['/github/prs', null],
  ])('%s → %s', (pathname, list) => {
    expect(pushedRouteList(pathname)).toBe(list)
  })

  it('keeps the filter of a GitHub item for its list, and gives a task none', () => {
    expect(pushedRouteList('/github/prs/42', '?filter=review')).toBe('/github/prs?filter=review')
    expect(pushedRouteList('/tasks/abc123', '?tab=x')).toBe('/')
  })
})
