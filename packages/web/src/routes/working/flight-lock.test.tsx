// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it } from 'vitest'
import { makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { NOW, RUN_STATUS, iso, project, request, run, worker } from './activity.testkit'
import { flightRows, projectFlights, type FlightRow } from './flight-model'
import { FlightLock } from './flight-lock'
import { useFlightSelection } from './use-flight-selection'

const summary = toRunSummary(makeRunRecord({ id: 'one', title: 'Update map', status: RUN_STATUS.running,
  startedAt: iso(-27 * 60_000), squawkCode: '0100', branch: 'update', pullRequestUrl: 'https://github.com/example/demo/pull/42' }))
const ask = request({ senderRunId: 'one', recipientRunId: 'two', recipientTitle: 'Print labels', text: 'Ready?' })
const source = project({ projectId: 'p', requests: [ask,
  request({ senderRunId: 'three', recipientRunId: 'one', senderTitle: 'Save routes', text: 'Where?' }),
  request({ senderRunId: 'two', recipientRunId: 'three', text: 'Unrelated' }),
], tasks: [run({ runId: 'one', stage: 'verify', outputs: ['Third', 'Second', 'First'], workers: [
  worker({ title: 'Check labels', status: RUN_STATUS.done }), worker({ title: 'Fix route' }),
] })] })
const [a, b] = flightRows(projectFlights('p', [summary, { ...summary, id: 'two', title: 'Print labels' }], source), NOW) as [FlightRow, FlightRow]

function Panel({ rows, uncertain }: { rows: FlightRow[]; uncertain: boolean }) {
  const selection = useFlightSelection(rows, rows, true)
  const other = project({ projectId: 'other', requests: [{ ...ask, text: 'Wrong project' }] })
  return <FlightLock now={NOW} projects={[other, source]} selection={selection} uncertain={uncertain} />
}
const draw = (rows: FlightRow[], uncertain = false) => (
  <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter><Panel rows={rows} uncertain={uncertain} /></MemoryRouter>
  </QueryClientProvider>
)
afterEach(cleanup)

it('shows live facts and both directions of open requests from this project only', () => {
  render(draw([a, b]))
  const lock = screen.getByRole('region', { name: 'Lock' }).textContent!
  for (const text of ['Update map', 'Verify', 'started 27m ago', '0100', 'ThirdSecondFirst', 'Check labels · Done', 'Fix route · Running',
    'To Print labels: Ready?', 'From Save routes: Where?', 'update', 'PR #42']) expect(lock).toContain(text)
  expect(lock).not.toMatch(/Wrong project|Unrelated/)
  expect(screen.getByRole('link', { name: 'Open thread' }).getAttribute('href')).toBe('/p/p/tasks/one')
})

it.each(['pointer', 'focus'])('follows the first row until %s pins it, then distinguishes missing data from departure', action => {
  const view = render(draw([]))
  expect(screen.queryByRole('region')).toBeNull()
  view.rerender(draw([b, a]))
  expect(screen.getByRole('heading', { name: 'Print labels' })).toBeTruthy()
  view.rerender(draw([a, b]))
  if (action === 'pointer') fireEvent.pointerDown(screen.getByText('Update map'))
  else fireEvent.focus(screen.getByRole('link', { name: 'Open thread' }))
  view.rerender(draw([b, a]))
  expect(screen.getByText('Third')).toBeTruthy()
  view.rerender(draw([], true))
  expect(screen.getByRole('status').textContent).toContain('Could not confirm')
  view.rerender(draw([]))
  expect(screen.getByRole('status').textContent).toContain('left In flight')
  expect(screen.getByText('Update map')).toBeTruthy()
  expect(screen.queryByText('Third')).toBeNull()
  expect(screen.getByRole('link', { name: 'Open thread' }).getAttribute('href')).toBe('/p/p/tasks/one')
})

it('shows time alone for reasoning, Starting before output, and a short wait without output for a queue', () => {
  const view = render(draw([{ ...a, age: '3m', live: run({ lastOutputAt: iso(-180_000) }) }]))
  expect(screen.getByText('started 27m ago').getAttribute('title')).toBeTruthy()
  expect(screen.getByText('Last output · 3m').parentElement?.textContent).toBe('Last output · 3m')
  view.rerender(draw([{ ...a, live: run({}) }]))
  expect(screen.getByText('Starting')).toBeTruthy()
  view.rerender(draw([{ ...a, group: 'Holding', live: run({}), state: 'Waiting for 2 workers' }]))
  expect(screen.getByTitle('Waiting for 2 workers').textContent).toBe('2 workers')
  expect(screen.queryByText(/Last output/)).toBeNull()
})
