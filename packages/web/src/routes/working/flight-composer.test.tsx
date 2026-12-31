import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useEffect } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { ServerOfflineContext } from '@/api/server-connection'
import { setApiTransport } from '@/api/transport'
import { RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { useComposerDraft } from '@/routes/task-thread/composer-draft'
import { ThreadView } from '@/routes/task-thread/task-thread'
import { reduceThreadOnce } from '@/routes/task-thread/shared-thread'
import { NOW } from './activity.testkit'
import { flightRows, projectFlights, type FlightRow } from './flight-model'
import { FlightLock } from './flight-lock'
import { useFlightSelection } from './use-flight-selection'

const record = (id: string) => makeRunRecord({ id, title: `Task ${id}`, status: RUN_STATUS.running, squawkCode: '0100' })
const first = record('one'), second = record('two')
const row = (project: string, run: typeof first) => flightRows(projectFlights(project, [toRunSummary(run)], undefined), NOW)[0]!
const a = row('alpha', first), b = row('beta', second)
const image = { data: 'AAAA', mediaType: 'image/png' }
const pending = { ...image, name: 'map.png', isImage: true }
const field = () => screen.findByRole<HTMLTextAreaElement>('textbox')
const path = '/api/v1/p/alpha/runs/one'

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  Element.prototype.scrollIntoView = vi.fn()
})
afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function Panel({ rows, visible, wide }: { rows: FlightRow[]; visible: FlightRow[]; wide: boolean }) {
  const selection = useFlightSelection(rows, visible, wide)
  // A click in the list opens the lock.
  useEffect(() => { selection.select?.(visible[0]!) }, [])
  const draft = useComposerDraft(first.id)
  return <>
    <button onClick={() => selection.select?.(a)}>Select one</button>
    <button onClick={() => selection.select?.(b)}>Select two</button>
    <button onClick={() => draft.setAttachments([pending])}>Stage map</button>
    {wide && <FlightLock now={NOW} projects={[]} selection={selection} uncertain={false} />}
  </>
}

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryDelay: 0, enabled: false } } })
  let release!: (response: Response) => void
  const sent = new Promise<Response>(resolve => { release = resolve })
  const posts: [string, unknown][] = []
  const reads: string[] = []
  const context = vi.fn(async () => Response.json({ contextEvents: [], asOfSeq: 0 }))
  const detail = vi.fn(async () => Response.json(first))
  setApiTransport(async (url, init) => {
    if (init?.method === 'POST') {
      posts.push([url, init.body ? JSON.parse(String(init.body)) : undefined])
      return sent
    }
    reads.push(url)
    if (url.startsWith('/api/v1/models?')) return Response.json({ models: [] })
    if (url === path) return detail()
    if (url.endsWith('/history')) return Response.json({ events: [], itemCount: 0, liveCursor: 'tail', asOfSeq: 0, hasOlder: false })
    if (url.endsWith('/history-context')) return context()
    if (url.endsWith('/two')) return Response.json(second)
    return Response.json([])
  })
  const draw = (rows = [a, b], visible = rows, wide = true, offline = false) => <QueryClientProvider client={client}>
    <ServerOfflineContext.Provider value={offline}><MemoryRouter><Panel rows={rows} visible={visible} wide={wide} /></MemoryRouter></ServerOfflineContext.Provider>
  </QueryClientProvider>
  const thread = <QueryClientProvider client={client}><MemoryRouter>
    <ThreadView run={first} thread={reduceThreadOnce([], true)} />
  </MemoryRouter></QueryClientProvider>
  return { client, detail, context, draw, thread, release, posts, reads }
}

async function type(text: string) {
  const input = await field()
  fireEvent.focus(input)
  fireEvent.change(input, { target: { value: text } })
}

it('requires a new matching detail even with a cached task, and permits retry', async () => {
  const { client, detail, draw } = mount()
  client.setQueryData(['alpha', 'runs', 'detail', 'one'], first)
  detail.mockResolvedValueOnce(Response.json(second)).mockResolvedValueOnce(Response.json({}, { status: 404 }))
  render(draw())
  expect(screen.queryByRole('textbox')).toBeNull()
  for (let i = 1; i <= 2; i++) {
    const retry = await screen.findByRole('button', { name: 'Retry' })
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
    expect(screen.getByRole('link', { name: 'Open thread' })).toBeTruthy()
    fireEvent.click(retry)
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(i + 1))
  }
  expect(await field()).toBeTruthy()
})

