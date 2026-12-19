import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createPortal } from 'react-dom'
import { afterEach, expect, it, vi } from 'vitest'
import type { CockpitComponent } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { mainQueryKeys } from '@/api/hosts'
import { queryKeys } from '@/api/queries'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { PluginComponentHost } from './plugin-component-host.tsx'

const field: CockpitComponent = {
  id: 'notes', place: 'settings-field', title: 'Notes', exportName: 'Field',
  entryUrl: '/api/v1/cockpit/components/notes/entry.mjs', styleUrl: '/api/v1/cockpit/components/notes/style.css',
}
const props = { componentId: field.id, place: field.place, projectId: 'demo' }
const links = () => [...document.querySelectorAll<HTMLLinkElement>('link[rel=stylesheet]')]
const Field = () => <p>Ready</p>

function mount(ui: React.ReactNode, active: CockpitComponent[] = [field], main?: CockpitComponent[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
  client.setQueryData(queryKeys.health, { cockpitComponents: active })
  if (main) client.setQueryData(mainQueryKeys.health, { cockpitComponents: main })
  const wrap = (node: React.ReactNode) => <QueryClientProvider client={client}>{node}</QueryClientProvider>
  const view = render(wrap(ui))
  return { client, update: (node: React.ReactNode) => view.rerender(wrap(node)), ...view }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  resetHostContextForTests()
  expect(links()).toHaveLength(0)
})

it('shares a stylesheet across a portal, forwards frame props and removes it on last unmount', async () => {
  const onClose = vi.fn()
  const load = vi.fn(async () => ({ Field: ({ projectId, runId, payload, onClose: close }: typeof input) =>
    <button onClick={close}>{projectId} {runId} {payload.note}</button> }))
  const input = { ...props, runId: 'task', payload: { note: 'Close' }, onClose }
  const host = <PluginComponentHost {...input} load={load} />
  const view = mount(<>{host}{createPortal(host, document.body)}</>)
  expect(screen.getAllByRole('status')).toHaveLength(2)
  expect(links()).toHaveLength(1)
  fireEvent.load(links()[0]!)
  const buttons = await screen.findAllByRole('button', { name: 'demo task Close' })
  expect(buttons).toHaveLength(2)
  expect(buttons[1]!.closest('[data-slot="plugin-component-host"]')).not.toBeNull()
  fireEvent.click(buttons[1]!)
  expect(onClose).toHaveBeenCalledOnce()
  const shared = links()[0]
  view.update(<>{host}</>)
  expect(links()[0]).toBe(shared)
  view.unmount()
  expect(links()).toHaveLength(0)
})

it('stops waiting for CSS at three seconds', async () => {
  vi.useFakeTimers()
  mount(<PluginComponentHost {...props} load={async () => ({ Field })} />)
  await act(() => vi.advanceTimersByTimeAsync(2999))
  expect(screen.getByRole('status').textContent).toBe('Loading Notes…')
  await act(() => vi.advanceTimersByTimeAsync(1))
  expect(screen.getByText('Ready')).toBeTruthy()
})

it.each(['fetch', 'missing', 'render'])('isolates a %s failure and retries a fresh module', async reason => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const load = vi.fn(async (_url: string) => ({ Field })).mockImplementationOnce(async () => {
    if (reason === 'fetch') throw new Error('offline')
    if (reason === 'missing') return Object.create({ Field })
    return { Field: () => { throw new Error('broken') } }
  })
  mount(<PluginComponentHost {...props} load={load} />)
  fireEvent.error(links()[0]!)
  // The alert commits before the failed attempt's effect cleanup releases the stylesheet.
  await waitFor(() => {
    expect(screen.getByRole('alert')).toBeTruthy()
    expect(links()).toHaveLength(0)
  })
  if (reason === 'fetch') vi.stubGlobal('crypto', {})
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  fireEvent.load(links()[0]!)
  expect(await screen.findByText('Ready')).toBeTruthy()
  expect(load.mock.calls[1]?.[0]).toMatch(reason === 'fetch' ? /entry\.mjs\?retry=.+$/ : /entry\.mjs\?retry=[\da-f-]{36}$/)
})

it('discards stale completions and detaches pending styles when the frame changes', async () => {
  let finish!: (value: { Field: typeof Field }) => void
  const pending = new Promise<{ Field: typeof Field }>(resolve => { finish = resolve })
  const view = mount(<PluginComponentHost {...props} load={() => pending} />)
  const first = links()[0]!
  fireEvent.load(first)
  view.update(<PluginComponentHost {...props} projectId="other" load={async () => ({ Field: () => <p>Other</p> })} />)
  expect(first.isConnected).toBe(false)
  fireEvent.load(links()[0]!)
  await screen.findByText('Other')
  await act(async () => finish({ Field }))
  expect(screen.queryByText('Ready')).toBeNull()
  view.update(<PluginComponentHost {...props} load={() => pending} />)
  const last = links()[0]!
  view.unmount()
  expect(last.onload).toBeNull()
})

it('does not fetch an absent or malformed registration', () => {
  const load = vi.fn()
  for (const active of [[], [{ ...field, entryUrl: '/wrong' }], [field, field]]) {
    const view = mount(<PluginComponentHost {...props} load={load} />, active)
    expect(view.container.textContent).toBe('')
    view.unmount()
  }
  expect(load).not.toHaveBeenCalled()
})

it('waits for main health and uses only its export and assets on a remote host', async () => {
  initHostContext({ pathname: '/h/remote/', mainApiBase: 'https://main.test' })
  vi.stubGlobal('fetch', () => new Promise(() => {}))
  const load = vi.fn(async () => ({ default: Field }))
  const view = mount(<PluginComponentHost {...props} load={load} />)
  expect(screen.getByRole('status')).toBeTruthy()
  expect(load).not.toHaveBeenCalled()
  expect(links()).toHaveLength(0)
  view.client.setQueryData(mainQueryKeys.health, { cockpitComponents: [{ ...field, exportName: 'default', styleUrl: undefined }] })
  await screen.findByText('Ready')
  expect(load).toHaveBeenCalledExactlyOnceWith(`https://main.test${field.entryUrl}`)
  expect(links()).toHaveLength(0)
})

it('shows a remote-only notice without requests for an absent or different place', () => {
  initHostContext({ pathname: '/h/remote/' })
  const load = vi.fn()
  for (const main of [[], [{ ...field, place: 'task-dialog' as const }]]) {
    const view = mount(<PluginComponentHost {...props} load={load} />, [field], main)
    expect(view.container.querySelector('[data-slot="plugin-component-remote-notice"]')).not.toBeNull()
    expect(links()).toHaveLength(0)
    view.unmount()
  }
  expect(load).not.toHaveBeenCalled()
})
