import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { setApiTransport } from '@/api/transport'
import { mainQueryKeys } from '@/api/hosts'
import * as api from '@/api/client-hosts'
import { HostsRoute } from './hosts'
import { useCapacity } from './host-capacity'

const host = { id: 'lab', label: 'Lab', state: 'unreachable', reason: 'Connection refused', sshAlias: 'gpu', revision: 'original', port: 4321 } as const
const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } })
function show(admin: boolean, empty = false) {
  const queryClient = client()
  const health = vi.spyOn(api, 'getMainHealth').mockResolvedValue({ capabilities: { settingsAdmin: admin }, version: '1.0' } as Awaited<ReturnType<typeof api.getMainHealth>>)
  const list = vi.spyOn(api, 'getMainHosts').mockResolvedValue({ hosts: empty ? [] : [host], sshSuggestions: ['gpu'] })
  const projects = vi.spyOn(api, 'getMainHostsProjects').mockResolvedValue({ local: { projects: [], bootProject: null }, hosts: [] })
  const signals = vi.spyOn(api, 'getMainHostsSignals').mockResolvedValue({ local: { known: true, signals: {}, inFlight: 0 }, hosts: [] })
  const capacity = vi.spyOn(api, 'getCapacity').mockResolvedValue({ ageMs: 0, cpu: { percent: 0, scope: 'host' }, memory: 'unavailable' })
  render(<QueryClientProvider client={queryClient}><MemoryRouter><HostsRoute /></MemoryRouter></QueryClientProvider>)
  return { queryClient, health, list, projects, signals, capacity }
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers() })

it('counts this server without saved hosts and distinguishes zero from unavailable', async () => {
  show(true, true)
  await screen.findByText('1 of 1 online')
  await screen.findByText('0%')
  expect(screen.getByRole('link', { name: 'Host guide' }).getAttribute('href')).toContain('remote-access.md')
  expect(screen.getByText('Unavailable')).toBeTruthy()
  expect(screen.queryByText('Remove')).toBeNull()
})

it('shows only names and states without permission even if a directory still has details', async () => {
  const { projects, signals, capacity } = show(false)
  await screen.findByText('Lab')
  expect(screen.getByText('Offline')).toBeTruthy()
  expect(screen.queryByText('Connection refused')).toBeNull()
  expect(screen.queryByText('Add a host')).toBeNull()
  for (const read of [projects, signals, capacity]) expect(read).not.toHaveBeenCalled()
})

it('keeps form input after rejection and guards edits with the saved revision', async () => {
  const edit = vi.spyOn(api, 'updateMainHost').mockRejectedValue(new Error('Cannot save'))
  show(true)
  fireEvent.click(await screen.findByText('Edit'))
  const alias = screen.getByLabelText<HTMLInputElement>('SSH alias')
  fireEvent.change(alias, { target: { value: 'new-alias' } })
  fireEvent.change(screen.getByLabelText(/Squawk port/), { target: { value: '' } })
  fireEvent.click(screen.getByText('Save changes'))
  await screen.findByText(/Cannot save/)
  expect(alias.value).toBe('new-alias')
  expect(edit).toHaveBeenCalledWith('lab', 'original', { label: 'Lab', sshAlias: 'new-alias', port: null })
})

it('invalidates removal after replacement and hides details on grant loss', async () => {
  const { queryClient, list, health } = show(true)
  fireEvent.click(await screen.findByText('Remove'))
  expect(screen.getByRole('dialog')).toBeTruthy()
  list.mockResolvedValue({ hosts: [{ ...host, revision: 'new' }], sshSuggestions: [] })
  await act(() => queryClient.invalidateQueries())
  await screen.findByText(/This connection changed/)
  expect(screen.getByText<HTMLButtonElement>('Remove host').disabled).toBe(true)
  fireEvent.click(screen.getByText('Cancel'))
  health.mockRejectedValue(new Error('unknown'))
  await act(() => queryClient.invalidateQueries())
  await waitFor(() => expect(screen.queryByText('Edit')).toBeNull())
})

