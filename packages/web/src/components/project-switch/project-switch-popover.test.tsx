import { QueryClientProvider } from '@tanstack/react-query'
import { setApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { setApiTransport } from '@/api/transport'
import type { MobileProjectNav } from '@/components/mobile-projects'
import { visibleNavItems, workspaceNavItems } from '@/components/nav-items'
import { ProjectSwitchPopover } from '@/components/project-switch/project-switch-popover'
import { StationBar } from '@/components/station-bar/station-bar'
import { barHost } from '@/lib/project-switch-model'
import { useBarPanels } from '@/lib/use-bar-panels'
import { UnknownHostRoute } from '@/routes/unknown-host'
import { makeHostProjectsEntry, makeProject } from '@/test/multi-host.testkit'
import { failed, signalOf, SWITCH_NOW, switchNav, waits } from '@/test/project-switch.testkit'

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  vi.useFakeTimers({ toFake: ['Date'], now: SWITCH_NOW })
  setApiTransport(() => new Promise(() => {}))
  HTMLElement.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { cleanup(); setApiBaseUrl(''); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

const OPEN = [makeProject('x', 'parcel-pilot'), makeProject('alpha'), makeProject('beta'), makeProject('gamma')]
const NAV = switchNav({
  projects: OPEN, signals: { x: signalOf({ inMotion: 2 }), beta: waits(20) },
  hosts: [makeHostProjectsEntry('h1', 'connected', [makeProject('far')], 'Lab'), makeHostProjectsEntry('h2', 'unreachable', [makeProject('lost')], 'Attic')],
  remote: { h1: { far: failed(60) } },
})
const NONE = { needsYou: 0, inMotion: 0, failedUnread: 0, finishedUnread: 0 }

type Props = { nav?: MobileProjectNav | null; project?: boolean; onReorder?: ((ids: readonly string[]) => void) | undefined; onSwitchProject?: (id: string) => void; verify?: boolean }

function Bar({ nav = NAV, project = true, onReorder, onSwitchProject = () => {}, verify = false }: Props) {
  const panels = useBarPanels()
  return (
    <StationBar
      project={project ? { id: 'x', name: 'parcel-pilot' } : null} items={project ? visibleNavItems() : workspaceNavItems(undefined)} place="working" onTower={false}
      counts={NONE} decisions={[]} elsewhere={null} host={barHost(nav?.hostsData?.hosts ?? [])} {...panels}
      wrapSwitch={(anchor) => (
        <ProjectSwitchPopover
          anchor={anchor} {...panels} nav={nav} currentProjectId={project ? 'x' : null} onReorder={onReorder} onSwitchProject={onSwitchProject}
          projectTarget={(id) => ({ href: `/p/${id}/needs-you`, verify })}
        />
      )}
    />
  )
}

function Path() {
  const navigate = useNavigate()
  return <><p data-slot="path">{useLocation().pathname}</p><button data-slot="back" onClick={() => void navigate(-1)} /></>
}

function show(props: Props = {}, { localHandoff = true, at = props.project === false ? '/needs-you' : '/p/x/working' } = {}) {
  const client = createQueryClient()
  client.setQueryData(queryKeys.health, { bootProject: 'x', repo: { name: 'x', root: '/work/x', branch: 'main' }, capabilities: { localHandoff } })
  client.setQueryData(workspaceQueryKeys.projects, { bootProject: 'x', projects: OPEN })
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[at]}><Bar {...props} /><Path /></MemoryRouter>
    </QueryClientProvider>,
  )
}

