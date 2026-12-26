import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { StationPageContext } from '@/components/shell-contexts'
import { useStationPageHeading } from './station-page-heading'
import { PageShell } from './page-shell'
import type { StationPageContextValue } from '@/components/shell-contexts'

function Render({ station }: { station: 'needs-you' | 'working' | 'finished' | 'github' }) {
  const header = useStationPageHeading({ station, intakeFilter: 'Open issues' })
  return <PageShell template="Table" route={station} density="full" header={header} />
}

function Fixture({ value, station }: { value: StationPageContextValue; station: 'needs-you' | 'working' | 'finished' | 'github' }) {
  return <StationPageContext.Provider value={value}><Render station={station} /></StationPageContext.Provider>
}

const data = (overrides = {}): StationPageContextValue => ({
  unread: false,
  scopeName: 'Demo',
  data: {
    counts: { needsYou: 0, inMotion: 0, failedUnread: 0, finishedUnread: 0 },
    signal: { needsYou: 0, inMotion: 0, failedUnread: 0, finishedUnread: 0 },
    decisions: [],
    waitingTaskIds: [],
    ...overrides,
  },
})

describe('station page headings', () => {
  it.each([
    ['needs-you', 'Nothing needs you'],
    ['working', 'Nothing in flight'],
    ['finished', 'No unread results'],
    ['github', 'Issues and pull requests'],
  ] as const)('uses the approved zero heading for %s', (station, heading) => {
    render(<Fixture value={data()} station={station} />)
    expect(screen.getByRole('heading', { level: 1, name: heading })).toBeTruthy()
  })

  it('uses the same count source as the station bar', () => {
    render(<Fixture value={data({ counts: { needsYou: 0, inMotion: 3, failedUnread: 0, finishedUnread: 0 } })} station="working" />)
    expect(screen.getByRole('heading', { level: 1, name: '3 tasks in flight' })).toBeTruthy()
  })

  it('does not invent a zero while the count is unread', () => {
    render(<Fixture value={{ ...data(), unread: true }} station="working" />)
    expect(screen.getByRole('heading', { level: 1, name: 'In flight is not complete' })).toBeTruthy()
  })
})
