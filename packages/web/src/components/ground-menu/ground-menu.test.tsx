import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CockpitNavigationItem, HealthResponse } from '@open-mercato/cezar-api-client'

import { groundGroups } from '@/components/ground-menu/ground-groups'
import { GroundList } from '@/components/ground-menu/ground-list'
import { GroundMenu } from '@/components/ground-menu/ground-menu'
import { visibleNavItems, workspaceNavItems } from '@/components/nav-items'
import { GroundButton } from '@/components/station-bar/bar-controls'
import { ThemeProvider } from '@/components/theme-provider'
import { toolsBlocker } from '@/lib/tool-status'
import { useBarPanels } from '@/lib/use-bar-panels'
import { STATION_IDS, stationsOf } from '@/lib/station-model'
import { RUNNERS_RESPONSE } from '@/test/runners.testkit'

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear() })

const plugin = (id: string, scope: CockpitNavigationItem['scope'], order: number, over: Partial<CockpitNavigationItem> = {}): CockpitNavigationItem => ({
  id, scope, order, label: id, icon: 'file-text', target: { kind: 'page', path: `/${id}` }, ...over,
})
const PLUGINS = [
  plugin('late', 'project', 65), plugin('early', 'project', 35), plugin('costs', 'workspace', 95), plugin('usage', 'workspace', 20),
  plugin('manual', 'workspace', 96, { target: { kind: 'route', path: '/api/v1/manual' } }),
]
const groupsAt = (pathname: string, navigation: readonly CockpitNavigationItem[] = PLUGINS, project: { name: string } | null = { name: 'parcel-pilot' }) => groundGroups({
  project, pathname, projectItems: visibleNavItems({ forge: true, navigation }), workspaceItems: workspaceNavItems(navigation),
})

describe('the rows', () => {
  const kinds = (['project', 'workspace'] as const).flatMap((scope) => ([undefined, 'tab', 'primary', 'secondary'] as CockpitNavigationItem['mobile'][]).map((mobile) => ({ scope, mobile })))
  const navigation = kinds.flatMap(({ scope, mobile }, index) => [
    plugin(`page-${index}`, scope, index * 12, { mobile }),
    plugin(`route-${index}`, scope, index * 12, { mobile, target: { kind: 'route', path: `/api/v1/r${index}` } }),
    // A plugin may reuse the id of a station.
    ...STATION_IDS.map((id) => plugin(id, scope, index, { mobile, target: { kind: 'page', path: `/plugin-${id}-${index}` } })),
  ])

  it.each([
    { scope: 'project', forge: true }, { scope: 'project', forge: false }, { scope: 'workspace', forge: false },
  ] as const)('make every $scope item exactly one of a station or a Ground row (forge $forge)', ({ scope, forge }) => {
    const projectItems = visibleNavItems({ forge, navigation })
    const workspaceItems = workspaceNavItems(navigation)
    const items = scope === 'project' ? projectItems : workspaceItems
    const stations = stationsOf({ items, counts: undefined, decisions: undefined, now: 0 }).map(({ id, to }) => `${id} ${to}`)
    const rows = groundGroups({ project: { name: 'x' }, projectItems, workspaceItems, pathname: '/' }).find((group) => group.scope === scope)?.items.map(({ id, to }) => `${id} ${to}`) ?? []
    expect(items.length).toBeGreaterThan(kinds.length)
    expect([...stations, ...rows].sort()).toEqual(items.map(({ id, to }) => `${id} ${to}`).sort())
    expect(stations).toEqual(STATION_IDS.filter((id) => id !== 'github' || forge).map((id) => `${id} /${id}`))
  })

  it('has each plugin item in the group of its scope, by order', () => {
    expect(groupsAt('/').map(({ label, items }) => [label, ...items.map((item) => item.label)])).toEqual([
      ['parcel-pilot', 'Git', 'early', 'Skills', 'late', 'Workflows', 'Settings'],
      ['Workspace', 'usage', 'Tools', 'Hosts', 'Global settings', 'costs', 'manual'],
    ])
  })

  it('has only the workspace pages on All projects', () => {
    expect(groupsAt('/tools', PLUGINS, null).map(({ scope }) => scope)).toEqual(['workspace'])
  })

  it.each([
    { path: '/p/x/settings/agents', current: ['Settings', undefined] },
    { path: '/settings/global/appearance', current: [undefined, 'Global settings'] },
    { path: '/p/x/early', current: ['early', undefined] },
    { path: '/p/x/needs-you', current: [undefined, undefined] },
    { path: '/tools', current: [undefined, 'Tools'] },
  ])('mark only the open page: $path', ({ path, current }) => {
    expect(groupsAt(path).map((group) => group.current?.label)).toEqual(current)
  })
})

