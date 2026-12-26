import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate, type NavigateFunction } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import type { CockpitNavigationItem } from '@open-mercato/cezar-api-client'

import { createQueryClient } from '@/api/query-client'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { setApiTransport } from '@/api/transport'
import { AppShell, type AppShellProps } from '@/components/app-shell'
import { CommandPalette } from '@/components/command-palette'
import { visibleNavItems, workspaceNavItems } from '@/components/nav-items'
import { resetToasts, Toaster } from '@/components/ui/toaster'
import { ThemeProvider } from '@/components/theme-provider'
import { THREAD_TASK_LIST_QUERY, THREAD_TASK_LIST_STORAGE_KEY } from '@/lib/thread-task-list'
import { UNSAVED_INPUT_NOTICE } from '@/lib/unsaved-input'
import { trackTyping, useUnsentDraft } from '@/lib/version-reload'
import { DESKTOP_MEDIA_QUERY } from '@/lib/use-desktop'
import { makeHostProjectsEntry, makeProject } from '@/test/multi-host.testkit'
import { bundledNavigation } from '@/test/navigation.testkit'
import { failed, signalOf, SWITCH_NOW, switchNav, waits } from '@/test/project-switch.testkit'

/** jsdom has no layout: the widths are checked in `e2e/desktop-shell.e2e.ts`. */
const media = { desktop: true, wide: true, listeners: new Set<() => void>() }
const matches = (query: string) => query === DESKTOP_MEDIA_QUERY ? media.desktop : query === THREAD_TASK_LIST_QUERY && media.desktop && media.wide
const resize = (wide: boolean) => act(() => { media.wide = wide; media.listeners.forEach((listener) => listener()) })
beforeEach(() => {
  Object.assign(media, { desktop: true, wide: true })
  // jsdom has no scrollIntoView. The switch panel scrolls to the host of the chip that opened it.
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
  vi.stubGlobal('matchMedia', (query: string) => ({
    get matches() { return matches(query) },
    // The theme listens too, and reads the event.
    addEventListener: (_: string, listener: (event: { matches: boolean }) => void) => media.listeners.add(() => listener({ matches: matches(query) })),
    removeEventListener: () => {},
  }))
  vi.useFakeTimers({ toFake: ['Date'], now: SWITCH_NOW })
  setApiTransport(() => new Promise(() => {}))
})
afterEach(() => { act(resetToasts); cleanup(); media.listeners.clear(); vi.useRealTimers(); vi.unstubAllGlobals(); localStorage.clear() })

const OPEN = [makeProject('x', 'parcel-pilot'), makeProject('alpha'), makeProject('beta')]
const NAV = switchNav({
  projects: OPEN, signals: { x: signalOf({ needsYou: 9 }), alpha: failed(60), beta: waits(20, 2) },
  hosts: [makeHostProjectsEntry('h1', 'connected', [makeProject('far')], 'Lab')], remote: { h1: { far: waits(3) } },
})
const OFFLINE = switchNav({ projects: OPEN, hosts: [makeHostProjectsEntry('h1', 'unreachable', [makeProject('far')], 'Lab')] })
const CALM = switchNav({ projects: OPEN })

const ask = (key: string) => ({ key, title: key, kind: 'Permission', since: new Date(SWITCH_NOW - 14 * 60_000).toISOString(), askedAt: new Date(SWITCH_NOW).toISOString() })
const data = (decisions: string[], over = {}) => ({
  counts: signalOf({ needsYou: decisions.length, ...over }), signal: signalOf({ needsYou: decisions.length, ...over }), decisions: decisions.map(ask), waitingTaskIds: decisions,
})

let navigate: NavigateFunction
function Path() {
  navigate = useNavigate()
  return <p data-slot="path">{useLocation().pathname}</p>
}

