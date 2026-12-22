import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import type { CockpitScreen } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { mainQueryKeys } from '@/api/hosts'
import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { matchMainScreen, matchScreen } from '@/lib/plugin-screens'
import { PluginScreenHost } from './plugin-screen-host'

const notes: CockpitScreen = {
  id: 'notes',
  scope: 'project',
  title: 'Notes',
  route: '/notes',
  entryUrl: '/api/v1/cockpit/screens/notes/entry.mjs',
  styleUrl: '/api/v1/cockpit/screens/notes/style.css',
}
const reports: CockpitScreen = {
  id: 'reports',
  scope: 'project',
  title: 'Reports',
  route: '/reports',
  entryUrl: '/api/v1/cockpit/screens/reports/entry.mjs',
  styleUrl: '/api/v1/cockpit/screens/reports/style.css',
}
const Ready = () => <h1>Ready</h1>
const link = () => document.querySelector<HTMLLinkElement>('link[rel=stylesheet]')

function renderHost(
  ui: React.ReactElement,
  options: { mainScreens?: readonly CockpitScreen[] } = {},
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  if (options.mainScreens !== undefined) {
    client.setQueryData(mainQueryKeys.health, { cockpitScreens: options.mainScreens })
  }
  const wrap = (node: React.ReactElement) => (
    <QueryClientProvider client={client}>
      <MemoryRouter>{node}</MemoryRouter>
    </QueryClientProvider>
  )
  const view = render(wrap(ui))
  return {
    ...view,
    client,
    rerenderHost: (next: React.ReactElement) => view.rerender(wrap(next)),
  }
}

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  resetHostContextForTests()
})

it('matches only complete segments in this scope and prefers the longest prefix', () => {
  const detail = { ...notes, route: '/notes/all' }
  expect(matchScreen('/%6Eotes/all/42', 'project', [notes, detail])).toBe(detail)
  for (const path of ['/NOTES', '/notes%2Fall', '/notes-other']) expect(matchScreen(path, 'project', [notes])).toBeUndefined()
  expect(matchScreen('/notes', 'workspace', [notes])).toBeUndefined()
})

it('matches a main screen only when id, scope, and route all agree', () => {
  expect(matchMainScreen(reports, [notes, reports])).toBe(reports)
  expect(matchMainScreen({ ...reports, scope: 'workspace' }, [reports])).toBeUndefined()
  expect(matchMainScreen({ ...reports, route: '/other' }, [reports])).toBeUndefined()
  expect(matchMainScreen({ ...reports, id: 'other' }, [reports])).toBeUndefined()
})

it('loads local screens with their stylesheet and discards the stylesheet when switching to a remote host', async () => {
  const load = vi.fn(async () => ({ default: Ready }))
  const view = renderHost(<PluginScreenHost screen={notes} load={load} />, { mainScreens: [reports] })
  expect(screen.getByRole('status').textContent).toBe('Loading Notes…')
  const first = link()!
  expect(first.getAttribute('href')).toBe(notes.styleUrl)
  fireEvent.load(first)
  const page = await screen.findByText('Ready')
  expect(page.closest('[data-slot="plugin-screen-host"]')).not.toBeNull()
  expect(load).toHaveBeenCalledWith(notes.entryUrl)

  initHostContext({ pathname: '/h/other/p/demo/notes' })
  view.rerenderHost(<PluginScreenHost screen={notes} load={load} />)
  expect(first.isConnected).toBe(false)
  expect(screen.queryByText('Ready')).toBeNull()
  expect(link()).toBeNull()
  expect(screen.getByRole('heading', { name: 'Notes isn’t available on remote hosts' })).toBeTruthy()
  expect(load).toHaveBeenCalledTimes(1)
  view.unmount()
  expect(link()).toBeNull()
})

it('loads a shared screen module and stylesheet from the main server when a remote host is open, ignoring remote asset URLs', async () => {
  initHostContext({ pathname: '/h/remote-b/p/demo/reports', mainApiBase: 'http://main.test' })
  const forgedRemote: CockpitScreen = {
    ...reports,
    entryUrl: '/api/v1/cockpit/screens/evil/entry.mjs',
    styleUrl: '/api/v1/cockpit/screens/evil/style.css',
  }
  const load = vi.fn(async (_url: string) => ({ default: Ready }))
  const view = renderHost(<PluginScreenHost screen={forgedRemote} load={load} />, { mainScreens: [reports] })
  const style = link()!
  expect(style.getAttribute('href')).toBe(`http://main.test${reports.styleUrl}`)
  fireEvent.load(style)
  await screen.findByText('Ready')
  expect(load).toHaveBeenCalledTimes(1)
  expect(load).toHaveBeenCalledWith(`http://main.test${reports.entryUrl}`)
  expect(load.mock.calls[0]?.[0]).not.toContain('/api/v1/hosts/')
  view.unmount()
})