function Gauge({ connection }: { connection?: string }) {
  const reading = useCapacity('lab', connection)
  return <div>{JSON.stringify(reading)}</div>
}

it('expires during a hung refresh without comparing server clocks', async () => {
  vi.useFakeTimers()
  vi.spyOn(api, 'getCapacity').mockResolvedValueOnce({ ageMs: 1500, cpu: { percent: 11, scope: 'host' }, memory: 'unavailable' }).mockImplementation(() => new Promise(() => {}))
  render(<QueryClientProvider client={client()}><Gauge /></QueryClientProvider>)
  await act(() => vi.advanceTimersByTimeAsync(4400))
  expect(screen.getByText(/11/)).toBeTruthy()
  await act(() => vi.advanceTimersByTimeAsync(100))
  expect(screen.getByText(/stale/)).toBeTruthy()
  expect(screen.queryByText(/11/)).toBeNull()
})

it('prevents duplicate adds and restores a draft after a lost response and failed readback', async () => {
  const add = vi.spyOn(api, 'addMainHost').mockRejectedValue(new Error('Lost response'))
  const { list } = show(true, true)
  fireEvent.click(await screen.findByText('Add a host'))
  expect(document.querySelector('datalist option')?.getAttribute('value')).toBe('gpu')
  const input = screen.getByLabelText<HTMLInputElement>('SSH alias')
  fireEvent.change(input, { target: { value: 'custom' } })
  list.mockRejectedValueOnce(new Error('Read failed'))
  fireEvent.submit(input.form!)
  fireEvent.submit(input.form!)
  fireEvent.click(await screen.findByText('Reload hosts'))
  await screen.findByText(/Lost response/)
  expect(screen.getByLabelText<HTMLInputElement>('SSH alias').value).toBe('custom')
  expect(add).toHaveBeenCalledTimes(1)
})

it('retries only the selected entry and forgets offline hosts only after confirmation', async () => {
  const retry = vi.spyOn(api, 'retryMainHost').mockRejectedValue(new Error('Still paused'))
  const remove = vi.spyOn(api, 'removeMainHost').mockResolvedValue({ removed: true, id: 'lab' })
  show(true)
  fireEvent.click(await screen.findByText('Try again'))
  await screen.findByText(/Still paused/)
  expect(retry).toHaveBeenCalledWith('lab', 'original')
  fireEvent.click(screen.getByText('Remove'))
  fireEvent.click(screen.getByText('Cancel'))
  expect(remove).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('Remove'))
  expect(screen.getByText(/tasks keep running/)).toBeTruthy()
  fireEvent.click(screen.getByText('Remove host'))
  await waitFor(() => expect(remove).toHaveBeenCalledWith('lab', 'original'))
})

it('cancels obsolete readings on reconnect and stops polling until visible', async () => {
  vi.useFakeTimers()
  const capacity = vi.spyOn(api, 'getCapacity').mockImplementationOnce(() => new Promise(() => {}))
    .mockResolvedValue({ ageMs: 0, cpu: { percent: 42, scope: 'host' }, memory: 'unavailable' })
  const cache = client()
  const view = (connection: string) => <QueryClientProvider client={cache}><Gauge connection={connection} /></QueryClientProvider>
  const page = render(view('old'))
  const signal = capacity.mock.calls[0]![1]
  page.rerender(view('new'))
  expect(signal.aborted).toBe(true)
  await act(() => vi.advanceTimersByTimeAsync(3100))
  expect(screen.getByText(/42/)).toBeTruthy()
  expect(capacity).toHaveBeenCalledTimes(3)
  act(() => { window.dispatchEvent(new Event('pagehide')) })
  await act(() => vi.advanceTimersByTimeAsync(12000))
  expect(capacity).toHaveBeenCalledTimes(3)
  act(() => { window.dispatchEvent(new Event('pageshow')) })
  expect(capacity).toHaveBeenCalledTimes(4)
})

