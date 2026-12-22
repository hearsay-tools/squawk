import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { Route, Routes, useLocation, useNavigate } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { setApiTransport } from '@/api/transport'
import { ListDetailScreen, type ListDetailScreenProps } from './index'
import { cssRules, renderWithCockpitKit } from './test'
import css from './list-detail-screen.css?raw'

const live = vi.hoisted(() => ({ topic: vi.fn(), read: vi.fn(), shared: false, finite: false }))
vi.mock('@/api/ws', async original => ({ ...await original<typeof import('@/api/ws')>(), subscribeTopic: live.topic }))
vi.mock('@/api/live-protocol', async original => ({ ...await original<typeof import('@/api/live-protocol')>(), allowedLiveRead: () => live.shared }))
vi.mock('@/api/live-reads', async original => ({ ...await original<typeof import('@/api/live-reads')>(), subscribeLiveRead: live.read }))
vi.mock('@/api/live-coordinator', async original => ({ ...await original<typeof import('@/api/live-coordinator')>(), liveTransport: () => live.finite ? 'finite' : 'shared' }))

afterEach(() => { cleanup(); vi.clearAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); live.finite = live.shared = false })
const one = { id: 'a', title: 'First' }
const two = { id: 'b', title: 'Second' }
const props: ListDetailScreenProps = {
  title: 'Notes', route: 'notes', fetchPage: async () => ({ items: [one, two] }),
  fetchDetail: async item => `<p>${item.title}</p>`,
}
function Reader() {
  const navigate = useNavigate()
  const location = useLocation()
  return <button onClick={() => navigate(-1)}>Back from {String(location.state)}</button>
}
const list = () => document.querySelector<HTMLElement>('[data-slot="list-detail-list"]')!
const more = () => screen.getByRole('button', { name: 'Load more' })

it.each(['row', 'preview', 'removed', 'failed'])('restores a deep POP, case %s', async mode => {
  let returning = false
  let failed = false
  const fetchPage = vi.fn(async (_q: string, before: string | undefined) => {
    if (!before) return { items: [one], nextCursor: 'next' }
    if (failed) throw new Error('page offline')
    return { items: returning && mode === 'removed' ? [] : [two] }
  })
  const { queryClient } = renderWithCockpitKit(
    <ListDetailScreen {...props} openTo={item => `/read/${item.id}`} openState={item => item.title} fetchPage={fetchPage} />,
    { initialEntries: [`/notes?q=${mode}`], routes: ui => <Routes><Route path="/notes" element={ui} /><Route path="/read/:id" element={<Reader />} /></Routes> },
  )
  await screen.findByRole('link', { name: 'First' })
  fireEvent.click(more())
  const row = await screen.findByRole('link', { name: 'Second' })
  expect(row.getAttribute('href')).toBe('/read/b')
  list().scrollTop = 850
  if (mode === 'preview') {
    fireEvent.click(screen.getByRole('button', { name: 'Preview Second' }))
    fireEvent.click(screen.getByRole('link', { name: 'Open reader' }))
  } else fireEvent.click(row)
  const back = await screen.findByText('Back from Second')
  queryClient.clear()
  returning = true
  failed = mode === 'failed'
  fireEvent.click(back)
  await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(4))
  await waitFor(() => expect(queryClient.isFetching()).toBe(0))
  if (failed || mode === 'removed') {
    expect(list().scrollTop).toBe(0)
    expect(screen.queryByRole('link', { name: 'Second' })).toBeNull()
    if (failed) {
      await waitFor(() => expect(more().hasAttribute('disabled')).toBe(false))
      failed = false
      list().scrollTop = 50
      fireEvent.click(more())
      expect(await screen.findByRole('link', { name: 'Second' })).not.toBe(document.activeElement)
      expect(list().scrollTop).toBe(50)
    }
  } else {
    await waitFor(() => expect(list().scrollTop).toBe(850))
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Second' }))
  }
})

it('opens a built-in frame, displays literal source, goes Back and clears the position on search', async () => {
  const options = { initialEntries: ['/notes'] }
  const view = renderWithCockpitKit(<ListDetailScreen {...props} />, options)
  const row = await screen.findByRole('link', { name: 'Second' })
  list().scrollTop = 100
  fireEvent.click(row)
  expect((await screen.findByTitle('Second')).hasAttribute('sandbox')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: 'Source' }))
  expect(screen.getByText('<p>Second</p>')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  await waitFor(() => expect(list().scrollTop).toBe(100))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'new' } })
  await waitFor(() => expect(list().scrollTop).toBe(0))
  view.unmount()
  renderWithCockpitKit(<ListDetailScreen {...props} />, options)
  await screen.findByRole('link', { name: 'First' })
  expect(list().scrollTop).toBe(0)
})

