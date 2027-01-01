import type { ReactElement } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { visibleNavItems, workspaceNavItems } from '@/components/nav-items'
import { StationBar, type StationBarProps } from '@/components/station-bar/station-bar'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { OPEN_COMMAND_PALETTE_EVENT } from '@/lib/command-palette-events'
import { STATION_IDS, type TowerDecision } from '@/lib/station-model'
import { GLOW_MS, NOTE_MS } from '@/lib/use-tower-arrival'
import { REDUCED_MOTION_QUERY } from '@/routes/activity/use-reduced-motion'

const NOW = Date.UTC(2026, 11, 25, 12)
let reducedMotion = false

beforeEach(() => {
  vi.useFakeTimers({ now: NOW })
  reducedMotion = false
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: query === REDUCED_MOTION_QUERY && reducedMotion, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

const ask = (key: string, minutes: number): TowerDecision => {
  const since = new Date(NOW - minutes * 60_000).toISOString()
  return { key, task: key, title: `Decide ${key}`, kind: 'Question', since, askedAt: since }
}
const NONE = { needsYou: 0, inMotion: 0, failedUnread: 0, finishedUnread: 0 }
const PROJECT: StationBarProps = {
  project: { id: 'x', name: 'parcel-pilot' }, items: visibleNavItems({ forge: true }), place: 'working', onTower: false, counts: NONE, decisions: [],
  elsewhere: null, openPanel: null, onOpenPanel: () => {},
}
const WORKSPACE: StationBarProps = { ...PROJECT, project: null, items: workspaceNavItems(undefined), place: 'ground' }

const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="${name}"]`)
const stationNames = () => within(screen.getByRole('navigation', { name: 'Stations' })).getAllByRole('link').map((link) => link.textContent)
/** What the user sees of the arrival: the line, the glow and the title in the note. */
const signals = () => ({ line: slot('tower-edge') !== null, glow: slot('tower-glow') !== null, note: slot('arrival-note')?.textContent ?? null })
/** The count of the Tower station, as it is drawn. */
const pill = () => document.querySelector('[data-station="needs-you"] [data-slot="station-count"]')?.textContent ?? null
const note = (title: string, words: string) => `New decision${title}QuestionOpen in Tower${words}`
const LINE_ONLY = { line: true, glow: false, note: null }
const NOTHING = { line: false, glow: false, note: null }

function Path() {
  return <p data-slot="path">{useLocation().pathname}</p>
}

function show(props: Partial<StationBarProps> = {}, base = PROJECT) {
  const client = createQueryClient()
  const page = (next: Partial<StationBarProps>): ReactElement => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[base.project ? '/p/x/working' : '/tools']}>
        <StationBar {...base} {...next} />
        <input aria-label="Message" />
        <Path />
      </MemoryRouter>
    </QueryClientProvider>
  )
  const view = render(page(props))
  return { see: (next: Partial<StationBarProps>) => { view.rerender(page(next)) } }
}

describe('the stations', () => {
  it('has no count and no line when nothing waits and nothing is unread', () => {
    const bar = show()
    expect(stationNames()).toEqual(['Tower', 'In flight', 'Hangar', 'Intake'])
    expect(signals()).toEqual(NOTHING)
    bar.see({ counts: { ...NONE, inMotion: 9 } })
    expect(stationNames()).toEqual(['Tower', 'In flight9, 9 running or holding tasks', 'Hangar', 'Intake'])
  })

  it('shows the stations without counts and without a line until the counts load, and announces nothing then', () => {
    const bar = show({ counts: undefined, decisions: undefined })
    expect(stationNames()).toEqual(['Tower', 'In flight', 'Hangar', 'Intake'])
    expect(signals()).toEqual(NOTHING)
    bar.see({ decisions: [ask('a', 14)] })
    expect(signals()).toEqual(LINE_ONLY)
  })

  it('shows the amber pill with the count and the age on Tower', () => {
    show({ decisions: [ask('a', 14), ask('b', 2)] })
    const tower = screen.getByRole('link', { name: 'Tower, 2 decisions wait, the oldest for 14 minutes' })
    expect(tower.querySelector('[data-tone="amber"]')?.textContent).toBe('2· 14m')
    expect(tower.querySelector('[data-tone="amber"] [data-glyph="diamond"]')).not.toBeNull()
  })

  it('counts the seconds of a wait shorter than a minute', () => {
    show({ decisions: [ask('a', 56 / 60)] })
    expect(pill()).toBe('1· 56s')
    act(() => { vi.advanceTimersByTime(1_000) })
    expect(pill()).toBe('1· 57s')
    act(() => { vi.advanceTimersByTime(3_000) })
    expect(pill()).toBe('1· 1m')
  })

  it('shows an unread failed result red with the cross, and no edge signal', () => {
    show({ counts: { ...NONE, failedUnread: 1, finishedUnread: 3 } })
    const hangar = screen.getByRole('link', { name: 'Hangar, 1 failed result unread' })
    expect(hangar.querySelector('[data-tone="red"]')?.textContent).toBe('1')
    expect(hangar.querySelector('[data-glyph="cross"]')).not.toBeNull()
    expect(signals()).toEqual(NOTHING)
  })

  it('marks an unread finished result with the check', () => {
    show({ counts: { ...NONE, finishedUnread: 3 } })
    const mark = screen.getByRole('link', { name: 'Hangar, 3 finished results unread' }).querySelector('[data-tone="green"]')
    expect([mark?.textContent, mark?.querySelector('[data-glyph="check"]') !== null]).toEqual(['3', true])
  })

  it('has three stations without a forge, and 4 does nothing', () => {
    show({ items: visibleNavItems({ forge: false }) })
    expect(stationNames()).toEqual(['Tower', 'In flight', 'Hangar'])
    fireEvent.keyDown(document.body, { key: '4' })
    expect(slot('path')?.textContent).toBe('/p/x/working')
  })

  it('names the plain page and its key in the tooltip', () => {
    show()
    fireEvent.focus(screen.getByRole('link', { name: 'Hangar' }))
    expect(screen.getByRole('tooltip').textContent).toBe('Finished 3')
  })

  it.each([...STATION_IDS, 'ground', null] as const)('marks only the place of the user, which does not decide the line: %s', (place) => {
    show({ place, decisions: [ask('a', 1)] })
    const marked = [...document.querySelectorAll<HTMLElement>('[aria-current="page"]')].map((element) => element.dataset.station ?? element.dataset.slot)
    expect(marked).toEqual(place === null ? [] : [place === 'ground' ? 'ground-button' : place])
    expect(signals().line).toBe(true)
  })
})

describe('an arrival', () => {
  const [a, b, c] = [ask('a', 9), ask('b', 5), ask('c', 1)]

  it('shows the note and one glow, then only the line', () => {
    const bar = show({ decisions: [a] })
    bar.see({ decisions: [a, b] })
    expect(signals()).toEqual({ line: true, glow: true, note: note('Decide b', '2 decisions wait') })
    expect(pill()).toBe('2· 9m')
    expect(within(slot('arrival-note')!).getByRole('link', { name: 'Open in Tower' }).getAttribute('href')).toBe('/p/x/needs-you')
    act(() => { vi.advanceTimersByTime(GLOW_MS) })
    expect(signals()).toMatchObject({ line: true, glow: false, note: note('Decide b', '2 decisions wait') })
    act(() => { vi.advanceTimersByTime(NOTE_MS - GLOW_MS) })
    expect(signals()).toEqual(LINE_ONLY)
  })

  it('shows one note for the newest of several, with the total', () => {
    const bar = show({ decisions: [a] })
    bar.see({ decisions: [c, a, b] })
    expect(signals()).toEqual({ line: true, glow: true, note: note('Decide c', '3 decisions wait') })
    expect(pill()).toBe('3· 9m')
  })

  it('changes the note on the next arrival', () => {
    const bar = show({ decisions: [a] })
    bar.see({ decisions: [a, b] })
    bar.see({ decisions: [a, b, c] })
    expect(signals()).toEqual({ line: true, glow: true, note: note('Decide c', '3 decisions wait') })
    expect(pill()).toBe('3· 9m')
  })

  it('shows neither note nor glow on Tower', () => {
    const bar = show({ place: 'needs-you', onTower: true, decisions: [a] })
    bar.see({ place: 'needs-you', onTower: true, decisions: [a, b] })
    expect([pill(), signals()]).toEqual(['2· 9m', NOTHING])
  })

  it('shows neither when the count falls, and no line at zero', () => {
    const bar = show({ decisions: [a, b] })
    bar.see({ decisions: [a] })
    expect([pill(), signals()]).toEqual(['1· 9m', LINE_ONLY])
    bar.see({ decisions: [] })
    expect([pill(), signals()]).toEqual([null, NOTHING])
  })

  it('shows neither when the user changes the project or the scope', () => {
    const bar = show({ decisions: [a] })
    bar.see({ project: { id: 'y', name: 'other' }, decisions: [a, b] })
    expect([pill(), signals()]).toEqual(['2· 9m', LINE_ONLY])
    bar.see({ project: null, decisions: [a, b, c] })
    expect([pill(), signals()]).toEqual(['3· 9m', LINE_ONLY])
  })

  it('shows the line and the note without a glow with prefers-reduced-motion', () => {
    reducedMotion = true
    const bar = show({ decisions: [a] })
    bar.see({ decisions: [a, b] })
    expect(signals()).toEqual({ line: true, glow: false, note: note('Decide b', '2 decisions wait') })
    expect(pill()).toBe('2· 9m')
  })

  it('leaves the focus in the field, and announces the note in a region that was there before', () => {
    const bar = show({ decisions: [a] })
    const region = screen.getByRole('status')
    screen.getByRole('textbox').focus()
    bar.see({ decisions: [a, b] })
    expect(document.activeElement).toBe(screen.getByRole('textbox'))
    expect(region.contains(slot('arrival-note'))).toBe(true)
    expect(signals().glow).toBe(true)
  })
})

describe('the project switch', () => {
  it('has no elsewhere chip when nothing elsewhere needs the user', () => {
    show()
    expect(slot('elsewhere-chip')).toBeNull()
    expect(slot('project-switch')?.textContent).toBe(`${location.host}/parcel-pilot`)
  })

  it.each([
    [PROJECT, { needsYou: 1, failedUnread: 0, finishedUnread: 0 }, '1 task in other projects needs you', ['diamond']],
    [WORKSPACE, { needsYou: 2, failedUnread: 1, finishedUnread: 3 }, '2 tasks on other hosts need you, 1 failed, 3 finished results unread on other hosts', ['diamond', 'cross', 'check']],
  ] as const)('gives the elsewhere counts with their marks: %#', (base, elsewhere, name, glyphs) => {
    show({ elsewhere }, base)
    const chip = screen.getByRole('button', { name })
    expect([...chip.querySelectorAll<HTMLElement>('[data-glyph]')].map((glyph) => glyph.dataset.glyph)).toEqual(glyphs)
  })

  it('names All projects on the workspace pages, with no Intake and the line of the workspace count', () => {
    show({ decisions: [ask('a', 1)] }, WORKSPACE)
    expect(screen.getByRole('button', { name: `Switch project: ${location.host} / All projects` })).not.toBeNull()
    expect(stationNames()).toEqual(['Tower1· 1m, 1 decision waits, for 1 minute', 'In flight', 'Hangar'])
    expect([slot('elsewhere-chip'), signals().line]).toEqual([null, true])
  })
})

describe('the host chip', () => {
  it.each(['offline', 'degraded'] as const)('names a host that is %s, between the stations and the search field', (health) => {
    show({ host: { name: 'alpha', health } })
    const chip = screen.getByRole('button', { name: `alpha ${health}` })
    expect(slot('stations')!.compareDocumentPosition(chip) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(chip.compareDocumentPosition(slot('bar-search')!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('is absent when no host needs a look', () => {
    show({ host: null })
    expect(slot('host-chip')).toBeNull()
  })
})

describe('the controls', () => {
  it('ask for their panel, close the panel that is open, and say which control asked', () => {
    const onOpenPanel = vi.fn()
    const props = { onOpenPanel, elsewhere: { needsYou: 1, failedUnread: 0, finishedUnread: 0 }, host: { name: 'alpha', health: 'offline' } } as const
    const bar = show(props)
    const controls = ['project-switch-button', 'elsewhere-chip', 'host-chip', 'ground-button']
    const press = () => { for (const name of controls) fireEvent.click(slot(name)!) }
    press()
    expect(onOpenPanel.mock.calls).toEqual([['projects', slot('project-switch-button')], ['projects', slot('elsewhere-chip')], ['hosts', slot('host-chip')], ['ground', slot('ground-button')]])
    onOpenPanel.mockClear()
    bar.see({ ...props, openPanel: 'projects' })
    expect(slot('project-switch-button')?.getAttribute('aria-expanded')).toBe('true')
    press()
    expect(onOpenPanel.mock.calls.map(([panel]) => panel)).toEqual([null, null, 'hosts', 'ground'])
  })

  it('open the command palette and the New task page', () => {
    const open = vi.fn()
    window.addEventListener(OPEN_COMMAND_PALETTE_EVENT, open, { once: true })
    const bar = show({ creatingTask: true })
    fireEvent.click(screen.getByRole('button', { name: 'Find a task or page' }))
    expect(open).toHaveBeenCalledTimes(1)
    const link = screen.getByRole('link', { name: 'New task' })
    expect([link.getAttribute('href'), link.getAttribute('aria-current')]).toEqual(['/p/x/new', 'page'])
    bar.see({ canCreateTask: false })
    expect(screen.queryByRole('link', { name: 'New task' })).toBeNull()
  })

  it('go to a station by its digit and open the project switch with P', () => {
    const onOpenPanel = vi.fn()
    show({ onOpenPanel })
    const paths = ['1', '2', '3', '4'].map((key) => { fireEvent.keyDown(document.body, { key }); return slot('path')?.textContent })
    expect(paths).toEqual(['/p/x/needs-you', '/p/x/working', '/p/x/finished', '/p/x/github'])
    fireEvent.keyDown(document.body, { key: 'p' })
    expect(onOpenPanel).toHaveBeenCalledExactlyOnceWith('projects')
    fireEvent.keyDown(screen.getByRole('textbox'), { key: '1' })
    expect(slot('path')?.textContent).toBe('/p/x/github')
  })

  it('take the anchor of the switch panel and the trigger of the Ground menu from the caller', () => {
    const onOpenPanel = vi.fn()
    show({
      onOpenPanel, openPanel: 'ground',
      wrapSwitch: (anchor) => <div data-slot="anchored">{anchor}</div>,
      wrapGround: (button) => (
        <DropdownMenu open onOpenChange={(open) => { onOpenPanel(open ? 'ground' : null) }}>
          <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger>
          <DropdownMenuContent><DropdownMenuItem>Tools</DropdownMenuItem></DropdownMenuContent>
        </DropdownMenu>
      ),
    })
    expect(slot('anchored')?.contains(slot('project-switch-button'))).toBe(true)
    expect(screen.getByRole('menuitem', { name: 'Tools' })).not.toBeNull()
    expect(slot('ground-button')?.getAttribute('aria-expanded')).toBe('true')
    fireEvent.keyDown(document.body, { key: '1' })
    expect(slot('path')?.textContent).toBe('/p/x/working')
    fireEvent.click(slot('ground-button')!)
    expect(onOpenPanel).not.toHaveBeenCalled()
  })
})
