import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { StationPageContext } from '@/components/shell-contexts'
import { useStationPageHeading } from './station-page-heading'
import { PageShell } from './page-shell'
import type { StationPageContextValue } from '@/components/shell-contexts'

function Render({ station }: { station: 'needs-you' | 'working' | 'finished' | 'github' }) {
  const header = useStationPageHeading({ station, ...(station === 'github' ? { titleScope: 'Open issues' } : {}) })
  return <PageShell template="Table" route={station} density="full" header={header} />
}

function Fixture({ value, station }: { value: StationPageContextValue; station: 'needs-you' | 'working' | 'finished' | 'github' }) {
  return <StationPageContext.Provider value={value}><Render station={station} /></StationPageContext.Provider>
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

afterEach(cleanup)

describe('station page headings', () => {
  it.each([
    ['needs-you', 'Nothing needs you'],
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

  it('keeps the bar count and adds other-host work on All projects', () => {
    render(<Fixture value={{ ...data({ counts: { needsYou: 0, inMotion: 3, failedUnread: 0, finishedUnread: 0 } }), scopeName: 'All projects', otherHosts: { needsYou: 0, inMotion: 2, failedUnread: 0, finishedUnread: 0 } }} station="working" />)
    expect(screen.getByRole('heading', { level: 1, name: '3 tasks in flight' })).toBeTruthy()
    expect(screen.getByText('2 more on other hosts.')).toBeTruthy()
  })

  it('does not invent a zero while the count is unread', () => {
    render(<Fixture value={{ ...data(), incomplete: true }} station="working" />)
    expect(screen.getByRole('heading', { level: 1, name: 'In flight' })).toBeTruthy()
  })
})