it('waits for health and declines absent capabilities before requesting data or live demand', async () => {
  setApiTransport(() => new Promise(() => {}))
  const fetchPage = vi.fn()
  const { queryClient } = renderWithCockpitKit(<ListDetailScreen {...props} capability="demo" liveTopicPrefix="notes:" fetchPage={fetchPage} />)
  expect(screen.getByRole('status')).toBeTruthy()
  act(() => { queryClient.setQueryData(['workspace', 'health'], { capabilities: {} }) })
  await screen.findByText('Page not found')
  expect(fetchPage).not.toHaveBeenCalled()
  expect(live.topic).not.toHaveBeenCalled()
})

it('shows a recoverable error without requesting data when the first health request fails', async () => {
  const answer = { version: '0.0.0', repoRoot: '/repo', repo: null, checks: [], defaultRunner: 'claude', forge: null, projects: [], bootProject: 'shop', capabilities: { demo: true } }
  const health = vi.fn().mockRejectedValueOnce(new Error('Server unreachable')).mockResolvedValue(Response.json(answer))
  setApiTransport(health)
  const fetchPage = vi.fn().mockResolvedValue({ items: [] })
  renderWithCockpitKit(<ListDetailScreen {...props} capability="demo" fetchPage={fetchPage} emptyState={{ title: 'No notes yet' }} />)
  expect((await screen.findByRole('alert')).textContent).toMatch(/cannot reach/i)
  expect(fetchPage).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('No notes yet')
  expect(health).toHaveBeenCalledTimes(2)
  expect(fetchPage).toHaveBeenCalled()
})

it('keeps the overlay behind the separate coarse-pointer sublink and outlines its row', () => {
  const rules = cssRules(css)
  expect(rules.find(rule => rule.selector === '.list-detail-open::after')?.declarations).toMatchObject({ position: 'absolute', inset: '0' })
  expect(rules.some(rule => rule.selector.includes(':has(.list-detail-open:focus-visible)') && rule.declarations.outline)).toBe(true)
  expect(rules.find(rule => rule.selector === '.list-detail-sublink' && rule.at.some(at => at.includes('pointer: coarse')))?.declarations).toMatchObject({ 'min-block-size': '44px' })
})

function deferred() {
  let resolve!: (page: { items: typeof one[] }) => void
  const promise = new Promise<{ items: typeof one[] }>(done => { resolve = done })
  return { promise, resolve }
}

const snapshot = { epoch: 'one', generation: 1, metadataGeneration: 0 }
it('patches a pending page and cached rows and rechecks on epoch reset', async () => {
  const pending = deferred()
  const fetchPage = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({ items: [one] })
  renderWithCockpitKit(<ListDetailScreen {...props} liveTopicPrefix="notes:" fetchPage={fetchPage}
    patchItemMetadata={(item, frame) => ({ ...item, title: String(frame.title) })} />)
  expect(live.topic).toHaveBeenCalledWith('notes:default', expect.any(Function))
  const send = live.topic.mock.calls[0]![1]
  act(() => send({ ...snapshot, type: 'metadata', metadataGeneration: 1, title: 'Updated' }))
  pending.resolve({ items: [one] })
  await screen.findByRole('link', { name: 'Updated' })
  act(() => send({ ...snapshot, type: 'metadata', metadataGeneration: 2, title: 'Latest' }))
  await screen.findByRole('link', { name: 'Latest' })
  expect(fetchPage).toHaveBeenCalledOnce()
  act(() => send({ ...snapshot, epoch: 'two', type: 'snapshot' }))
  await screen.findByRole('link', { name: 'First' })
})

it('takes an immediate finite lease and shares allowed polling demand', async () => {
  live.shared = live.finite = true
  const handler = vi.fn(() => snapshot)
  const release = vi.fn()
  live.read.mockReturnValueOnce(release)
  const view = renderWithCockpitKit(<ListDetailScreen {...props} liveStatePath="/notes/state" />, { onPluginApi: handler })
  await waitFor(() => expect(handler).toHaveBeenCalledOnce())
  expect(live.read).toHaveBeenCalledWith({ path: '/api/v1/p/default/notes/state', intervalMs: 5000 }, expect.any(Function))
  view.unmount()
  expect(release).toHaveBeenCalledOnce()
})

it('polls custom paths every five seconds only while finite', async () => {
  vi.useFakeTimers()
  live.finite = true
  const handler = vi.fn(() => snapshot)
  const view = renderWithCockpitKit(<ListDetailScreen {...props} liveStatePath="/notes/state" />, { onPluginApi: handler })
  await act(() => vi.advanceTimersByTimeAsync(4999))
  expect(handler).toHaveBeenCalledOnce()
  await act(() => vi.advanceTimersByTimeAsync(1))
  expect(handler).toHaveBeenCalledTimes(2)
  expect(live.read).not.toHaveBeenCalled()
  live.finite = false
  view.rerender(<ListDetailScreen {...props} liveStatePath="/notes/state" />)
  await act(() => vi.advanceTimersByTimeAsync(5000))
  expect(handler).toHaveBeenCalledTimes(2)
})