it('shows a notice and never requests module or stylesheet for a screen registered only on the remote host', () => {
  initHostContext({ pathname: '/h/remote-b/p/demo/notes' })
  const load = vi.fn(async () => ({ default: Ready }))
  renderHost(<PluginScreenHost screen={notes} load={load} />, { mainScreens: [reports] })
  expect(screen.getByRole('heading', { name: 'Notes isn’t available on remote hosts' })).toBeTruthy()
  expect(
    screen.getByText('This screen comes from a plugin installed only on the remote host. The cockpit loads screen code only from the main server.'),
  ).toBeTruthy()
  const backLink = screen.getByRole('link', { name: 'Back to tasks' })
  expect(backLink.getAttribute('href')).toBe('/')
  expect(load).not.toHaveBeenCalled()
  expect(link()).toBeNull()
})

it('waits for main health on a remote host and retries main health on error without falling back to the gateway', async () => {
  initHostContext({ pathname: '/h/remote-b/p/demo/reports' })
  const fetchMock = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('main offline'))
    .mockResolvedValueOnce(Response.json({ cockpitScreens: [reports] }))
  vi.stubGlobal('fetch', fetchMock)
  const load = vi.fn(async () => ({ default: Ready }))

  renderHost(<PluginScreenHost screen={reports} load={load} />)
  expect(screen.getByRole('status').textContent).toBe('Loading Reports…')
  expect(load).not.toHaveBeenCalled()
  expect(link()).toBeNull()

  await screen.findByRole('alert')
  expect(screen.getByRole('heading', { name: 'Could not open Reports' })).toBeTruthy()
  expect(load).not.toHaveBeenCalled()
  expect(link()).toBeNull()

  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await waitFor(() => expect(link()).not.toBeNull())
  const style = link()!
  expect(style.getAttribute('href')).toBe(reports.styleUrl)
  fireEvent.load(style)
  await screen.findByText('Ready')
  expect(load).toHaveBeenCalledTimes(1)
  expect(load).toHaveBeenCalledWith(reports.entryUrl)
})

it('contains import and render failures and retries with a fresh module URL', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const load = vi.fn(async (_url: string) => ({ default: Ready }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ default: () => { throw new Error('render') } })
  const { styleUrl: _style, ...plain } = notes
  renderHost(<PluginScreenHost screen={plain} load={load} />)
  for (let attempt = 0; attempt < 2; attempt++) {
    await screen.findByRole('alert')
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  }
  await screen.findByText('Ready')
  expect(new Set(load.mock.calls.map(([url]) => url)).size).toBe(3)
})

it('treats a module without a default export as failed and recovers on retry', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const load = vi.fn(async (_url: string) => ({ default: Ready }))
    .mockResolvedValueOnce({} as unknown as { default: typeof Ready })
  const { styleUrl: _style, ...plain } = notes
  renderHost(<PluginScreenHost screen={plain} load={load} />)
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Could not open Notes')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('Ready')
  expect(load).toHaveBeenCalledTimes(2)
})

it('mounts after three seconds when the stylesheet never answers', async () => {
  vi.useFakeTimers()
  renderHost(<PluginScreenHost screen={notes} load={async () => ({ default: Ready })} />)
  await act(() => vi.advanceTimersByTimeAsync(2999))
  expect(screen.queryByText('Ready')).toBeNull()
  await act(() => vi.advanceTimersByTimeAsync(1))
  expect(screen.getByText('Ready')).toBeTruthy()
})

it('retries a failed screen on a plain HTTP origin where crypto.randomUUID is unavailable', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.stubGlobal('crypto', {})
  const load = vi.fn(async (_url: string) => ({ default: Ready }))
    .mockRejectedValueOnce(new Error('offline'))
  const { styleUrl: _style, ...plain } = notes
  renderHost(<PluginScreenHost screen={plain} load={load} />)
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('Ready')
  expect(load).toHaveBeenCalledTimes(2)
  expect(load.mock.calls[1]?.[0]).toMatch(/\/entry\.mjs\?retry=.+$/)
})
