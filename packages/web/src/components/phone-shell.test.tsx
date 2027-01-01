import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CockpitNavigationItem } from '@open-mercato/cezar-api-client'

import { createQueryClient } from '@/api/query-client'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { setApiTransport } from '@/api/transport'
import { AppShell, type AppShellProps } from '@/components/app-shell'
import type { MobileProjectNav } from '@/components/mobile-projects'
import { visibleNavItems, workspaceNavItems } from '@/components/nav-items'
import { ThemeProvider } from '@/components/theme-provider'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { STATION_NAMES } from '@/lib/station-model'
import { makeHostProjectsEntry, makeProject } from '@/test/multi-host.testkit'
import { bundledNavigation } from '@/test/navigation.testkit'
import { failed, signalOf, SWITCH_NOW, switchNav, waits } from '@/test/project-switch.testkit'

const keyboard = vi.hoisted(() => ({ open: false }))
vi.mock('@/lib/keyboard-inset', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/keyboard-inset')>()),
  useKeyboardOpen: () => keyboard.open,
}))

/** jsdom has no layout: the sizes are checked in `e2e/mobile-projects.e2e.ts` and `e2e/mobile-tab-bar.e2e.ts`. */
const media = { desktop: false, listeners: new Set<(event: { matches: boolean }) => void>() }
beforeEach(() => {
  keyboard.open = false
  media.desktop = false
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({
    get matches() { return media.desktop },
    addEventListener: (_: string, listener: (event: { matches: boolean }) => void) => media.listeners.add(listener),
    removeEventListener: (_: string, listener: (event: { matches: boolean }) => void) => media.listeners.delete(listener),
  }))
  vi.useFakeTimers({ toFake: ['Date'], now: SWITCH_NOW })
  setApiTransport(() => new Promise(() => {}))
})
afterEach(() => { cleanup(); resetHostContextForTests(); media.listeners.clear(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear() })

const OPEN = [makeProject('x', 'parcel-pilot'), makeProject('alpha'), makeProject('beta')]
const NAV = switchNav({
  projects: OPEN, signals: { x: signalOf({ needsYou: 9 }), alpha: failed(60), beta: waits(20, 2) },
  hosts: [makeHostProjectsEntry('h1', 'connected', [makeProject('far')], 'Lab')], remote: { h1: { far: waits(3) } },
})

let navigate: NavigateFunction
function Path() {
  navigate = useNavigate()
  return <p data-slot="path">{useLocation().pathname}</p>
}

function show(entry = '/p/x/working', props: Partial<AppShellProps> = {}) {
  const client = createQueryClient()
  client.setQueryData(queryKeys.health, { bootProject: 'x', repo: { name: 'x', root: '/work/x', branch: 'main' }, capabilities: { localHandoff: true } })
  client.setQueryData(workspaceQueryKeys.projects, { bootProject: 'x', projects: OPEN })
  const page = (over: Partial<AppShellProps> = {}) => (
    <QueryClientProvider client={client}><ThemeProvider><MemoryRouter initialEntries={[entry]}>
      <AppShell navigation={bundledNavigation()} mobileProjects={NAV} {...props} {...over}><Path /></AppShell>
    </MemoryRouter></ThemeProvider></QueryClientProvider>
  )
  const { rerender } = render(page())
  return (over: Partial<AppShellProps>) => rerender(page(over))
}

const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="${name}"]`)
const path = () => slot('path')?.textContent
const bar = () => slot('mobile-top-bar')!
const tabs = () => [...slot('mobile-tab-bar')!.children].map((tab) => tab.getAttribute('data-tab'))
const switchButton = () => within(bar()).getByRole('button', { name: /^Switch project/, hidden: true })
const groundTab = () => slot('mobile-tab-bar')!.querySelector<HTMLButtonElement>('[data-tab="ground"]')!
const SHEETS = [
  { name: 'Switch project', button: switchButton, sheet: () => slot('project-switch-sheet'), first: () => within(slot('project-switch-sheet')!).getByRole('textbox') },
  { name: 'Ground', button: groundTab, sheet: () => slot('ground-sheet'), first: () => within(slot('ground-sheet')!).getAllByRole('link')[0] },
]
const openGround = () => { fireEvent.click(groundTab()); return within(slot('ground-sheet')!) }
const openSwitch = () => { fireEvent.click(switchButton()); return within(slot('project-switch-sheet')!) }
/** Radix listens for a press outside only from the next macrotask on. */
const settle = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 0) }))

describe('the top bar of a list screen', () => {
  it('names the project and has the search and New task', () => {
    show()
    expect(switchButton().getAttribute('aria-label')).toBe(`Switch project: ${location.host} / parcel-pilot`)
    expect(within(bar()).getByRole('button', { name: 'Find a task or page' })).toBeTruthy()
    expect(within(bar()).getByRole('link', { name: 'New task' }).getAttribute('href')).toBe('/p/x/new')
  })

  it.each(['/needs-you', '/working', '/finished', '/tools', '/settings/global/projects', '/Settings/Global/projects'])('names All hosts on %s, and never the boot repository', (entry) => {
    show(entry, { repo: { name: 'boot-repo', branch: 'main' } })
    expect(switchButton().getAttribute('aria-label')).toBe('Switch project: All hosts')
    expect(bar().textContent).not.toMatch(/boot-repo|main/)
  })

  it.each([
    { registry: 'the registry', props: {}, name: 'parcel-pilot' },
    { registry: 'the repository before the registry loads', props: { mobileProjects: null, repo: { name: 'boot-repo', branch: 'main' } }, name: 'boot-repo' },
  ])('takes the name from $registry', ({ props, name }) => {
    show('/p/x/working', props)
    expect(switchButton().getAttribute('aria-label')).toBe(`Switch project: ${location.host} / ${name}`)
  })

  it('keeps the main host across workspace tabs and offers the combined view from the sheet', () => {
    show('/needs-you?scope=local')
    expect(switchButton().getAttribute('aria-label')).toBe(`Switch project: ${location.host} / All projects`)
    expect(slot('mobile-tab-bar')!.querySelector('[data-tab="/working"]')?.getAttribute('href')).toBe('/working?scope=local')
    expect(openSwitch().getByRole('link', { name: /^All hosts/ }).getAttribute('href')).toBe('/needs-you')
  })

  it('names an unknown project by its address, never by another project', () => {
    show('/p/gone/working', { repo: { name: 'boot-repo', branch: 'main' } })
    expect(switchButton().getAttribute('aria-label')).toBe(`Switch project: ${location.host} / gone`)
  })

  it.each([
    { where: 'a project', entry: '/p/x/working', name: '3 tasks in other projects need you, 1 failed result unread in other projects' },
    { where: 'All projects, where Tower counts the decisions of other hosts', entry: '/working', name: undefined },
  ])('has the elsewhere counts on $where, without the counts of the open scope', ({ entry, name }) => {
    show(entry)
    expect(slot('elsewhere-chip')?.getAttribute('aria-label')).toBe(name)
  })

  it.each([
    { when: 'nothing elsewhere needs the user', nav: switchNav({ projects: OPEN, signals: { x: waits(1) } }) },
    { when: 'the activity is unknown', nav: switchNav({ projects: OPEN, signals: null }) },
  ])('has no elsewhere chip while $when', ({ nav }) => {
    show('/p/x/working', { mobileProjects: nav })
    expect(slot('elsewhere-chip')).toBeNull()
  })

  it.each([
    { screen: 'a list screen', entry: '/p/x/working', open: false },
    { screen: 'a pushed screen', entry: '/p/x/tasks/open', open: false },
    { screen: 'a pushed screen with the keyboard open', entry: '/p/x/tasks/open', open: true },
  ])('has no edge line, glow or note on $screen, whatever waits and arrives', ({ entry, open }) => {
    keyboard.open = open
    const update = show(entry, { stationData: ONE_WAITS })
    update({ stationData: TWO_WAIT })
    for (const name of ['tower-edge', 'tower-glow', 'arrival-note']) expect(slot(name)).toBeNull()
  })
})

const ask = (key: string) => ({ key, task: key, title: key, kind: 'Permission', since: new Date(SWITCH_NOW - 14 * 60_000).toISOString(), askedAt: new Date(SWITCH_NOW).toISOString() })
/** The open task and one other wait. The other one asks for two decisions. */
const TWO_WAIT = { counts: signalOf({ needsYou: 3 }), signal: signalOf({ needsYou: 2 }), decisions: [ask('a'), ask('b'), ask('c')], waitingTaskIds: ['open', 'other'] }

const ONE_WAITS = { ...TWO_WAIT, decisions: [ask('a')], waitingTaskIds: ['open'] }

describe('the counts for each server and route (hearsay-tools/squawk#4882)', () => {
  // The open server holds api (2) and web (1); This server has cezar (3); api (5) of alpha and
  // beta-app (2) of beta are on connected hosts.
  const needs = (needsYou: number) => signalOf({ needsYou })
  const nav = (): MobileProjectNav => ({
    projects: [makeProject('api'), makeProject('web')],
    signals: new Map([['api', needs(2)], ['web', needs(1)]]),
    hostsData: {
      localProjects: [makeProject('cezar')],
      hosts: [makeHostProjectsEntry('alpha', 'connected', [makeProject('api')]), makeHostProjectsEntry('beta', 'connected', [makeProject('beta-app')])],
      hostSignals: {
        local: { known: true, byProject: new Map([['cezar', needs(3)]]) },
        knownHosts: new Set(['alpha', 'beta']),
        byHost: new Map([['alpha', new Map([['api', needs(5)]])], ['beta', new Map([['beta-app', needs(2)]])]]),
      },
    },
  })

  // Tower of a workspace page counts every connected host at the root, and only the open server under a host.
  it.each([
    { page: 'a project page', prefix: '', at: '/p/api/needs-you', working: '/p/api/working', elsewhere: 1 + 5 + 2 },
    { page: 'a workspace page', prefix: '', at: '/tools', working: '/working', elsewhere: null },
    { page: 'a project page of a host', prefix: '/h/alpha', at: '/p/api/needs-you', working: '/h/alpha/p/api/working', elsewhere: 1 + 3 + 2 },
    { page: 'a workspace page of a host', prefix: '/h/alpha', at: '/tools', working: '/h/alpha/working', elsewhere: 3 + 2 },
  ])('opens $working and counts $elsewhere elsewhere on $page', ({ prefix, at, working, elsewhere }) => {
    if (prefix) initHostContext({ pathname: `${prefix}${at}` })
    render(
      <ThemeProvider><MemoryRouter basename={prefix || '/'} initialEntries={[`${prefix}${at}`]}>
        <AppShell mobileProjects={nav()}><p>page</p></AppShell>
      </MemoryRouter></ThemeProvider>,
    )
    expect(slot('mobile-tab-bar')!.querySelector('[data-tab="/working"]')?.getAttribute('href')).toBe(working)
    expect(slot('elsewhere-chip')?.textContent).toBe(elsewhere === null ? undefined : `${elsewhere}elsewhere`)
  })
})

describe('the chip of a pushed screen', () => {
  const chip = () => slot('others-waiting')

  it('keeps the single-server task bar compact', () => {
    show('/p/x/tasks/open', { mobileProjects: switchNav({ projects: OPEN }) })
    expect(slot('mobile-task-scope')).toBeNull()
  })

  it('identifies a remote task before the host list loads', () => {
    initHostContext({ pathname: '/h/lab/p/x/tasks/open' })
    show('/p/x/tasks/open', { mobileProjects: switchNav({ projects: OPEN }) })
    expect(slot('mobile-task-scope')?.textContent).toBe('lab/parcel-pilot')
  })

  it('counts tasks, not decisions: one other task that asks for two decisions gives a diamond and 1', () => {
    show('/p/x/tasks/open', { stationData: TWO_WAIT })
    expect([chip()?.textContent, chip()?.querySelector('[data-glyph="diamond"]') !== null]).toEqual(['1', true])
    expect(chip()?.getAttribute('aria-label')).toBe('1 other task needs you: open Tower')
    expect(slot('mobile-tab-bar')).toBeNull()
    expect(slot('mobile-task-scope')?.textContent).toBe(`${location.host}/parcel-pilot`)
  })

  it('counts every waiting task on a screen that is no task, and opens Tower', () => {
    show('/p/x/github/issues/4', { stationData: TWO_WAIT })
    expect(chip()?.getAttribute('aria-label')).toBe('2 other tasks need you: open Tower')
    fireEvent.click(chip()!)
    expect(path()).toBe('/p/x/needs-you')
  })

  it.each([
    { when: 'only the open task waits', data: { ...TWO_WAIT, waitingTaskIds: ['open'] }, open: false },
    { when: 'the tasks have not loaded', data: undefined, open: false },
    { when: 'the keyboard is open', data: TWO_WAIT, open: true },
  ])('is absent while $when', ({ data, open }) => {
    keyboard.open = open
    show('/p/x/tasks/open', { stationData: data })
    expect(chip()).toBeNull()
    expect(slot('mobile-back')).not.toBeNull()
  })
})

describe('the focus after the project switch closes', () => {
  const chip = () => slot('elsewhere-chip')!
  it.each([{ opener: 'the project name', control: switchButton }, { opener: 'the counts chip', control: chip }])('goes back to $opener', async ({ control }) => {
    show()
    fireEvent.click(control())
    await settle()
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(slot('project-switch-sheet')).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(control()))
  })
})

describe.each(SHEETS)('the $name sheet', ({ name, button, sheet, first }) => {
  const open = () => { button().focus(); fireEvent.click(button()) }

  it('is a named dialog that its control opens and announces', () => {
    show()
    expect([sheet(), button().getAttribute('aria-haspopup'), button().getAttribute('aria-expanded')]).toEqual([null, 'dialog', 'false'])
    open()
    expect(screen.getByRole('dialog', { name })).toBe(sheet())
    expect(button().getAttribute('aria-expanded')).toBe('true')
    // Radix hides the page behind a modal dialog from assistive technology.
    expect(slot('app-shell')!.closest('[aria-hidden="true"]')).not.toBeNull()
    expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1)
  })

  it('takes the focus on its first control, and Escape closes it and gives the focus back', async () => {
    show()
    open()
    await waitFor(() => expect(document.activeElement).toBe(first()))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(sheet()).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(button()))
  })

  it('closes on a tap on the overlay', async () => {
    show()
    open()
    await settle()
    // A whole tap: Radix dismisses on the click that follows the press.
    fireEvent.pointerDown(slot('sheet-overlay')!)
    fireEvent.click(slot('sheet-overlay')!)
    await waitFor(() => expect(sheet()).toBeNull())
  })

  it('closes when the window becomes a desktop window', async () => {
    show()
    open()
    act(() => { media.desktop = true; for (const listener of media.listeners) listener({ matches: true }) })
    await waitFor(() => expect(sheet()).toBeNull())
  })

  it('closes on Back, and stays closed on the page before', async () => {
    show()
    act(() => { void navigate('/p/x/finished') })
    open()
    act(() => { void navigate(-1) })
    await waitFor(() => expect(sheet()).toBeNull())
    expect(path()).toBe('/p/x/working')
  })

  it.each([
    { from: '/p/default/', to: '/p/boot-repo/', replace: true, stays: true },
    { from: '/p/boot-repo/', to: '/p/boot-repo/needs-you', replace: true, stays: true },
    { from: '/p/default/', to: '/p/boot-repo/needs-you', replace: true, stays: true },
    { from: '/p/x/finished', to: '/p/x/finished?q=parser', replace: true, stays: true },
    { from: '/p/x/finished', to: '/p/x/finished?q=parser', replace: false, stays: false },
    { from: '/p/default/', to: '/p/other-repo/', replace: false, stays: false },
    { from: '/p/default/', to: '/p/boot-repo/tasks', replace: true, stays: false },
  ])('stays open only for a rewrite of the same page (hearsay-tools/cezarion#1129): $from to $to, replace $replace', async ({ from, to, replace, stays }) => {
    show(from)
    open()
    await settle()
    act(() => { void navigate(to, { replace }) })
    await settle()
    expect([path(), sheet() !== null]).toEqual([to.split('?')[0], stays])
  })

  // Rule: Touch and phone rules (styles/accessibility.css): chrome clears the safe-area insets.
  it('clears the home indicator', () => {
    show()
    open()
    expect(sheet()!.className).toContain('pb-[env(safe-area-inset-bottom)]')
  })
})

describe('the project switch sheet', () => {
  /** The rows under This server, without the groups above it. */
  const underHost = () => within(openSwitch().getByRole('region', { name: location.host }))

  it('opens a project, and a verified one through the shell', async () => {
    const onSwitchProject = vi.fn()
    show('/p/x/working', { projectSwitch: { projectTarget: (id) => ({ href: `/p/${id}/working`, verify: id === 'beta' }), onSwitchProject } })
    fireEvent.click(underHost().getByRole('link', { name: /beta/ }))
    expect([onSwitchProject.mock.calls, path()]).toEqual([[['beta']], '/p/x/working'])
    await waitFor(() => expect(slot('project-switch-sheet')).toBeNull())
    fireEvent.click(underHost().getByRole('link', { name: /alpha/ }))
    expect(path()).toBe('/p/alpha/working')
    await waitFor(() => expect(slot('project-switch-sheet')).toBeNull())
  })

  it('is the way to every project and host, All projects, Add project and the menu of the open project', async () => {
    show()
    const sheet = openSwitch()
    expect([...document.querySelectorAll('[data-slot="switch-host"] [data-slot="switch-project"]')].map((row) => row.getAttribute('data-project-id')).sort()).toEqual(['alpha', 'beta', 'far', 'x'])
    expect(sheet.getAllByRole('link', { name: /^All projects/ }).map((link) => link.getAttribute('href'))).toEqual(['/working?scope=local', '/h/h1/working'])
    expect(sheet.getByRole('button', { name: 'Add project' })).toBeTruthy()
    fireEvent.pointerDown(sheet.getByRole('button', { name: 'Project menu' }), { button: 0, ctrlKey: false })
    expect(await screen.findByRole('menuitem', { name: /Mark all read/ })).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeTruthy()
  })

  it('has All projects and Add project with one project too', () => {
    show('/p/x/working', { mobileProjects: switchNav({ projects: OPEN.slice(0, 1) }) })
    const sheet = openSwitch()
    expect(sheet.getByRole('link', { name: /^All projects/ })).toBeTruthy()
    expect(sheet.getByRole('button', { name: 'Add project' })).toBeTruthy()
  })
})

describe('the Ground sheet', () => {
  it.each([
    { row: 'Workflows', to: '/p/x/workflows' },
    { row: 'Settings', to: '/p/x/settings' },
    { row: 'Tools', to: '/tools' },
    { row: 'Global settings', to: '/settings/global/appearance' },
  ])('opens $row and closes', async ({ row, to }) => {
    show()
    fireEvent.click(openGround().getByRole('link', { name: row }))
    expect(path()).toBe(to)
    await waitFor(() => expect(slot('ground-sheet')).toBeNull())
  })

  it('closes on a tap on the page that is open already', async () => {
    show('/tools')
    expect(groundTab().getAttribute('aria-current')).toBe('page')
    const row = openGround().getByRole('link', { name: 'Tools' })
    expect(row.getAttribute('aria-current')).toBe('page')
    fireEvent.click(row)
    await waitFor(() => expect(slot('ground-sheet')).toBeNull())
  })

  it('has the theme, which leaves it open, and the version with its update', () => {
    show('/p/x/working', { version: '1.0.0', latestVersion: '1.2.0' })
    const sheet = openGround()
    fireEvent.click(sheet.getByRole('button', { name: 'Theme: dark. Switch to system.' }))
    expect(sheet.getByRole('button', { name: 'Theme: system. Switch to light.' }).textContent).toBe('Theme · System')
    expect(slot('ground-sheet')!.querySelector('[data-slot="version-chip"]')?.getAttribute('title')).toBe('v1.0.0 — update available: v1.2.0')
    expect(sheet.queryByRole('button', { name: /update available|restart/i })).toBeNull()
  })

  it.each([{ problem: 'No agent CLI', name: 'Tools, needs setup' }, { problem: null, name: 'Tools' }])('says why no task can start on the Tools row: $problem', ({ problem, name }) => {
    show('/p/x/working', { toolsProblem: problem })
    expect(openGround().getByRole('link', { name }).querySelector('[data-slot="ground-tools-dot"]') !== null).toBe(problem !== null)
  })

  it('names the group of the project as the bar names the project', () => {
    show()
    expect(openGround().getByRole('group', { name: 'parcel-pilot' })).toBeTruthy()
  })
})

const plugin = (id: string, over: Partial<CockpitNavigationItem>): CockpitNavigationItem => ({
  id, scope: 'project', order: 35, label: id, icon: 'file-text', target: { kind: 'page', path: `/${id}` }, ...over,
})
const PLUGINS = (['project', 'workspace'] as const).flatMap((scope) => ([undefined, 'tab', 'more', 'secondary'] as const).flatMap((mobile) => [
  plugin(`${scope}-${mobile}-page`, { scope, mobile }),
  plugin(`${scope}-${mobile}-link`, { scope, mobile, target: { kind: 'route', path: `/api/v1/${scope}-${mobile}` } }),
  // Before every station in the order: they must take no tab from one.
  plugin(`${scope}-${mobile}-first`, { scope, mobile, order: 1 }),
  plugin(`${scope}-${mobile}-second`, { scope, mobile, order: 2 }),
]))

/** The addresses that the phone opens: its tabs and the rows of its Ground sheet. */
function reach(): string[] {
  const links = [...slot('mobile-tab-bar')!.querySelectorAll('a')]
  openGround()
  return [...links, ...slot('ground-sheet')!.querySelectorAll('a')].map((link) => link.getAttribute('href')!).sort()
}

describe('every page that the drawer and the More sheet had', () => {
  it.each([true, false])('has one way in from a project, plugin pages of both scopes included (forge %s)', (forgeAvailable) => {
    show('/p/x/working', { navigation: PLUGINS, forgeAvailable })
    const project = visibleNavItems({ forge: forgeAvailable, navigation: PLUGINS })
    const workspace = workspaceNavItems(PLUGINS).filter((item) => !(item.id in STATION_NAMES))
    expect(workspace.length).toBeGreaterThan(8)
    expect(reach()).toEqual([
      ...project.map((item) => item.external ? item.to : `/p/x${item.to}`), ...workspace.map((item) => item.to),
    ].sort())
  })

  it('has one way in from All projects', () => {
    show('/working', { navigation: PLUGINS })
    expect(reach()).toEqual(workspaceNavItems(PLUGINS).map((item) => item.to).sort())
  })

  // The tab bar was absent here (hearsay-tools/squawk#4564): the drawer was the only way to Tools.
  it.each(['/', '/tools', '/settings/global/projects'])('is reachable on a server without a project, at %s', (entry) => {
    show(entry, { hasProjects: false, mobileProjects: switchNav({ projects: [] }) })
    expect(tabs()).toEqual(['/needs-you', '/working', '/finished', 'ground'])
    expect(within(bar()).queryByRole('link', { name: 'New task' })).toBeNull()
    expect(openGround().getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['/tools', '/hosts', '/settings/global/appearance'])
  })
})
