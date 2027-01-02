import { act, cleanup, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { StationPageContext } from '@/components/shell-contexts'
import { useStationPageHeading } from './station-page-heading'
import { PageShell } from './page-shell'
import type { StationPageContextValue } from '@/components/shell-contexts'

function Render({ station, subtitle }: { station: 'needs-you' | 'working' | 'finished' | 'github'; subtitle?: ReactNode }) {
  const header = useStationPageHeading({ station, ...(station === 'github' ? { titleScope: 'Open issues' } : {}), ...(subtitle === undefined ? {} : { subtitle }) })
  return <PageShell template="Table" route={station} density="full" header={header} />
}

function Fixture({ value, station, subtitle }: { value: StationPageContextValue; station: 'needs-you' | 'working' | 'finished' | 'github'; subtitle?: ReactNode }) {
  return <StationPageContext.Provider value={value}><Render station={station} subtitle={subtitle} /></StationPageContext.Provider>
}

const data = (overrides = {}): StationPageContextValue => ({
  unread: false,
  incomplete: false,
  scopeName: 'Demo',
  otherHosts: null,
  data: {
    counts: { needsYou: 0, inMotion: 0, failedUnread: 0, finishedUnread: 0 },
    signal: { needsYou: 0, inMotion: 0, failedUnread: 0, finishedUnread: 0 },
    decisions: [],
    waitingTaskIds: [],
    ...overrides,
  },
})

beforeEach(() => vi.useFakeTimers({ now: 0 }))
afterEach(() => { cleanup(); vi.useRealTimers() })

describe('station page headings', () => {
  it.each([
    ['needs-you', 'No action needed'],
    ['working', 'Nothing in flight'],
    ['finished', 'No unread results'],
    ['github', /Issues and pull requests/],
  ] as const)('uses the approved zero heading for %s', (station, heading) => {
    render(<Fixture value={data()} station={station} />)
    expect(screen.getByRole('heading', { level: 1, name: heading })).toBeTruthy()
  })

  it('uses the same count source as the station bar', () => {
    render(<Fixture value={data({ counts: { needsYou: 0, inMotion: 3, failedUnread: 0, finishedUnread: 0 } })} station="working" />)
    expect(screen.getByRole('heading', { level: 1, name: '3 tasks in flight' })).toBeTruthy()
  })

  it('uses failed-result wording before finished-result wording', () => {
    render(<Fixture value={data({ counts: { needsYou: 0, inMotion: 0, failedUnread: 2, finishedUnread: 4 } })} station="finished" />)
    expect(screen.getByRole('heading', { level: 1, name: '2 failed results to read' })).toBeTruthy()
  })

  it('names Tower as incomplete when an unread project has no known decision', () => {
    render(<Fixture value={{ ...data(), incomplete: true }} station="needs-you" />)
    expect(screen.getByRole('heading', { level: 1, name: 'Tower is not complete' })).toBeTruthy()
  })

  it('never adds other-host work to the combined In flight count', () => {
    render(<Fixture value={{ ...data({ counts: { needsYou: 0, inMotion: 3, failedUnread: 0, finishedUnread: 0 } }), scopeName: 'All hosts', otherHosts: { workspace: true, inFlight: 2, needsYou: 1, inMotion: 1, failedUnread: 0, finishedUnread: 0 } }} station="working" />)
    expect(screen.getByRole('heading', { level: 1, name: '3 tasks in flight' })).toBeTruthy()
    expect(screen.queryByText(/on other hosts/)).toBeNull()
  })

  it('never adds other-host unread results to the combined Hangar count', () => {
    render(<Fixture value={{ ...data({ counts: { needsYou: 0, inMotion: 0, failedUnread: 0, finishedUnread: 2 } }), scopeName: 'All hosts', otherHosts: { workspace: true, inFlight: 0, needsYou: 0, inMotion: 0, failedUnread: 0, finishedUnread: 2 } }} station="finished" />)
    expect(screen.getByRole('heading', { level: 1, name: '2 unread results' })).toBeTruthy()
    expect(screen.queryByText(/on other hosts/)).toBeNull()
  })

  it.each(['working', 'finished'] as const)('keeps other hosts off a project named All projects on %s', (station) => {
    const otherHosts = { workspace: false, inFlight: 1, needsYou: 0, inMotion: 1, failedUnread: 1, finishedUnread: 0 }
    render(<Fixture value={{ ...data(), scopeName: 'All projects', otherHosts }} station={station} subtitle="Live" />)
    expect(screen.getByText('Live')).toBeTruthy()
    expect(screen.queryByText(/on other hosts/)).toBeNull()
  })

  it('keeps the live status without estimating work from an older server', () => {
    const otherHosts = { workspace: true, inFlight: undefined, needsYou: 1, inMotion: 1, failedUnread: 0, finishedUnread: 0 }
    render(<Fixture value={{ ...data(), scopeName: 'All projects', otherHosts }} station="working" subtitle="Live" />)
    expect(screen.getByText('Live')).toBeTruthy()
    expect(screen.queryByText(/on other hosts/)).toBeNull()
  })

  it('keeps a known Tower count when another project is unread', () => {
    render(<Fixture value={{ ...data({ decisions: [{ key: 'one', task: 'one', title: 'Task', kind: 'Question', since: '1970-01-01T00:00:00.000Z', askedAt: '1970-01-01T00:00:00.000Z' }] }), incomplete: true }} station="needs-you" />)
    expect(screen.getByRole('heading', { level: 1, name: '1 decision needs you' })).toBeTruthy()
    expect(document.querySelector('[data-slot="page-header-subtitle"]')).toBeNull()
  })

  it('keeps the live line when In flight is incomplete but its count is known', () => {
    render(<Fixture value={{ ...data({ counts: { needsYou: 0, inMotion: 3, failedUnread: 0, finishedUnread: 0 } }), incomplete: true }} station="working" subtitle="Live · updated now" />)
    expect(screen.getByRole('heading', { level: 1, name: '3 tasks in flight' })).toBeTruthy()
    expect(screen.getByText('Live · updated now')).toBeTruthy()
  })

  it('uses singular other-host units and sums Hangar results', () => {
    render(<Fixture value={{ ...data({ counts: { needsYou: 0, inMotion: 0, failedUnread: 1, finishedUnread: 0 } }), scopeName: 'All projects', otherHosts: { workspace: true, inFlight: undefined, needsYou: 0, inMotion: 0, failedUnread: 1, finishedUnread: 0 } }} station="finished" />)
    expect(screen.getByText('1 more unread result on other hosts.')).toBeTruthy()
    cleanup()

    render(<Fixture value={{ ...data({ counts: { needsYou: 0, inMotion: 0, failedUnread: 0, finishedUnread: 0 } }), scopeName: 'All projects', otherHosts: { workspace: true, inFlight: undefined, needsYou: 0, inMotion: 0, failedUnread: 1, finishedUnread: 2 } }} station="finished" />)
    expect(screen.getByText('3 more unread results on other hosts.')).toBeTruthy()
  })

  it.each([
    { subtitle: undefined, gap: false },
    { subtitle: 'Live', gap: true },
  ])('puts a gap before other-host results only after an existing subtitle ($subtitle)', ({ subtitle, gap }) => {
    const otherHosts = { workspace: true, inFlight: 1, needsYou: 0, inMotion: 1, failedUnread: 0, finishedUnread: 1 }
    const counts = { needsYou: 0, inMotion: 3, failedUnread: 0, finishedUnread: 0 }
    render(<Fixture value={{ ...data({ counts }), scopeName: 'All projects', otherHosts }} station="finished" subtitle={subtitle} />)
    const text = '1 more unread result on other hosts.'
    const line = screen.getByText(text)
    expect(document.querySelector('[data-slot="page-header-subtitle"]')?.textContent).toBe(`${subtitle ?? ''}${text}`)
    expect(line.previousSibling?.textContent).toBe(subtitle)
    // jsdom has no layout. Check for leading space, not its exact size.
    expect([...line.classList].some((token) => /^(ml|ms)-[1-9]/.test(token))).toBe(gap)
  })

  it('counts the seconds of a Tower wait shorter than a minute', () => {
    const since = new Date(-56_000).toISOString()
    render(<Fixture value={data({ decisions: [{ key: 'one', task: 'one', title: 'Task', kind: 'Question', since, askedAt: since }] })} station="needs-you" />)
    expect(screen.getByText('It waits 56s.')).toBeTruthy()
    act(() => { vi.advanceTimersByTime(1_000) })
    expect(screen.getByText('It waits 57s.')).toBeTruthy()
  })

  it.each(['working', 'finished', 'github'] as const)('starts no clock on %s while a Tower decision waits', (station) => {
    const since = new Date(-56_000).toISOString()
    render(<Fixture value={data({ decisions: [{ key: 'one', task: 'one', title: 'Task', kind: 'Question', since, askedAt: since }] })} station={station} />)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('uses each Tower sentence state', () => {
    const since = '1970-01-01T00:00:00.000Z'
    const decision = { key: 'one', task: 'one', title: 'Task', kind: 'Question', since, askedAt: since }
    render(<Fixture value={{ ...data({ decisions: [decision] }) }} station="needs-you" />)
    expect(screen.getByText(/^It waits /)).toBeTruthy()
    cleanup()

    render(<Fixture value={{ ...data({ decisions: [decision, { ...decision, key: 'two' }] }) }} station="needs-you" />)
    expect(screen.getByText(/^The oldest waits /)).toBeTruthy()
    cleanup()

    render(<Fixture value={{ ...data({ decisions: [{ ...decision, since: 'unknown', askedAt: 'unknown' }] }) }} station="needs-you" />)
    expect(screen.queryByText(/^It waits /)).toBeNull()
    expect(screen.queryByText(/^The oldest waits /)).toBeNull()
    cleanup()

    render(<Fixture value={data({ counts: { needsYou: 0, inMotion: 9, failedUnread: 0, finishedUnread: 0 } })} station="needs-you" />)
    expect(screen.getByText('We’ll notify you when a task needs your attention.')).toBeTruthy()
    cleanup()

    render(<Fixture value={data()} station="needs-you" />)
    expect(screen.getByText('We’ll notify you when a task needs your attention.')).toBeTruthy()
  })

  it('does not invent a zero while the count is unread', () => {
    render(<Fixture value={{ ...data(), incomplete: true }} station="working" />)
    expect(screen.getByRole('heading', { level: 1, name: 'Working' })).toBeTruthy()
  })
})

it('separates local finished receipts from remote results below a failed heading', () => {
  const otherHosts = { workspace: true, inFlight: 0, needsYou: 0, inMotion: 0, failedUnread: 1, finishedUnread: 1 }
  render(<Fixture value={{ ...data({ counts: { failedUnread: 1, finishedUnread: 3 } }), otherHosts }} station="finished" />)
  expect(screen.getByText('3 finished results are unread too.')).toBeTruthy()
  expect(screen.getByText('2 more unread results on other hosts.')).toBeTruthy()
})

it('does not claim zero unread when a project could not be read', () => {
  render(<Fixture value={{ ...data(), incomplete: true }} station="finished" />)
  expect(screen.queryByText('No unread results')).toBeNull()
})
