import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { setApiTransport } from '@/api/transport'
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
  const draft = useComposerDraft(first.id)
  return <>
    <button onClick={() => selection.select?.(a)}>Select one</button>
    <button onClick={() => selection.select?.(b)}>Select two</button>
    <button onClick={() => draft.setAttachments([pending])}>Stage map</button>
    {wide && <FlightLock now={NOW} projects={[]} selection={selection} uncertain={false} />}
  </>
}

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } })
  let release!: (response: Response) => void
  const sent = new Promise<Response>(resolve => { release = resolve })
  const posts: [string, unknown][] = []
  const reads: string[] = []
  const detail = vi.fn(async () => Response.json(first))
  setApiTransport(async (url, init) => {
    if (init?.method === 'POST') {
      posts.push([url, init.body ? JSON.parse(String(init.body)) : undefined])
      return sent
    }
    reads.push(url)
    if (url === path) return detail()
    if (url.endsWith('/history')) return Response.json({ events: [], itemCount: 0, liveCursor: 'tail', asOfSeq: 0, hasOlder: false })
    if (url.endsWith('/history-context')) return Response.json({ contextEvents: [], asOfSeq: 0 })
    if (url.endsWith('/two')) return Response.json(second)
    return Response.json([])
  })
  const draw = (rows = [a, b], visible = rows, wide = true) => <QueryClientProvider client={client}>
    <MemoryRouter><Panel rows={rows} visible={visible} wide={wide} /></MemoryRouter>
  </QueryClientProvider>
  const thread = <QueryClientProvider client={client}><MemoryRouter>
    <ThreadView run={first} thread={reduceThreadOnce([], true)} />
  </MemoryRouter></QueryClientProvider>
  return { client, detail, draw, thread, release, posts, reads }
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