function shell(entry: string, props: Partial<AppShellProps>) {
  const client = createQueryClient()
  client.setQueryData(queryKeys.health, { bootProject: 'x', repo: { name: 'x', root: '/work/x', branch: 'main' }, capabilities: { localHandoff: true } })
  client.setQueryData(workspaceQueryKeys.projects, { bootProject: 'x', projects: OPEN })
  const page = (over: Partial<AppShellProps> = {}) => (
    <QueryClientProvider client={client}><ThemeProvider><MemoryRouter initialEntries={[entry]}>
      <AppShell navigation={bundledNavigation()} mobileProjects={NAV} taskList={<p data-slot="tasks">Tasks</p>} {...props} {...over}><Path />{over.children ?? props.children}</AppShell>
    </MemoryRouter></ThemeProvider></QueryClientProvider>
  )
  const { rerender } = render(page())
  return (over: Partial<AppShellProps>) => rerender(page(over))
}
const show = (entry = '/p/x/working', props: Partial<AppShellProps> = {}) => shell(entry, props)

const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="${name}"]`)
const path = () => slot('path')?.textContent
const notices = () => [...document.querySelectorAll('[data-slot="toast"]')].map((notice) => notice.textContent)
const go = (to: string) => act(() => { void navigate(to) })
const press = (key: string, target: Element = document.activeElement ?? document.body) => fireEvent.keyDown(target, { key })
const bar = () => within(slot('station-bar')!)
const station = (id: string) => document.querySelector<HTMLAnchorElement>(`[data-slot="station-bar"] [data-station="${id}"]`)!
const stations = () => [...slot('station-bar')!.querySelectorAll('[data-station]')].map((link) => link.getAttribute('data-station'))
const underlined = () => slot('station-bar')!.querySelector('[data-station][aria-current="page"]')?.getAttribute('data-station') ?? null
const groundButton = () => slot('ground-button')!
const openGround = async () => { fireEvent.keyDown(groundButton(), { key: 'Enter' }); return within(await screen.findByRole('menu')) }
const switchButton = () => bar().getByRole('button', { name: /^Switch project/ })
/** Radix gives the focus back, and listens for a press outside, from the next macrotask on. */
const settle = () => act(() => new Promise<void>((resolve) => { setTimeout(resolve, 0) }))

describe('the shell from 768 px', () => {
  it('is one bar over the page: no rail, sidebar or breadcrumb, on a project page and on All projects', () => {
    for (const entry of ['/p/x/working', '/working', '/p/x/settings', '/p/x/tasks/t1']) {
      show(entry)
      expect(slot('station-bar')).not.toBeNull()
      for (const gone of ['project-rail', 'sidebar', 'desktop-breadcrumb', 'sidebar-footer']) expect(slot(gone), `${gone} at ${entry}`).toBeNull()
      cleanup()
    }
  })

  it('has no bar, edge line or task list below 768 px', () => {
    media.desktop = false
    show('/p/x/tasks/t1', { stationData: data(['a']) })
    for (const name of ['station-bar', 'tower-edge', 'thread-task-list']) expect(slot(name)).toBeNull()
  })

  it('has the bar alone at first, and the stations when the registry answers', () => {
    const update = show('/p/x/working', { navPending: 'registry' })
    expect(stations()).toEqual([])
    update({ navPending: undefined })
    expect(stations()).toEqual(['needs-you', 'working', 'finished', 'github'])
  })

  it('names the open project, and All projects on a workspace page', () => {
    show('/p/x/working')
    expect(switchButton().getAttribute('aria-label')).toBe('Switch project: parcel-pilot')
    cleanup()
    show('/working')
    expect(switchButton().getAttribute('aria-label')).toBe('Switch project: All projects')
  })

  it.each([
    { where: 'a project', entry: '/p/x/working', name: '3 tasks in other projects need you, 1 failed result unread in other projects' },
    { where: 'All projects', entry: '/working', name: '1 task on other hosts needs you' },
  ])('has the elsewhere counts on $where', ({ entry, name }) => {
    show(entry)
    expect(slot('elsewhere-chip')).not.toBeNull()
    expect(bar().getByRole('button', { name })).toBeTruthy()
  })

  it('counts the tasks of another host on All projects in the chip, and the workspace alone in the line, with no Intake', () => {
    const nav = switchNav({ projects: OPEN, hosts: [makeHostProjectsEntry('h1', 'connected', [makeProject('far')], 'Lab')], remote: { h1: { far: waits(3, 2) } } })
    const update = show('/working', { mobileProjects: nav, stationData: data([]) })
    expect(bar().getByRole('button', { name: '2 tasks on other hosts need you' }).textContent).toContain('2')
    expect([stations(), slot('tower-edge')]).toEqual([['needs-you', 'working', 'finished'], null])
    update({ stationData: data(['a']) })
    expect(slot('tower-edge')).not.toBeNull()
  })

  it('has no elsewhere chip and no host chip while nothing elsewhere needs a look', () => {
    show('/p/x/working', { mobileProjects: CALM })
    expect([slot('elsewhere-chip'), slot('host-chip')]).toEqual([null, null])
  })

  it('names an offline host', () => {
    show('/p/x/working', { mobileProjects: OFFLINE })
    expect(bar().getByRole('button', { name: 'Lab offline' })).toBeTruthy()
  })

  it('has no New task without a project, and the pages of the workspace', () => {
    show('/', { hasProjects: false, mobileProjects: switchNav({ projects: [] }), taskList: undefined })
    expect(stations()).toEqual(['needs-you', 'working', 'finished'])
    expect(bar().queryByRole('link', { name: 'New task' })).toBeNull()
  })
})

describe('the place in the bar', () => {
  it.each([
    ['/p/x/needs-you', 'needs-you'], ['/p/x/working', 'working'], ['/p/x/finished', 'finished'], ['/p/x/github/prs/7', 'github'], ['/working', 'working'],
  ])('underlines the station of %s and does not mark Ground', (entry, id) => {
    show(entry)
    expect([underlined(), groundButton().getAttribute('aria-current')]).toEqual([id, null])
  })

  it.each(['/p/x/git/commits', '/p/x/skills', '/p/x/workflows/a', '/p/x/automations', '/p/x/reports', '/p/x/settings', '/tools', '/settings/global/agents'])('marks Ground on %s and underlines no station', async (entry) => {
    show(entry)
    expect([underlined(), groundButton().getAttribute('aria-current')]).toEqual([null, 'page'])
    expect((await openGround()).getAllByRole('menuitem').filter((row) => row.getAttribute('aria-current') === 'page')).toHaveLength(1)
  })

  it('marks neither on New task, which marks its own button', () => {
    show('/p/x/new')
    expect([underlined(), groundButton().getAttribute('aria-current')]).toEqual([null, null])
    expect(bar().getByRole('link', { name: 'New task' }).getAttribute('aria-current')).toBe('page')
  })

  it('follows the state of the open task', () => {
    const update = show('/p/x/tasks/t1', { taskStation: 'working' })
    expect(underlined()).toBe('working')
    update({ taskStation: 'needs-you' })
    expect(underlined()).toBe('needs-you')
    update({ taskStation: null })
    expect(underlined()).toBeNull()
  })
})

describe('the counts and the edge line', () => {
  it.each(['/p/x/working', '/p/x/finished', '/p/x/github', '/p/x/tasks/t1', '/p/x/skills', '/tools'])('draws the pill and the line on %s while a decision waits', (entry) => {
    show(entry, { stationData: data(['a', 'b', 'c'], { inMotion: 4 }) })
    expect(station('needs-you').textContent).toBe('Tower3· 14m, 3 decisions wait, the oldest for 14 minutes')
    expect(slot('tower-edge')).not.toBeNull()
  })

  it.each([
    { where: 'its thread', entry: '/p/x/tasks/t1' },
    { where: 'its Changes page', entry: '/p/x/tasks/t1/changes' },
    { where: 'its Needs you page', entry: '/p/x/tasks/t1/needs-you' },
  ])('underlines Tower for a task that needs the user, and signals an arrival on $where, which is not Tower', ({ entry }) => {
    const update = show(entry, { taskStation: 'needs-you', stationData: data(['a']) })
    expect([underlined(), slot('tower-edge') !== null, slot('arrival-note')]).toEqual(['needs-you', true, null])
    update({ stationData: data(['a', 'b']) })
    expect([slot('tower-edge') !== null, slot('tower-glow') !== null]).toEqual([true, true])
    expect(slot('arrival-note')?.textContent).toContain('b')
  })

  it.each(['/p/x/needs-you', '/needs-you'])('has no line, glow or note on Tower itself, also when a decision arrives: %s', (entry) => {
    const update = show(entry, { stationData: data(['a']) })
    update({ stationData: data(['a', 'b']) })
    expect(station('needs-you').textContent).toContain('2 decisions wait')
    expect([underlined(), slot('tower-edge'), slot('tower-glow'), slot('arrival-note')]).toEqual(['needs-you', null, null, null])
  })

  it('announces a decision that arrives while the user is elsewhere, and not the first load', () => {
    const update = show('/p/x/working')
    update({ stationData: data(['a']) })
    expect([slot('tower-edge') !== null, slot('arrival-note')]).toEqual([true, null])
    update({ stationData: data(['a', 'b']) })
    expect(slot('arrival-note')?.textContent).toContain('b')
  })

  it('says that the counts are unknown when the tasks could not be read, and claims no zero', () => {
    show('/p/x/finished', { countsUnread: true })
    expect(['needs-you', 'working', 'finished', 'github'].map((id) => station(id).textContent)).toEqual([
      'Tower?, count unknown', 'In flight?, count unknown', 'Hangar?, count unknown', 'Intake',
    ])
    expect(slot('tower-edge')).toBeNull()
  })
})

const plugin = (id: string, scope: 'project' | 'workspace', mobile?: 'tab'): CockpitNavigationItem => ({
  id, scope, order: 35, label: id, icon: 'file-text', mobile, target: { kind: 'page', path: `/${id}` },
})

describe('the way to every page', () => {
  it.each([true, false])('is one station or one Ground row for each page, plugin pages included (forge %s)', async (forgeAvailable) => {
    const navigation = [plugin('mine', 'project', 'tab'), plugin('ours', 'workspace', 'tab')]
    show('/p/x/working', { navigation, forgeAvailable })
    expect(stations()).toEqual(['needs-you', 'working', 'finished', ...(forgeAvailable ? ['github'] : [])])
    const links = [...slot('station-bar')!.querySelectorAll('[data-station]'), ...(await openGround()).getAllByRole('menuitem').filter((row) => row.tagName === 'A')]
    const workspace = workspaceNavItems(navigation).map((item) => item.to).filter((to) => !['/needs-you', '/working', '/finished'].includes(to))
    expect(links.map((link) => link.getAttribute('href')).sort()).toEqual([
      ...visibleNavItems({ forge: forgeAvailable, navigation }).map((item) => `/p/x${item.to}`), ...workspace,
    ].sort())
  })

  it('has no project group on All projects', async () => {
    show('/working')
    expect((await openGround()).getAllByRole('group').map((group) => document.getElementById(group.getAttribute('aria-labelledby')!)?.textContent)).toEqual(['Workspace', 'Squawk'])
  })

  it('has the version, the theme and the Tools warning in the Ground menu', async () => {
    show('/p/x/working', { version: '1.0.0', latestVersion: '1.2.0', toolsProblem: 'No agent CLI' })
    const menu = await openGround()
    expect(slot('version-chip')?.getAttribute('title')).toBe('v1.0.0 — update available: v1.2.0')
    expect(menu.getByRole('menuitem', { name: 'Tools, needs setup' })).toBeTruthy()
    expect(menu.getByRole('menuitem', { name: /^Theme/ })).toBeTruthy()
  })
})

describe('the focus after a panel closes', () => {
  const chip = () => slot('station-bar')!.querySelector<HTMLElement>('[data-slot="elsewhere-chip"]')!
  it.each([
    { opener: 'the project name', control: switchButton, nav: NAV },
    { opener: 'the counts chip', control: chip, nav: NAV },
    { opener: 'the host chip', control: () => slot('host-chip')!, nav: OFFLINE },
    { opener: 'the Ground button', control: groundButton, nav: NAV },
  ])('goes back to $opener', async ({ control, nav }) => {
    show('/p/x/working', { mobileProjects: nav })
    if (control() === groundButton()) await openGround()
    else fireEvent.click(control())
    await settle()
    expect(control().getAttribute('aria-expanded')).toBe('true')
    press('Escape')
    await waitFor(() => expect(document.activeElement).toBe(control()))
    expect(control().getAttribute('aria-expanded')).toBe('false')
  })

  it('goes to the project name after P, also when a chip opened the panel before', async () => {
    show()
    fireEvent.click(chip())
    await settle()
    press('Escape')
    await waitFor(() => expect(document.activeElement).toBe(chip()))
    act(() => chip().blur())
    press('p', document.body)
    await settle()
    press('Escape')
    await waitFor(() => expect(document.activeElement).toBe(switchButton()))
  })

  it('goes to the project name when the chip is gone', async () => {
    const update = show()
    fireEvent.click(chip())
    await settle()
    update({ mobileProjects: CALM })
    press('Escape')
    await waitFor(() => expect(document.activeElement).toBe(switchButton()))
  })
})

describe('an open panel while the address changes', () => {
  const panels = [
    { panel: 'Ground', open: async () => { await openGround() }, shown: () => screen.queryByRole('menu') },
    { panel: 'the project switch', open: async () => { fireEvent.click(switchButton()); await settle() }, shown: () => screen.queryByRole('dialog', { name: 'Switch project' }) },
  ]
  const changes = [
    { change: 'the redirect to the default page', from: '/p/x', to: '/p/x/needs-you', replace: true, stays: true },
    { change: 'a page that writes its search text', from: '/p/x/finished', to: '/p/x/finished?q=parser', replace: true, stays: true },
    { change: 'a navigation', from: '/p/x/finished', to: '/p/x/working', replace: false, stays: false },
  ]
  it.each(panels.flatMap((panel) => changes.map((change) => ({ ...panel, ...change }))))('$panel over $change: stays $stays', async ({ open, shown, from, to, replace, stays }) => {
    show(from)
    await open()
    expect(shown()).not.toBeNull()
    act(() => { void navigate(to, { replace }) })
    await settle()
    expect([path(), shown() !== null]).toEqual([to.split('?')[0], stays])
  })
})

describe('a bare key on a page with unsaved settings', () => {
  it.each([['2', '/p/x/working'], ['c', '/p/x/new']])('%s stays, and goes to %s when they are saved', (key, target) => {
    // The palette has the key `c`. The container mounts it beside the shell.
    const page = (dirty: boolean) => ({ children: <><Form dirty={dirty} /><CommandPalette /></> })
    const update = show('/p/x/settings', page(true))
    press(key, document.body)
    expect(path()).toBe('/p/x/settings')
    expect(notices()).toEqual([UNSAVED_INPUT_NOTICE])
    update(page(false))
    press(key, document.body)
    expect(path()).toBe(target)
  })

  it.each([
    { name: '4 in a project without Intake', key: '4', entry: '/p/x/settings' },
    { name: '1 on Tower', key: '1', entry: '/p/x/needs-you' },
    { name: 'c on New task', key: 'c', entry: '/p/x/new' },
  ])('$name says nothing: it had nowhere to go', ({ key, entry }) => {
    show(entry, { forgeAvailable: false, children: <><Form dirty /><CommandPalette /></> })
    press(key, document.body)
    expect([path(), notices()]).toEqual([entry, []])
  })
})

function Form({ dirty = false }: { dirty?: boolean }) {
  useUnsentDraft(dirty)
  return <><label>Name<input defaultValue="saved" /></label><Toaster /></>
}

describe('Escape on a Ground page', () => {
  it.each([
    { name: 'the station the user came from', visit: ['/p/x/finished', '/p/x/skills', '/p/x/git'], to: '/p/x/finished' },
    { name: 'the station of the thread the user came from', visit: ['/p/x/tasks/t1', '/p/x/settings'], to: '/p/x/working' },
    { name: 'Tower after a direct link', visit: ['/p/x/skills'], to: '/p/x/needs-you' },
    { name: 'the station of the project a workspace page was opened from', visit: ['/p/x/finished', '/tools'], to: '/p/x/finished' },
    { name: 'the workspace station', visit: ['/finished', '/settings/global/agents'], to: '/finished' },
    { name: 'the workspace Tower after a direct link', visit: ['/tools'], to: '/needs-you' },
    { name: 'the same station of the project that is open now', visit: ['/p/x/finished', '/p/alpha/skills'], to: '/p/alpha/finished' },
  ])('goes to $name', ({ visit: [first, ...rest], to }) => {
    show(first, { taskStation: 'working' })
    for (const next of rest) go(next)
    press('Escape', document.body)
    expect(path()).toBe(to)
  })

  it.each(['/p/x/working', '/p/x/tasks/t1', '/p/x/new'])('does nothing on %s', (entry) => {
    show(entry)
    press('Escape', document.body)
    expect(path()).toBe(entry)
  })

  it('leaves a field with focus alone, with no notice', () => {
    show('/p/x/settings', { children: <Form dirty /> })
    act(() => screen.getByRole('textbox').focus())
    press('Escape')
    expect([path(), notices()]).toEqual(['/p/x/settings', []])
  })

  it('stays while settings are unsaved and says why once, and leaves when they are saved', () => {
    const update = show('/p/x/settings', { children: <Form dirty /> })
    press('Escape', document.body)
    press('Escape', document.body)
    expect([path(), notices()]).toEqual(['/p/x/settings', [UNSAVED_INPUT_NOTICE]])
    update({ children: <Form /> })
    press('Escape', document.body)
    expect(path()).toBe('/p/x/needs-you')
  })

  it('keeps the text the user typed in a field that has lost the focus', () => {
    const stop = trackTyping()
    show('/p/x/settings', { children: <Form /> })
    const field = screen.getByRole<HTMLInputElement>('textbox')
    fireEvent.input(field, { target: { value: 'typed' } })
    act(() => field.blur())
    press('Escape', document.body)
    expect([path(), field.value]).toEqual(['/p/x/settings', 'typed'])
    stop()
  })

  it('gives no notice when it closes a menu on a page with unsaved settings', async () => {
    show('/p/x/settings', { children: <Form dirty /> })
    await openGround()
    press('Escape')
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(notices()).toEqual([])
  })

  it('closes an open panel or menu and stays, then leaves', async () => {
    show('/p/x/skills')
    await openGround()
    press('Escape')
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(path()).toBe('/p/x/skills')
    press('p', document.body)
    await settle()
    press('Escape')
    await waitFor(() => expect(slot('project-switch-panel')).toBeNull())
    expect(path()).toBe('/p/x/skills')
    press('Escape')
    expect(path()).toBe('/p/x/needs-you')
  })

  it('stays when a dialog closed on that Escape, though it did not claim the key', () => {
    show('/p/x/skills', { children: <div role="dialog">Zoomed picture</div> })
    const close = () => screen.queryByRole('dialog')?.remove()
    window.addEventListener('keydown', close, { once: true, capture: true })
    press('Escape', document.body)
    expect(path()).toBe('/p/x/skills')
  })
})

describe('the bare keys', () => {
  it('go to the stations, and do nothing while a panel is open or the user types', async () => {
    show('/p/x/skills', { children: <Form /> })
    press('3', screen.getByRole('textbox'))
    expect(path()).toBe('/p/x/skills')
    press('p', document.body)
    await settle()
    press('3', document.body)
    expect(path()).toBe('/p/x/skills')
    press('Escape')
    await waitFor(() => expect(slot('project-switch-panel')).toBeNull())
    press('3', document.body)
    expect(path()).toBe('/p/x/finished')
  })

  it.each(['j', 'k', '['])('has no use for %s outside a thread', (key) => {
    show('/p/x/working')
    expect(press(key, document.body)).toBe(true)
    expect([path(), localStorage.getItem(THREAD_TASK_LIST_STORAGE_KEY)]).toEqual(['/p/x/working', null])
  })
})

describe('the task list beside a thread', () => {
  const list = () => slot('thread-task-list')

  it.each(['/p/x/needs-you', '/p/x/working', '/p/x/github/issues/4', '/p/x/settings', '/tools', '/p/x/new'])('is not on %s', (entry) => {
    show(entry)
    expect(list()).toBeNull()
  })

  it.each(['/p/x/tasks/t1', '/p/x/tasks/t1/changes', '/p/x/tasks/t1/prs/7'])('is on %s', (entry) => {
    show(entry)
    expect(within(list()!).getByText('Tasks')).toBeTruthy()
  })

  it('is open from 1,404 px and closed below while nothing is stored', () => {
    show('/p/x/tasks/t1')
    expect(list()).not.toBeNull()
    resize(false)
    expect(list()).toBeNull()
    expect(localStorage.getItem(THREAD_TASK_LIST_STORAGE_KEY)).toBeNull()
  })

  it.each([
    { from: 'wide', wide: true, stored: 'closed', shown: false },
    { from: 'narrow', wide: false, stored: 'open', shown: true },
  ])('keeps the choice of [ in a $from window at every width, for every thread and project, and after a reload', ({ wide, stored, shown }) => {
    media.wide = wide
    show('/p/x/tasks/t1')
    press('[', document.body)
    expect([list() !== null, localStorage.getItem(THREAD_TASK_LIST_STORAGE_KEY)]).toEqual([shown, stored])
    resize(!wide)
    expect(list() !== null).toBe(shown)
    go('/p/alpha/tasks/t9')
    expect(list() !== null).toBe(shown)
    cleanup()
    show('/p/x/tasks/t2')
    expect(list() !== null).toBe(shown)
  })

  describe('when the browser refuses to store a choice over an older one', () => {
    const fromAnotherTab = (key: string) => act(() => { window.dispatchEvent(new StorageEvent('storage', { key })) })
    let refused: MockInstance
    beforeEach(() => {
      localStorage.setItem(THREAD_TASK_LIST_STORAGE_KEY, 'open')
      refused = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
      show('/p/x/tasks/t1')
      press('[', document.body)
    })
    afterEach(() => { refused.mockRestore(); fromAnotherTab(THREAD_TASK_LIST_STORAGE_KEY) })

    it('follows each press of [', () => {
      expect(list()).toBeNull()
      press('[', document.body)
      expect(list()).not.toBeNull()
    })

    it('follows a later choice of another tab, also one made while no list is shown', () => {
      fromAnotherTab('cez-other')
      expect(list()).toBeNull()
      // The other tab closed and opened the list: the stored value is the same again.
      fromAnotherTab(THREAD_TASK_LIST_STORAGE_KEY)
      expect(list()).not.toBeNull()
      press('[', document.body)
      expect(list()).toBeNull()
      go('/p/x/working')
      fromAnotherTab(THREAD_TASK_LIST_STORAGE_KEY)
      go('/p/x/tasks/t1')
      expect(list()).not.toBeNull()
    })

    it('goes back to the stored choice once a write works', () => {
      refused.mockRestore()
      press('[', document.body)
      press('[', document.body)
      expect([list(), localStorage.getItem(THREAD_TASK_LIST_STORAGE_KEY)]).toEqual([null, 'closed'])
      cleanup()
      localStorage.setItem(THREAD_TASK_LIST_STORAGE_KEY, 'open')
      show('/p/x/tasks/t1')
      expect(list()).not.toBeNull()
    })
  })

  describe('with rows that arrive after the page', () => {
    const rows = (active: string, ids: string[]) => <>{ids.map((id) => <p key={id} data-slot="task-row" data-run-id={id} data-active={id === active ? 'true' : undefined}>{id}</p>)}</>
    const scrolledTo = () => vi.mocked(Element.prototype.scrollIntoView).mock.contexts.map((row) => (row as HTMLElement).dataset.runId)
    const arrive = async () => {
      const update = show('/p/x/tasks/t2', { taskList: null })
      const draw = async (ids: string[]) => { update({ taskList: rows('t2', ids) }); await settle() }
      await draw(['t1'])
      expect(scrolledTo()).toEqual([])
      await draw(['t1', 't2'])
      return draw
    }

    it('scrolls to the open task when its row arrives, and when the list opens', async () => {
      await arrive()
      expect(scrolledTo()).toEqual(['t2'])
      press('[', document.body)
      press('[', document.body)
      expect(scrolledTo()).toEqual(['t2', 't2'])
    })

    it('does not scroll again when the rows change', async () => {
      const draw = await arrive()
      vi.mocked(Element.prototype.scrollIntoView).mockClear()
      await draw(['t0', 't1', 't2', 't3'])
      await draw(['t1'])
      await draw(['t1', 't2'])
      expect(scrolledTo()).toEqual([])
    })
  })

  it('ignores the widths and folds that the old shell stored, and leaves them in place', () => {
    const stored = {
      'cez-sidebar-width': '400',
      'cez-project-rail-expanded': '1',
      'cez-sidebar-collapsed': '["x"]',
      'cez-sidebar-sections-collapsed': '["working"]',
    }
    for (const [key, value] of Object.entries(stored)) localStorage.setItem(key, value)
    show('/p/x/tasks/t1')
    expect(list()?.getAttribute('style')).toBeNull()
    for (const [key, value] of Object.entries(stored)) expect(localStorage.getItem(key), key).toBe(value)
  })
})