it.each(['departure', 'narrow'])('shares text and attachments with Session after %s', async mode => {
  const { draw, thread } = mount()
  const view = render(draw())
  await type('my map')
  fireEvent.click(screen.getByText('Stage map'))
  view.rerender(mode === 'departure' ? draw([b]) : draw([a], [a], false))
  expect(screen.queryByRole('textbox')).toBeNull()
  if (mode === 'departure') expect(screen.getByText(/has left In flight/)).toBeTruthy()
  view.rerender(thread)
  expect((await field()).value).toBe('my map')
  expect(screen.getByLabelText('Remove map.png')).toBeTruthy()
  await type('from Session')
  view.rerender(draw())
  expect((await field()).value).toBe('from Session')
  expect(screen.getByLabelText('Remove map.png')).toBeTruthy()
})

it('closes with Escape from the message field, after its question, and keeps the draft', async () => {
  const { draw } = mount()
  render(draw())
  await type('my map')
  fireEvent.click(screen.getByText('Stage map'))
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Stop' }))
  fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
  fireEvent.keyDown(await screen.findByRole('alertdialog'), { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  const input = await field()
  fireEvent.keyDown(input, { key: 'Escape', isComposing: true })
  expect(await field()).toBe(input)
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(screen.getByText('Select one'))
  expect((await field()).value).toBe('my map')
  expect(screen.getByLabelText('Remove map.png')).toBeTruthy()
})

it.each(['success', 'failure', 'new draft'])('keeps task identity through selection, order, grouping and late %s', async result => {
  const { draw, release, posts, reads } = mount()
  const view = render(draw())
  await type('my map')
  fireEvent.click(screen.getByText('Stage map'))
  fireEvent.click(screen.getByText('Select two'))
  expect((await field()).value).toBe('')
  await type('another project')
  fireEvent.click(screen.getByText('Select one'))
  view.rerender(draw([b, a], [b]))
  expect((await field()).value).toBe('my map')
  expect(reads).toContain(`${path}/history`)
  fireEvent.click(screen.getByLabelText('Send'))
  fireEvent.click(screen.getByText('Select two'))
  await waitFor(() => expect(posts).toEqual([[`${path}/messages`, { text: 'my map', images: [image] }]]))
  if (result === 'new draft') {
    fireEvent.click(screen.getByText('Select one'))
    await type('edited')
    fireEvent.click(screen.getByText('Select two'))
  }
  await act(async () => release(Response.json({ delivered: true }, { status: result === 'failure' ? 500 : 200 })))
  expect((await field()).value).toBe('another project')
  fireEvent.click(screen.getByText('Select one'))
  expect((await field()).value).toBe(result === 'new draft' ? 'edited' : result === 'failure' ? 'my map' : '')
  expect(Boolean(screen.queryByLabelText('Remove map.png'))).toBe(result === 'failure')
})

const detailKey = ['alpha', 'runs', 'detail', 'one']
const waiting = { ...first, status: RUN_STATUS.waiting }
const holding = { ...a, group: 'Holding' as const, run: toRunSummary(waiting) }

it('retains the editor through failed reads, a failed send and recovery', async () => {
  const { client, draw, context, detail, posts, release } = mount()
  const view = render(draw())
  await type('my map')
  fireEvent.click(screen.getByText('Stage map'))
  const input = await field()
  act(() => { input.focus(); input.setSelectionRange(2, 4) })
  const check = () => {
    expect(document.activeElement).toBe(input)
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(['my map', 2, 4])
    expect(screen.getByLabelText('Remove map.png')).toBeTruthy()
  }
  view.rerender(draw([a], [a], true, true))
  check()
  context.mockRejectedValue(new Error('offline'))
  detail.mockRejectedValueOnce(new Error('offline'))
  const contextKey = ['run-history-context', 'alpha', 'one']
  await act(async () => {
    await client.invalidateQueries({ queryKey: detailKey })
    await client.invalidateQueries({ queryKey: contextKey })
  })
  expect(client.getQueryState(contextKey)?.status).toBe('error')
  expect(client.getQueryState(detailKey)?.status).toBe('error')
  check()
  fireEvent.click(screen.getByLabelText('Send'))
  await waitFor(() => expect(posts).toHaveLength(1))
  await act(async () => release(Response.json({ error: 'Server unreachable' }, { status: 503 })))
  await screen.findByText(/Server unreachable/)
  check()
  view.rerender(draw())
  await waitFor(() => expect(client.getQueryState(detailKey)?.status).toBe('success'))
  check()
})

it.each([404, 503])('never trusts a failed first read or a refused task (%i) from cache while offline', async status => {
  const { client, draw, detail } = mount()
  client.setQueryData(detailKey, first)
  detail.mockRejectedValueOnce(new Error('offline'))
  render(draw([a], [a], true, true))
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
  await field()
  detail.mockResolvedValueOnce(Response.json({}, { status }))
  await act(async () => { await client.invalidateQueries({ queryKey: detailKey }) })
  await screen.findByRole('button', { name: 'Retry' })
  expect(screen.queryByRole('textbox')).toBeNull()
})

it.each([502, 504])('keeps the confirmed field and Stop on a gateway error (%i) only while lost', async status => {
  const { client, draw, detail } = mount()
  const view = render(draw())
  const input = await field()
  view.rerender(draw([a], [a], true, true))
  detail.mockResolvedValueOnce(new Response('Gateway error', { status }))
  await act(async () => { await client.invalidateQueries({ queryKey: detailKey }) })
  expect(client.getQueryState(detailKey)?.status).toBe('error')
  expect(await field()).toBe(input)
  expect(screen.getByRole('button', { name: 'Stop' })).toBeTruthy()
  view.rerender(draw())
  await waitFor(() => expect(client.getQueryState(detailKey)?.status).toBe('success'))
  expect(await field()).toBe(input)
  detail.mockResolvedValueOnce(new Response('Gateway error', { status }))
  await act(async () => { await client.invalidateQueries({ queryKey: detailKey }) })
  await screen.findByRole('button', { name: 'Retry' })
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull()
})

it('keeps the editor but does not stop a task it cannot read while offline', async () => {
  const { draw, detail, posts } = mount()
  render(draw([a], [a], true, true))
  const input = await field()
  await askStop()
  detail.mockRejectedValueOnce(new Error('offline'))
  fireEvent.click(screen.getByRole('button', { name: 'Stop task' }))
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  expect(await field()).toBe(input)
  expect(posts).toEqual([])
})

it.each(['row first', 'detail first'])('keeps focus, cursor and draft across running and waiting, %s', async order => {
  const { client, draw } = mount()
  const view = render(draw())
  await type('my message')
  const input = await field()
  act(() => { input.focus(); input.setSelectionRange(3, 5) })
  const check = () => {
    expect(screen.queryByRole('alert')).toBeNull()
    expect(document.activeElement).toBe(input)
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(['my message', 3, 5])
  }
  for (const [summary, detail, prompt] of [[holding, waiting, 'Reply'], [a, first, 'Message']] as const) {
    if (order === 'row first') view.rerender(draw([summary]))
    check()
    client.setQueryData(detailKey, detail)
    await waitFor(() => expect(input.placeholder).toContain(prompt))
    check()
    if (order === 'detail first') view.rerender(draw([summary]))
    check()
  }
})

it('heals a lost detail change without a Retry click', async () => {
  const { detail, draw } = mount()
  const view = render(draw())
  const input = await field()
  detail.mockResolvedValueOnce(Response.json(waiting))
  view.rerender(draw([holding]))
  // bound: allow the one-second reconciliation timer and the resulting detail read.
  await waitFor(() => expect(input.placeholder).toContain('Reply'), { timeout: 3000 })
  expect(detail).toHaveBeenCalledTimes(2)
})

it('keeps the chosen engine through a change in status', async () => {
  const { client, draw, detail } = mount()
  client.setQueryData(['workspace', 'runners'], RUNNERS_RESPONSE)
  client.setQueryData(['workspace', 'providers', 'status'], {
    providers: ['claude', 'codex'].map(provider => ({ provider, enabled: true, status: 'connected' })),
  })
  const closed = { ...first, status: RUN_STATUS.done, runner: 'claude', steps: [{ id: 'step', sessionId: 'old' }] }
  detail.mockResolvedValueOnce(Response.json(closed))
  const parent = { ...holding, run: { ...holding.run, status: RUN_STATUS.done } }
  const view = render(draw([parent]))
  fireEvent.click(await screen.findByRole('button', { name: /Agent settings/ }))
  fireEvent.pointerDown(screen.getByRole('button', { name: /^Runner · / }))
  fireEvent.click(await screen.findByRole('menuitemradio', { name: /Codex/ }))
  view.rerender(draw([a]))
  client.setQueryData(detailKey, first)
  await waitFor(() => expect(screen.queryByLabelText('Continue')).toBeNull())
  view.rerender(draw([parent]))
  client.setQueryData(detailKey, closed)
  expect(await screen.findByRole('button', { name: /Agent settings: Codex/ })).toBeTruthy()
})

it.each(['keys', 'order'])('reads only the resting task after 30 quick changes of %s', async mode => {
  const { draw, reads, posts } = mount()
  const others = Array.from({ length: 29 }, (_, i) => row('alpha', record(`skip-${i}`)))
  const rows = mode === 'keys' ? [...others, a] : [a, ...others]
  const view = render(draw(rows))
  for (const i of rows.keys()) {
    if (mode === 'keys') fireEvent.keyDown(document.body, { key: 'j' })
    else view.rerender(draw([...rows.slice(i), ...rows.slice(0, i)]))
  }
  await field()
  expect(reads.filter(url => url.includes('/runs/')).sort()).toEqual([path, `${path}/cockpit-items`, `${path}/history`, `${path}/history-context`, `${path}/queue-reason`])
  expect(posts).toEqual([])
})

async function askStop() {
  const button = await screen.findByRole('button', { name: 'Stop' })
  fireEvent.pointerDown(button)
  fireEvent.click(button)
  return screen.findByRole('alertdialog')
}

it('freezes the title and target across renaming, reordering, a new group and a late detail', async () => {
  const { draw, detail, posts, release } = mount()
  const view = render(draw())
  const dialog = await askStop()
  expect(posts).toEqual([])
  view.rerender(draw([b, { ...holding, run: { ...holding.run, title: 'Renamed' } }], [b]))
  expect(dialog.textContent).toContain('Task one')
  expect(dialog.textContent).not.toContain('Renamed')
  detail.mockResolvedValueOnce(Response.json(waiting))
  fireEvent.click(screen.getByRole('button', { name: 'Stop task' }))
  await waitFor(() => expect(posts).toEqual([[`${path}/cancel`, undefined]]))
  expect(detail).toHaveBeenCalledTimes(2)
  await act(async () => release(Response.json({ cancelled: true })))
})

it.each(['selection', 'departure', 'read error', 'ended', 'wrong id'])('revokes the question on %s without writing', async mode => {
  const { detail, posts, draw, client } = mount()
  const view = render(draw())
  await askStop()
  if (mode === 'selection') fireEvent.click(screen.getByText('Select two'))
  else if (mode === 'departure') view.rerender(draw([b]))
  else if (mode === 'read error') {
    detail.mockResolvedValueOnce(Response.json({}, { status: 404 }))
    await act(async () => { await client.invalidateQueries({ queryKey: detailKey }) })
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeTruthy()
  } else {
    detail.mockResolvedValueOnce(Response.json(mode === 'ended' ? { ...first, status: RUN_STATUS.done } : second))
    fireEvent.click(screen.getByRole('button', { name: 'Stop task' }))
    await waitFor(() => expect(detail).toHaveBeenCalledTimes(2))
  }
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  expect(posts).toEqual([])
})

it('does not send Stop if selection changes while confirming the task', async () => {
  const { draw, detail, posts } = mount()
  render(draw())
  await askStop()
  let finish!: (response: Response) => void
  detail.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  fireEvent.click(screen.getByRole('button', { name: 'Stop task' }))
  await waitFor(() => expect(detail).toHaveBeenCalledTimes(2))
  fireEvent.click(screen.getByText('Select two'))
  await act(async () => finish(Response.json(first)))
  await field()
  expect(screen.queryByRole('alertdialog')).toBeNull()
  expect(posts).toEqual([])
})