it('bounds a slow retry, reads back once and lets live state replace uncertain feedback', async () => {
  const { queryClient, list } = show(true)
  const button = await screen.findByText('Try again')
  const deadline = new AbortController()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal)
  const send = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener('abort', () => reject(init.signal?.reason))
  }))
  const restore = setApiTransport(send)
  try {
    fireEvent.click(button)
    fireEvent.click(button)
    await waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    expect(screen.getByText<HTMLButtonElement>('Add a host').disabled).toBe(false)
    expect(new Headers(send.mock.calls[0]?.[1]?.headers).get('If-Match')).toBe('original')
    deadline.abort(new DOMException('Timed out', 'TimeoutError'))
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByText<HTMLButtonElement>('Try again').disabled).toBe(false))
    expect(screen.queryByText(/cannot reach/i)).toBeNull()
    expect(screen.getByText(/retry may still be running/i).closest('section')?.id).toBe('host-lab')
    expect(timeout.mock.calls[0]?.[0]).toBeLessThan(30_000)
    for (const state of ['connecting', 'connected', 'unreachable'] as const) {
      list.mockResolvedValue({ hosts: [{ ...host, state }], sshSuggestions: [] })
      await act(() => queryClient.invalidateQueries())
      await waitFor(() => expect(document.querySelector('#host-lab [data-host-state]')?.getAttribute('data-host-state')).toBe(state))
      expect(screen.queryByText(/retry may still be running|cannot reach/i)).toBeNull()
    }
    expect(send).toHaveBeenCalledTimes(1)
  } finally { restore() }
})

it('does not attach a late retry failure to a replacement with the same ID', async () => {
  const { list } = show(true)
  const retry = vi.spyOn(api, 'retryMainHost').mockRejectedValue(new Error('Old connection failed'))
  const button = await screen.findByText('Try again')
  list.mockResolvedValue({ hosts: [{ ...host, revision: 'replacement', label: 'New Lab' }], sshSuggestions: [] })
  fireEvent.click(button)
  await screen.findByText('New Lab')
  await waitFor(() => expect(screen.getByText<HTMLButtonElement>('Try again').disabled).toBe(false))
  expect(screen.queryByText('Old connection failed')).toBeNull()
  expect(retry).toHaveBeenCalledTimes(1)
})

it('keeps a lost add locked until the overlapping retry finishes the replacement readback', async () => {
  let finishRetry!: () => void
  const retry = vi.spyOn(api, 'retryMainHost').mockImplementation(() => new Promise((_, reject) => {
    finishRetry = () => reject(new Error('Still paused'))
  }))
  const add = vi.spyOn(api, 'addMainHost').mockRejectedValue(new Error('Lost response'))
  const { list, queryClient } = show(true)
  fireEvent.click(await screen.findByText('Try again'))
  await waitFor(() => expect(retry).toHaveBeenCalledOnce())
  fireEvent.click(screen.getByText('Add a host'))
  const input = screen.getByLabelText<HTMLInputElement>('SSH alias')
  fireEvent.change(input, { target: { value: 'custom' } })
  const reads: (() => void)[] = []
  list.mockImplementation(() => new Promise(resolve => {
    reads.push(() => resolve({ hosts: [host], sshSuggestions: [] }))
  }))
  const stale = queryClient.invalidateQueries({ queryKey: [...mainQueryKeys.hosts, 'manage'] })
  expect(reads).toHaveLength(1)
  fireEvent.submit(input.form!)
  await waitFor(() => expect(reads).toHaveLength(2))
  await stale
  expect(list.mock.calls[1]?.[0]?.signal?.aborted).toBe(true)
  await act(async () => finishRetry())
  await waitFor(() => expect(reads).toHaveLength(3))
  expect(list.mock.calls[2]?.[0]?.signal?.aborted).toBe(true)
  await act(async () => { reads[0]!(); reads[1]!() })
  await act(async () => { fireEvent.submit(input.form!) })
  expect(add).toHaveBeenCalledOnce()
  await act(async () => reads[2]!())
  await screen.findByText(/Lost response/)
  expect(screen.getByText<HTMLButtonElement>('Add host').disabled).toBe(false)
})