it('reconciles all pages after a content change during pagination', async () => {
  const pending = deferred()
  const fetchPage = vi.fn().mockResolvedValueOnce({ items: [one], nextCursor: 'next' })
    .mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ items: [] }).mockResolvedValue({ items: [{ ...one, title: 'Replaced' }] })
  renderWithCockpitKit(<ListDetailScreen {...props} liveTopicPrefix="notes:" fetchPage={fetchPage} />)
  await screen.findByRole('link', { name: 'First' })
  fireEvent.click(more())
  act(() => live.topic.mock.calls[0]![1]({ ...snapshot, type: 'content' }))
  pending.resolve({ items: [two] })
  await screen.findByRole('link', { name: 'Replaced' })
  expect(fetchPage.mock.calls.map(call => call[1])).toEqual([undefined, 'next', 'next', undefined])
})

it('keeps the selected preview across replacement versions and retries a failed detail', async () => {
  const fetchPage = vi.fn().mockResolvedValueOnce({ items: [one, { ...two, previewKey: 'key' }] })
    .mockResolvedValue({ items: [one, { id: 'c', previewKey: 'key', title: 'Third' }] })
  const fetchDetail = vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new Error('offline')).mockResolvedValue('<p>ok</p>')
  renderWithCockpitKit(<ListDetailScreen {...props} liveTopicPrefix="notes:" fetchPage={fetchPage} fetchDetail={fetchDetail} />)
  await screen.findByText('Preview unavailable for this artifact.')
  fireEvent.click(screen.getByRole('button', { name: 'Preview Second' }))
  await screen.findByText('offline')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(document.querySelector('iframe')?.title).toBe('Second'))
  act(() => live.topic.mock.calls[0]![1]({ ...snapshot, type: 'content' }))
  await waitFor(() => expect(document.querySelector('iframe')?.title).toBe('Third'))
})

it('defers the search scroll reset until placeholder rows have been replaced', async () => {
  const pending = deferred()
  const fetchPage = vi.fn().mockResolvedValueOnce({ items: [one] }).mockReturnValueOnce(pending.promise)
  renderWithCockpitKit(<ListDetailScreen {...props} fetchPage={fetchPage} />)
  await screen.findByRole('link', { name: 'First' })
  list().scrollTop = 90
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'second' } })
  await waitFor(() => expect(fetchPage).toHaveBeenCalledTimes(2))
  expect(list().scrollTop).toBe(90)
  pending.resolve({ items: [two] })
  await screen.findByRole('link', { name: 'Second' })
  expect(list().scrollTop).toBe(0)
})

it('returns past frame history to the recorded list and restores focus without Navigation API', async () => {
  vi.stubGlobal('navigation', undefined)
  function FrameEntry() {
    const location = useLocation()
    const navigate = useNavigate()
    return <button onClick={() => navigate(location, { state: location.state })}>Frame anchor</button>
  }
  renderWithCockpitKit(<><FrameEntry /><ListDetailScreen {...props} /></>, { initialEntries: ['/notes?q=test'] })
  const row = await screen.findByRole('link', { name: 'Second' })
  list().scrollTop = 90
  fireEvent.click(row)
  await screen.findByRole('button', { name: 'Back' })
  fireEvent.click(screen.getByText('Frame anchor'))
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  expect(await screen.findByRole('link', { name: 'Second' })).toBe(document.activeElement)
  expect(list().scrollTop).toBe(90)
})

it('resolves a cold reader URL beyond page one and keeps the filter on Back', async () => {
  const fetchPage = vi.fn(async (_q: string, before: string | undefined) => before ? { items: [two] } : { items: [one], nextCursor: 'next' })
  renderWithCockpitKit(<ListDetailScreen {...props} fetchPage={fetchPage} />, { initialEntries: ['/notes?q=test&reader=b'] })
  expect(await screen.findByTitle('Second')).toBeTruthy()
  const back = screen.getByRole('button', { name: 'Back' })
  expect(fetchPage).toHaveBeenCalledTimes(2)
  fireEvent.click(back)
  expect(await screen.findByDisplayValue('test')).toBeTruthy()
})

it('stops at a failed reader page, retries manually and reports a missing item at the end', async () => {
  const fetchPage = vi.fn().mockResolvedValueOnce({ items: [one], nextCursor: 'next' })
    .mockRejectedValueOnce(new Error('page offline')).mockResolvedValue({ items: [two] })
  renderWithCockpitKit(<ListDetailScreen {...props} fetchPage={fetchPage} />, { initialEntries: ['/notes?reader=c'] })
  await screen.findByText('page offline')
  expect(fetchPage).toHaveBeenCalledTimes(2)
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('Item not found')
  expect(fetchPage).toHaveBeenCalledTimes(3)
  fireEvent.click(screen.getByRole('button', { name: 'Back' }))
  await screen.findByRole('link', { name: 'First' })
})