function Path() {
  return <p data-slot="path">{useLocation().pathname}</p>
}

const review = vi.fn()
function Menu({ toolsProblem }: { toolsProblem: string | null }) {
  const { openPanel, onOpenPanel } = useBarPanels()
  return (
    <GroundMenu
      openPanel={openPanel} onOpenPanel={onOpenPanel} onReview={review} groups={groupsAt(useLocation().pathname)} toolsProblem={toolsProblem} version="1.2.0" latestVersion="1.3.0"
      button={<GroundButton current={false} open={openPanel === 'ground'} />}
    />
  )
}

function show(toolsProblem: string | null = null) {
  render(<ThemeProvider><MemoryRouter initialEntries={['/p/x/git']}><Menu toolsProblem={toolsProblem} /><Path /></MemoryRouter></ThemeProvider>)
  const button = screen.getByRole('button', { name: 'Ground' })
  fireEvent.keyDown(button, { key: 'Enter' })
  return button
}

const slot = (name: string) => document.querySelector(`[data-slot="${name}"]`)

describe('the menu', () => {
  it('names its groups, marks the open page and shows the version', () => {
    show()
    expect(screen.getAllByRole('group').map((group) => group.getAttribute('aria-labelledby')).map((id) => document.getElementById(id ?? '')?.textContent)).toEqual(['parcel-pilot', 'Workspace', 'Squawk'])
    expect(screen.getByRole('menuitem', { name: 'Git' }).getAttribute('aria-current')).toBe('page')
    expect(document.querySelectorAll('[role="menuitem"][aria-current]')).toHaveLength(1)
    expect(slot('version-chip')?.getAttribute('title')).toBe('v1.2.0 — update available: v1.3.0')
  })

  it.each([
    { name: 'Skills', path: '/p/x/skills' },
    { name: 'Tools', path: '/tools' },
  ])('opens $name in its scope, and closes', ({ name, path }) => {
    show()
    fireEvent.click(screen.getByRole('menuitem', { name }))
    expect([slot('path')?.textContent, screen.queryByRole('menu')]).toEqual([path, null])
  })

  it('opens a plugin route in a new tab', () => {
    show()
    const row = screen.getByRole('menuitem', { name: 'manual' })
    expect([row.getAttribute('href'), row.getAttribute('target')]).toEqual(['/api/v1/manual', '_blank'])
  })

  it('closes for review without navigating or changing the chip', () => {
    show()
    const group = screen.getByRole('group', { name: 'Squawk' })
    expect(slot('version-chip')?.getAttribute('data-update-available')).toBe('true')
    fireEvent.click(within(group).getByRole('menuitem', { name: 'Review updates' }))
    expect(review).toHaveBeenCalledOnce()
    expect([slot('path')?.textContent, screen.queryByRole('menu')]).toEqual(['/p/x/git', null])
  })

  it('stays open when the theme changes', () => {
    show()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Theme: dark. Switch to system.' }))
    expect(screen.getByRole('menuitem', { name: 'Theme: system. Switch to light.' })).toBeTruthy()
  })

  it('closes on Escape', () => {
    show()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
  })
})

describe('the Tools row', () => {
  const health = (claude: boolean, codex: boolean, defaultRunner = 'claude') => ({
    defaultRunner, checks: [{ name: 'claude', available: claude }, { name: 'codex', available: codex }],
  }) as HealthResponse

  it.each([
    { name: 'no agent CLI', state: health(false, false), warns: true },
    { name: 'not the default runner', state: health(true, false, 'codex'), warns: true },
    { name: 'the default runner', state: health(true, false), warns: false },
  ])('has the warning dot when the check finds $name: $warns', ({ state, warns }) => {
    show(toolsBlocker(state, RUNNERS_RESPONSE))
    const row = screen.getByRole('menuitem', { name: warns ? 'Tools, needs setup' : 'Tools' })
    expect(row.querySelector('[data-slot="ground-tools-dot"]') !== null).toBe(warns)
    expect(document.querySelectorAll('[data-slot="ground-tools-dot"]')).toHaveLength(warns ? 1 : 0)
  })
})

it('has the same rows outside a menu', () => {
  render(<ThemeProvider><MemoryRouter initialEntries={['/p/x/git']}><GroundList groups={groupsAt('/p/x/git')} toolsProblem={null} version={null} latestVersion={null} /></MemoryRouter></ThemeProvider>)
  const workspace = screen.getByRole('group', { name: 'Workspace' })
  expect(within(workspace).getAllByRole('link').map((link) => link.textContent)).toEqual(['usage', 'Tools', 'Hosts', 'Global settings', 'costs', 'manual'])
  expect(slot('version-chip')).toBeNull()
})
