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

const lock = vi.hoisted(() => {
  let arrive = () => {}
  const chunk = new Promise<void>(resolve => { arrive = resolve })
  return { chunk, arrive, asked: vi.fn() }
})
// Stands for the chunk on its way. The page must not need it, so nothing here may import it first.
vi.mock('./flight-lock', () => {
  lock.asked()
  return lock.chunk.then(() => ({ FlightLock: () => <section aria-label="Lock">Task detail</section> }))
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
  expect(lock.asked).not.toHaveBeenCalled()
  narrow.unmount()

  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 1440, 900))
  render(page())
  expect(screen.getByRole('link', { name: 'Task a' })).toBeTruthy()
  // Before any selection: the server can be away when the user makes one.
  await waitFor(() => expect(lock.asked).toHaveBeenCalledOnce())

  fireEvent.click(document.querySelector('[data-flight-key]')!)
  expect(screen.getByText('Loading task…')).toBeTruthy()
  lock.arrive()
  expect(await screen.findByRole('region', { name: 'Lock' })).toBeTruthy()
  expect(screen.queryByText('Loading task…')).toBeNull()
})
