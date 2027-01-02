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

it('shows the tasks without the lock, which only a wide page fetches', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const narrow = render(page())
  expect(screen.getByRole('link', { name: 'Task a' })).toBeTruthy()
  expect(lock.load).not.toHaveBeenCalled()
  narrow.unmount()

  let arrive = () => {}
  lock.load.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'))
    .mockReturnValueOnce(new Promise(resolve => { arrive = resolve }))
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1440, 900))
  render(page())
  // Before any selection: the server can be away when the user makes one.
  await waitFor(() => expect(lock.load).toHaveBeenCalledOnce())

  // A chunk that does not arrive leaves the page in place.
  fireEvent.click(document.querySelector('[data-flight-key]')!)
  expect((await screen.findByRole('alert')).textContent).toContain('Could not load the task details.')
  expect(lock.load).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('link', { name: 'Task a' })).toBeTruthy()

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  expect(screen.getByText('Loading task details…')).toBeTruthy()
  arrive()
  expect(await screen.findByRole('region', { name: 'Lock' })).toBeTruthy()
  expect(screen.queryByText('Loading task details…')).toBeNull()
})