const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="${name}"]`)
const path = () => slot('path')?.textContent
const switchButton = () => screen.getByRole('button', { name: /^Switch project/, hidden: true })
const panel = () => screen.queryByRole('dialog', { name: 'Switch project' })
const field = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Find a project or host' })
const open = () => fireEvent.click(switchButton())
const rows = () => [...document.querySelectorAll('[data-slot="switch-link"]')]
const names = () => rows().map((row) => row.querySelector('.font-semibold.truncate')?.textContent)
const allRows = () => [...document.querySelectorAll('[data-slot="switch-all-projects"] a')]
/** The first row of a project, or its row in one group. */
const row = (id: string, group = 'project-switch-panel') => document.querySelector<HTMLElement>(`[data-slot="${group}"] [data-slot="switch-project"][data-project-id="${id}"]`)!
const link = (id: string, group?: string) => row(id, group).querySelector('a')!
const key = (name: string) => fireEvent.keyDown(document.activeElement!, { key: name })

describe('the list', () => {
  it('has All hosts above the shortcuts, then each host with its own All projects first', () => {
    show()
    open()
    expect(within(panel()!).getAllByRole('region').map((region) => region.getAttribute('aria-label'))).toEqual(['Need you', 'Unread results', location.host, 'Attic', 'Lab'])
    expect(names()).toEqual(['All hosts', 'beta', 'far', 'All projects', 'parcel-pilot', 'alpha', 'beta', 'gamma', 'All projects on Attic', 'lost', 'All projects on Lab', 'far'])
  })

  it('names the host of a project in the Need you group, its count and its wait', () => {
    show()
    open()
    expect(link('beta').textContent).toContain(`1 task needs you · ${location.host} · main`)
    expect(row('beta').querySelector('[data-slot="switch-age"]')?.textContent).toBe('20m')
    expect(link('far').textContent).toContain('1 failed result unread · Lab · main')
  })

  it.each([
    { outcomes: 'failed', far: failed(60), glyphs: ['cross'] },
    { outcomes: 'finished', far: signalOf({ finishedUnread: 1 }), glyphs: ['check'] },
    { outcomes: 'failed and finished', far: signalOf({ failedUnread: 1, finishedUnread: 2 }), glyphs: ['cross', 'check'] },
  ])('marks the Unread results group and its row as $outcomes', ({ far, glyphs }) => {
    show({ nav: switchNav({ projects: OPEN, signals: {}, hosts: [makeHostProjectsEntry('h1', 'connected', [makeProject('far')], 'Lab')], remote: { h1: { far } } }) })
    open()
    const group = screen.getByRole('region', { name: 'Unread results' })
    expect([...group.querySelectorAll<HTMLElement>('[data-glyph]')].map((glyph) => glyph.dataset.glyph)).toEqual([...glyphs, ...glyphs])
  })

  it('keeps the projects of an offline host and says that its counts are unknown', () => {
    show()
    open()
    const attic = screen.getByRole('region', { name: 'Attic' })
    expect(within(attic).getByText('Offline')).toBeTruthy()
    expect(link('lost').textContent).toContain('counts unknown')
  })

  it('marks the open project, or All hosts', () => {
    show()
    open()
    expect(rows().filter((entry) => entry.getAttribute('aria-current')).map((entry) => entry.textContent)).toEqual([expect.stringContaining('parcel-pilot')])
    expect(link('x').textContent).toContain('main · you are here')
    cleanup()
    show({ project: false })
    open()
    expect(rows().filter((entry) => entry.getAttribute('aria-current')).map((entry) => entry.textContent)).toEqual([expect.stringContaining('All hosts')])
  })

  it.each([
    ['/p/x/working', '/h/h1/p/far/working', '/h/h1/working'],
    ['/p/x/github', '/h/h1/p/far/needs-you', '/h/h1/needs-you'],
    ['/p/x/skills', '/h/h1/p/far/', '/h/h1/needs-you'],
  ])('from %s opens %s and %s on another host', (at, project, allProjects) => {
    show({}, { at })
    open()
    const lab = screen.getByRole('region', { name: 'Lab' })
    expect([...lab.querySelectorAll('[data-slot="switch-link"]')].map((entry) => entry.getAttribute('href'))).toEqual([allProjects, project])
    // A group above the hosts names its own station.
    expect(link('far', 'switch-results').getAttribute('href')).toBe('/h/h1/p/far/finished')
  })

  it('names the server of each All projects, with the counts of that server alone', () => {
    show({ project: false })
    open()
    expect(allRows().map((entry) => [entry.getAttribute('href'), entry.textContent])).toEqual([
      ['/needs-you?scope=local', expect.stringContaining(`1 task needs you · ${location.host}`)],
      ['/h/h2/needs-you', expect.stringMatching(/^All projects on Attic.*counts unknown/)],
      ['/h/h1/needs-you', 'All projects on Lab1 failed result unread1'],
    ])
  })

  it('does not name the server of All projects while there is only one', () => {
    show({ nav: switchNav({ projects: OPEN }) })
    open()
    expect(allRows().map((entry) => entry.textContent)).toEqual(['All projectsidle'])
  })

  it('says that it loads before the registry answers', () => {
    show({ nav: null })
    open()
    expect(screen.getByText('Loading projects…')).toBeTruthy()
    expect(allRows().map((entry) => entry.getAttribute('href'))).toEqual(['/working'])
    fireEvent.change(field(), { target: { value: 'gam' } })
    key('Enter')
    expect([allRows(), path()]).toEqual([[], '/p/x/working'])
  })

  it('keeps the ways to add a project, and links to the guide for hosts in a new tab', async () => {
    show()
    open()
    const hosts = screen.getByRole('link', { name: 'Manage hosts: open the guide in a new tab' })
    expect(hosts.getAttribute('href')).toMatch(/^https:\/\/github\.com\/hearsay-tools\/squawk\/.*#remote-execution-hosts-hsq-host$/)
    expect([hosts.getAttribute('target'), hosts.getAttribute('rel')]).toEqual(['_blank', 'noreferrer'])
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Add project' }), { button: 0, ctrlKey: false })
    expect((await screen.findAllByRole('menuitem')).map((item) => item.textContent)).toEqual([expect.stringContaining('New project'), expect.stringContaining('Open local folder'), expect.stringContaining('Clone from GitHub')])
  })
})

describe('the search and the keys', () => {
  it('has focus on open, filters, and says when nothing matches', () => {
    show()
    open()
    expect(document.activeElement).toBe(field())
    fireEvent.change(field(), { target: { value: 'lab' } })
    expect(names()).toEqual(['far', 'All projects on Lab', 'far'])
    fireEvent.change(field(), { target: { value: 'zzz' } })
    expect([names(), within(panel()!).getByRole('status').textContent]).toEqual([[], 'Nothing matches.'])
  })

  it('walks the rows with the arrow keys and back to the field', () => {
    show()
    open()
    key('ArrowDown')
    expect(document.activeElement).toBe(slot('switch-all-hosts')!.querySelector('a'))
    key('ArrowDown')
    expect(document.activeElement).toBe(link('beta'))
    key('ArrowDown')
    expect(document.activeElement).toBe(link('far'))
    key('ArrowUp')
    key('ArrowUp')
    key('ArrowUp')
    expect(document.activeElement).toBe(field())
  })

  it('opens the first match with Enter and closes', () => {
    show()
    open()
    fireEvent.change(field(), { target: { value: 'gam' } })
    key('Enter')
    expect([path(), panel()]).toEqual(['/p/gamma/needs-you', null])
  })

  it('opens All projects with Enter when only it matches', () => {
    show()
    open()
    fireEvent.change(field(), { target: { value: 'all pro' } })
    key('Enter')
    expect([path(), panel()]).toEqual(['/working', null])
  })

  it('offers All hosts as a full page load from a remote server even when the main server has no project', () => {
    setApiBaseUrl('/api/v1/hosts/h1')
    show({ project: false, nav: switchNav({ projects: OPEN, local: [], hosts: [makeHostProjectsEntry('h1', 'connected', OPEN, 'Lab')] }) }, { at: '/working' })
    open()
    expect(slot('switch-host')?.dataset.hostId).toBe('h1')
    fireEvent.change(field(), { target: { value: 'all hosts' } })
    const all = slot('switch-all-hosts')?.querySelector('a')
    expect(all?.getAttribute('href')).toBe('/working')
    expect(all?.hasAttribute('data-lead')).toBe(true)
    expect(all?.hasAttribute('aria-current')).toBe(false)
    expect(screen.queryByText('Nothing matches.')).toBeNull()
  })

  it('prefers All projects of the open server to that of This server', () => {
    setApiBaseUrl('/api/v1/hosts/h1')
    show({ project: false, nav: switchNav({ projects: [makeProject('far')], local: OPEN, hosts: [makeHostProjectsEntry('h1', 'connected', [makeProject('far')], 'Lab')] }) })
    open()
    fireEvent.change(field(), { target: { value: 'all pro' } })
    expect(allRows().map((entry) => [entry.getAttribute('href'), entry.hasAttribute('data-lead')])).toEqual([['/needs-you?scope=local', false], ['/needs-you', true]])
  })

  it('closes on Escape and gives the focus back to the switch', async () => {
    show()
    open()
    key('Escape')
    expect(panel()).toBeNull()
    await waitFor(() => expect(document.activeElement).toBe(switchButton()))
  })

  it('opens and closes from the switch', () => {
    show()
    open()
    expect(panel()).not.toBeNull()
    open()
    expect(panel()).toBeNull()
  })

  it('opens on P', () => {
    show()
    fireEvent.keyDown(document.body, { key: 'p' })
    expect(panel()).not.toBeNull()
  })

  it('opens at the host from the host chip', async () => {
    show()
    fireEvent.click(screen.getByRole('button', { name: 'Attic offline' }))
    const attic = screen.getByRole('region', { name: 'Attic' })
    await waitFor(() => expect(vi.mocked(HTMLElement.prototype.scrollIntoView).mock.contexts).toEqual([attic]))
  })

  // The switch and the chip are not outside the panel: that press would close the panel it asked for.
  it('stays open when a press on the switch follows one on the host chip', async () => {
    show()
    fireEvent.click(screen.getByRole('button', { name: 'Attic offline' }))
    await new Promise((resolve) => setTimeout(resolve, 0)) // bound: the panel hears an outside press from its next task on
    fireEvent.pointerDown(switchButton(), { button: 0, pointerType: 'mouse' })
    open()
    expect(panel()).not.toBeNull()
  })
})

describe('a choice', () => {
  it('opens Tower from Need you and Hangar from Unread results, also when the project remembers another page', () => {
    const onSwitchProject = vi.fn()
    const nav = switchNav({ projects: OPEN, signals: { beta: signalOf({ ...waits(20), finishedUnread: 1 }) } })
    show({ nav, onSwitchProject, verify: true })
    open()
    fireEvent.click(link('beta', 'switch-results'))
    expect([path(), panel()]).toEqual(['/p/beta/finished', null])
    open()
    fireEvent.click(link('beta', 'switch-need-you'))
    expect([path(), panel(), onSwitchProject.mock.calls]).toEqual(['/p/beta/needs-you', null, []])
    open()
    fireEvent.click(link('beta', 'switch-host'))
    expect(onSwitchProject.mock.calls).toEqual([['beta']])
  })

  it('links the stations of a project on another host', () => {
    show({ nav: switchNav({ projects: OPEN, hosts: [makeHostProjectsEntry('h1', 'connected', [makeProject('far')], 'Lab')], remote: { h1: { far: signalOf({ ...waits(5), failedUnread: 1 }) } } }) })
    open()
    expect(['switch-need-you', 'switch-results', 'switch-host'].map((group) => link('far', group).getAttribute('href'))).toEqual(['/h/h1/p/far/needs-you', '/h/h1/p/far/finished', '/h/h1/p/far/working'])
  })

  it('checks a page that must be verified first, instead of following the link', () => {
    const onSwitchProject = vi.fn()
    show({ onSwitchProject, verify: true })
    open()
    fireEvent.click(link('alpha'))
    expect([onSwitchProject.mock.calls, path(), panel()]).toEqual([[['alpha']], '/p/x/working', null])
  })

  it('leaves a new-tab click to the browser and stays open', () => {
    show()
    open()
    fireEvent.click(link('alpha'), { ctrlKey: true })
    expect([path(), panel() !== null]).toEqual(['/p/x/working', true])
  })

  it('loads the page of another host', () => {
    show()
    open()
    const far = link('far', 'switch-host')
    expect(far.getAttribute('href')).toBe('/h/h1/p/far/working')
    let routed: boolean | undefined
    // A router link has prevented the click before the window hears it.
    window.addEventListener('click', (event) => { routed = event.defaultPrevented; event.preventDefault() }, { once: true })
    fireEvent.click(far)
    expect([routed, path(), panel()]).toEqual([false, '/p/x/working', null])
  })
})

it('closes on a navigation that is not a choice, and stays closed on Back', () => {
  show()
  open()
  fireEvent.click(within(panel()!).getByRole('link', { name: location.host }))
  expect([path(), panel()]).toEqual(['/needs-you', null])
  fireEvent.click(slot('back')!)
  expect([path(), panel()]).toEqual(['/p/x/working', null])
})

describe('the project menu', () => {
  const items = async () => {
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Project menu' }), { button: 0, ctrlKey: false })
    return (await screen.findAllByRole('menuitem')).map((item) => item.textContent)
  }

  it('is on the open project only, without the settings that Ground has', async () => {
    show()
    open()
    expect(row('x').contains(screen.getByRole('button', { name: 'Project menu' }))).toBe(true)
    expect(await items()).toEqual([expect.stringContaining('Mark all read'), expect.stringContaining('Open in'), expect.stringContaining('Copy path')])
  })

  it('has no local actions without the local handoff', async () => {
    show({}, { localHandoff: false })
    open()
    expect(await items()).toEqual([expect.stringContaining('Mark all read')])
  })
})

describe('the reorder', () => {
  const grip = (id: string) => row(id, 'switch-host').querySelector<HTMLButtonElement>('[data-slot="switch-grip"]')
  const shown = () => [...screen.getByRole('region', { name: location.host }).querySelectorAll('[data-slot="switch-project"]')].map((entry) => entry.getAttribute('data-project-id'))

  /** jsdom lays nothing out, and the keyboard moves by measured rects. */
  function layOutRows() {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const index = shown().indexOf(this.closest('[data-slot="switch-project"]')?.getAttribute('data-project-id') ?? '')
      const [top, height] = index === -1 ? [0, 0] : [index * 44, 44]
      return { x: 0, y: top, top, left: 0, right: 600, bottom: top + height, width: 600, height, toJSON: () => ({}) } as DOMRect
    })
  }

  /** One key and one macrotask: the sensor listens for the next key only then. */
  async function press(element: HTMLElement, code: string) {
    await act(async () => {
      fireEvent.keyDown(element, { code, key: code === 'Space' ? ' ' : code })
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }

  async function lift(onReorder: Props['onReorder']) {
    show({ onReorder })
    open()
    await waitFor(() => expect(grip('x')).not.toBeNull())
    layOutRows()
    const handle = grip('x')!
    handle.focus()
    await press(handle, 'Space')
    return handle
  }

  it('moves a project from the keyboard and writes the whole order, with a project that is also under Need you', async () => {
    const onReorder = vi.fn()
    const handle = await lift(onReorder)
    expect(handle.getAttribute('aria-label')).toBe('Reorder parcel-pilot, position 1 of 4')
    await press(handle, 'ArrowDown')
    await press(handle, 'Space')
    expect(shown()).toEqual(['alpha', 'x', 'beta', 'gamma'])
    expect(onReorder.mock.calls).toEqual([[['alpha', 'x', 'beta', 'gamma']]])
  })

  it('drops the project where it was on Escape, and the panel stays', async () => {
    const onReorder = vi.fn()
    const handle = await lift(onReorder)
    await press(handle, 'ArrowDown')
    await press(handle, 'Escape')
    expect([panel() !== null, shown(), onReorder.mock.calls]).toEqual([true, ['x', 'alpha', 'beta', 'gamma'], []])
    await press(handle, 'Escape')
    expect(panel()).toBeNull()
  })

  it('is off during a search, when the order cannot be written, and on another host', async () => {
    show({ onReorder: vi.fn() })
    open()
    await waitFor(() => expect(grip('x')).not.toBeNull())
    expect(grip('lost')).toBeNull()
    expect(row('beta', 'switch-need-you').querySelector('[data-slot="switch-grip"]')).toBeNull()
    fireEvent.change(field(), { target: { value: location.host } })
    expect(grip('x')).toBeNull()
    cleanup()
    show()
    open()
    expect(grip('x')).toBeNull()
  })
})

it('shows a hosts.json that could not be read, also while no host is saved', () => {
  const warning = 'hosts.json could not be parsed; no hosts were loaded.'
  show({ nav: { ...NAV, hostsData: { localProjects: OPEN, hosts: [], warning } } })
  open()
  expect(within(panel()!).getByRole('alert').textContent).toBe(warning)
  cleanup()

  render(<MemoryRouter><UnknownHostRoute hostId="alpha" hosts={[]} warning={warning} /></MemoryRouter>)
  expect(slot('unknown-host-warning')?.textContent).toBe(warning)
})
