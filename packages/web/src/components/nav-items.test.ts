// @vitest-environment node

import { describe, expect, it } from 'vitest'

import { NAV_ITEMS, activeNavItem, activeNavPath, isPushedRoute, pushedRouteList, visibleNavItems } from './nav-items'
import { bundledNavigation } from '@/test/navigation.testkit'

/** Which nav item owns a URL. This is the rule that decides what the user sees lit up, and it
 *  is not a plain equality check — items own areas, and the Settings area nests. */
describe('activeNavPath', () => {
  const cases: Array<[pathname: string, active: string | null]> = [
    // Needs you, Working, and Finished replace Tasks and Activity in core nav (hearsay-tools/squawk#5453).
    ['/needs-you', '/needs-you'],
    ['/working', '/working'],
    ['/finished', '/finished'],
    // Tasks detail routes no longer have a top-level Tasks nav item.
    ['/', null],
    ['/tasks/abc123', null],
    ['/tasks/abc123/changes', null],
    ['/tasks/abc123/files', null],

    ['/inbox', null],
    ['/activity', null],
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
      expect(activeNavPath(pathname, visibleNavItems({ forge: true, navigation: bundledNavigation() }))).toBe(active)
    })
  }

})

describe('activeNavItem', () => {
  it('returns the item, so the mobile bar can title itself', () => {
    expect(activeNavItem('/working')?.label).toBe('Working')
    expect(activeNavItem('/finished')?.label).toBe('Finished')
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

describe('visibleNavItems', () => {
  it('starts with core only and clears contributions on an empty answer', () => {
    for (const navigation of [undefined, []]) {
      expect(visibleNavItems({ navigation }).map(item => item.label)).toEqual(['Needs you', 'Working', 'Finished', 'Git', 'Skills', 'Workflows', 'Settings'])
    }
  })

  it('merges by order and id, isolates scopes, and never selects a handler as a page', () => {
    const navigation = bundledNavigation()
    for (const id of ['z', 'a']) navigation.push({ id, label: id, order: 12, scope: 'project', icon: 'unknown', target: { kind: 'route', path: `/api/v1/${id}` } })
    const items = visibleNavItems({ navigation, forge: true })
    expect(items.map(item => item.label)).toEqual(['Needs you', 'a', 'z', 'Working', 'Finished', 'Git', 'GitHub', 'Automations', 'Skills', 'Workflows', 'Reports', 'Settings'])
    expect(activeNavItem('/automations/a/log', items)?.label).toBe('Automations')
    expect(activeNavItem('/automations-extra', items)).toBeNull()
    expect(activeNavItem('/api/v1/z', items)).toBeNull()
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
    ['/tasks/abc123/files', '/needs-you'],
    ['/Tasks/abc123/files', '/needs-you'],
    ['/p/cezar/github/issues/142', '/github'],
    ['/p/cezar/GitHub/Issues/142', '/github'],
    ['/github/prs/42/changes', '/github/prs'],
    ['/GitHub/PRs/42/changes', '/github/prs'],
    ['/github/prs', null],
  ])('%s → %s', (pathname, list) => {
    expect(pushedRouteList(pathname)).toBe(list)
  })

  it('keeps the filter of a GitHub item for its list, and gives a task none', () => {
    expect(pushedRouteList('/github/prs/42', '?filter=review')).toBe('/github/prs?filter=review')
    expect(pushedRouteList('/tasks/abc123', '?tab=x')).toBe('/needs-you')
  })
})
