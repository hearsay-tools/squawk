import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { createQueryClient } from '@/api/query-client'
import { NOW, RUN_STATUS, project, run, snapshot } from './activity.testkit'
import { FlightPage } from './flight-page'
import { projectFlights } from './flight-model'

const lock = vi.hoisted(() => ({ load: vi.fn(async () => {}) }))
vi.mock('./flight-lock', async () => {
  await lock.load()
  return { FlightLock: () => <section aria-label="Lock">Task detail</section> }
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

function page() {
  const live = run({ runId: 'a', title: 'Task a' })
  const activity = snapshot(project({ projectId: 'p', tasks: [live] }))
  const rows = projectFlights('p', [toRunSummary(makeRunRecord({ id: 'a', title: 'Task a', status: RUN_STATUS.running }))], activity.projects[0])
  const data = {
    dial: true, summaryDial: false, availability: 'available', snapshot: activity, hosts: undefined, hasMembership: true,
    offline: false, loading: false, activity: { data: activity, isError: false, dataUpdatedAt: NOW },
  } as unknown as Parameters<typeof FlightPage>[0]['data']
  return <QueryClientProvider client={createQueryClient()}><MemoryRouter>
    <FlightPage group={{ members: new Set(), show: () => {} }} projectId="p" name="p" newTaskProject="p" data={data}
      all={rows} visible={rows} needsYou={[]} unread={[]} pending={false} failed={false} retry={() => {}}
      filtered={false} clear={() => {}}>{null}</FlightPage>
  </MemoryRouter></QueryClientProvider>
}

const select = () => fireEvent.click(document.querySelector('[data-flight-key]')!)
function widen() {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1440, 900))
}

// First: a loaded module stays loaded for the rest of the file.
it('shows the tasks without the lock on a narrow page, which never fetches it', () => {
  render(page())
  expect(screen.getByRole('link', { name: 'Task a' })).toBeTruthy()
  expect(lock.load).not.toHaveBeenCalled()
})

it('stays in place when the lock does not load, and the panel closes', async () => {
  widen()
  lock.load.mockRejectedValueOnce(new Error('offline'))
  render(page())
  select()
  expect((await screen.findByRole('alert')).textContent).toBe('Could not load the task details.')
  expect(screen.getByRole('button', { name: 'Reload page' })).toBeTruthy()
  expect(screen.getByRole('link', { name: 'Task a' })).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  expect(screen.queryByRole('alert')).toBeNull()
  expect(document.querySelector('[data-slot="flight-dial"]')).toBeTruthy()
})

it('fetches the lock before a selection, and shows it when it arrives', async () => {
  widen()
  lock.load.mockClear()
  let arrive = () => {}
  lock.load.mockReturnValueOnce(new Promise(resolve => { arrive = resolve }))
  render(page())
  await waitFor(() => expect(lock.load).toHaveBeenCalledOnce())
  select()
  expect(screen.getByText('Loading task details…')).toBeTruthy()
  arrive()
  expect(await screen.findByRole('region', { name: 'Lock' })).toBeTruthy()
  expect(screen.queryByText('Loading task details…')).toBeNull()
})
