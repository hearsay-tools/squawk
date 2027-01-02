import { StrictMode } from 'react'
import { ApiError } from '@/api/client-core'
import { setApiTransport } from '@/api/transport'
import { QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { reportHostGatewayError, resetHostConnectionForTests } from '@/api/host-connection'
import { mainQueryKeys } from '@/api/hosts'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import { AppShellContainer } from '@/components/app-shell-container'
import { ThemeProvider } from '@/components/theme-provider'
import { initHostContext, resetHostContextForTests, setMainApiBaseUrl } from '@/lib/host-context'
import { ProjectRouteMatcherContext } from '@/lib/project-route-matcher'
import { DESKTOP_MEDIA_QUERY } from '@/lib/use-desktop'
import { makeHealthResponse, makeHostProjectsEntry, makeHostsProjectsResponse, makeProject, makeProjectsResponse } from '@/test/multi-host.testkit'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { requestUpdateGuidance } from '@/api/update-guidance'
import { UpdateGuidanceDialog } from './update-guidance'

vi.mock('@/api/update-guidance', () => ({ requestUpdateGuidance: vi.fn() }))
const request = vi.mocked(requestUpdateGuidance)
const inspected = { state: 'inspected', dev: false, remainingMs: 300_000, id: crypto.randomUUID() } as const
const command = "npx -p @hearsay-tools/squawk@2.0.0 hsq serve --repo 'other repo' --port 0"
const message = 'This server: studio (127.0.0.1:4370). Running 0.21.0. Stable: 2.0.0. Run manually in /launch with the same shell environment.'
const ready = { ...inspected, state: 'ready', id: crypto.randomUUID(), channel: 'stable', message, command } as const
const view = (admin = true) => <UpdateGuidanceDialog access={admin ? 'admin' : 'reader'} onClose={vi.fn()} />
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
afterEach(() => { cleanup(); request.mockReset(); vi.unstubAllGlobals(); vi.useRealTimers() })

it('offers only Stable by default, prints the server result and rechecks once before copying', async () => {
  request.mockResolvedValueOnce(inspected).mockResolvedValueOnce(ready).mockResolvedValueOnce({ state: 'copied', command })
  const writeText = vi.fn().mockResolvedValue(undefined)
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  render(view())
  expect(await screen.findByText(command)).toBeTruthy()
  expect(screen.getByText(message)).toBeTruthy()
  expect(screen.queryByText('Dev')).toBeNull()
  click('Copy command')
  expect(await screen.findByText('Command copied.')).toBeTruthy()
  expect(writeText).toHaveBeenCalledExactlyOnceWith(command)
  expect(request.mock.calls.map(([body]) => body)).toEqual([{ action: 'inspect' }, { action: 'review', id: inspected.id }, { action: 'copy', id: ready.id }])
  expect(screen.queryByText('Copy command')).toBeNull()
})

it('requires a separate confirmation and leaves selectable text if the clipboard is unavailable', async () => {
  const dev = { ...inspected, dev: true }
  const lower = { ...dev, state: 'lower', channel: 'dev', message: 'This is a downgrade.', id: crypto.randomUUID() } as const
  const preview = 'npx -p @hearsay-tools/squawk@0.21.0-dev.13280 hsq'
  request.mockResolvedValueOnce(dev).mockResolvedValueOnce({ ...ready, dev: true }).mockResolvedValueOnce(lower)
    .mockResolvedValueOnce({ ...lower, state: 'ready', id: crypto.randomUUID(), command: preview }).mockResolvedValueOnce({ state: 'copied', command: preview })
  render(view())
  await screen.findByText(command)
  click('Dev')
  expect(await screen.findByText(lower.message)).toBeTruthy()
  expect(screen.queryByText(command)).toBeNull()
  expect(screen.queryByText(preview)).toBeNull()
  click('Confirm downgrade')
  await screen.findByText(preview)
  click('Copy command')
  expect(await screen.findByText(/Select the command/)).toBeTruthy()
  expect(screen.getByText(preview)).toBeTruthy()
  expect(request.mock.calls[2]![0]).toEqual({ action: 'review', id: ready.id, channel: 'dev' })
  expect(request.mock.calls[3]![0]).toEqual({ action: 'confirm', id: lower.id })
})

it('discards late results after grant loss and shows no channel choices to readers', async () => {
  let finish!: (value: typeof ready) => void
  request.mockResolvedValueOnce(inspected).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  request.mockResolvedValueOnce(inspected)
  const page = render(view())
  await act(async () => {})
  page.rerender(view(false))
  await act(async () => finish(ready))
  expect(screen.getByText(/administrator/)).toBeTruthy()
  expect(screen.queryByText('Nightly')).toBeNull()
  expect(screen.queryByText(command)).toBeNull()
  expect(request.mock.calls[1]![1].aborted).toBe(true)
})

it('clears private results on reconnect, reports lost replies and retries with a new inspection', async () => {
  request.mockResolvedValueOnce(inspected).mockResolvedValueOnce(ready).mockRejectedValueOnce(new Error('private data'))
  render(view())
  await screen.findByText(command)
  fireEvent(window, new Event('online'))
  expect(screen.queryByText(command)).toBeNull()
  click('Review again')
  expect(await screen.findByText(/Could not verify/)).toBeTruthy()
  expect(request.mock.calls[2]![0]).toEqual({ action: 'inspect' })
  expect(screen.queryByText('private data')).toBeNull()
})

it('expires a review even if no button is pressed', async () => {
  vi.useFakeTimers()
  request.mockResolvedValueOnce(inspected).mockResolvedValueOnce({ ...ready, remainingMs: 1000 })
  render(view())
  await act(async () => {})
  expect(screen.getByText(command)).toBeTruthy()
  await act(() => vi.advanceTimersByTimeAsync(1001))
  expect(screen.queryByText(command)).toBeNull()
  expect(screen.getByText('Review again')).toBeTruthy()
})

it('requires a new inspection for another channel after Stable is unavailable', async () => {
  const failed = { state: 'unavailable', message: 'Cannot verify Stable now.' } as const
  const fresh = { ...inspected, id: crypto.randomUUID() }
  request.mockResolvedValueOnce(inspected).mockResolvedValueOnce(failed).mockResolvedValueOnce(fresh)
    .mockResolvedValueOnce({ ...ready, state: 'held', channel: 'nightly', message: 'Keep your pin.' })
  render(view())
  await screen.findByText(failed.message)
  click('Nightly')
  await screen.findByText('Keep your pin.')
  expect(request.mock.calls.slice(2).map(([body]) => body)).toEqual([{ action: 'inspect' }, { action: 'review', id: fresh.id, channel: 'nightly' }])
})

it('does not send a stale Dev choice to a restarted launcher that is now locked', async () => {
  request.mockResolvedValueOnce({ ...inspected, dev: true }).mockResolvedValueOnce({ state: 'unavailable', message: 'Unavailable.' })
    .mockResolvedValueOnce(inspected)
  render(view())
  await screen.findByText('Unavailable.')
  click('Dev')
  await screen.findByText(/Could not verify/)
  expect(screen.queryByText('Dev')).toBeNull()
  expect(request).toHaveBeenCalledTimes(3)
})

it('does not copy a different command or accept an old continuation', async () => {
  request.mockResolvedValueOnce(inspected).mockResolvedValueOnce({ ...ready, id: inspected.id })
    .mockResolvedValueOnce(inspected).mockResolvedValueOnce(ready).mockResolvedValueOnce({ state: 'copied', command: 'other' })
  const writeText = vi.fn()
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  render(view())
  await screen.findByText(/Could not verify/)
  expect(screen.queryByText(command)).toBeNull()
  click('Review again')
  await screen.findByText(command)
  click('Copy command')
  await screen.findByText(/Could not verify/)
  expect(writeText).not.toHaveBeenCalled()
})

it('keeps the original instructions on clipboard refusal only until the review deadline', async () => {
  vi.useFakeTimers()
  const instructions = `${message} You confirmed a downgrade.`
  request.mockResolvedValueOnce(inspected).mockResolvedValueOnce({ ...ready, message: instructions, remainingMs: 1000 })
    .mockResolvedValueOnce({ state: 'copied', command })
  vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } })
  render(view())
  await act(() => vi.advanceTimersByTimeAsync(800))
  click('Copy command')
  await act(async () => {})
  expect(screen.getByText(command)).toBeTruthy()
  expect(screen.getByRole('status').textContent).toContain(instructions)
  expect(screen.queryByText('Copy command')).toBeNull()
  await act(() => vi.advanceTimersByTimeAsync(201))
  expect(screen.queryByText(command)).toBeNull()
  expect(screen.getByRole('status').textContent).not.toContain('/launch')
})

it.each(['reply', 'clipboard'])('discards late copy output while waiting for the %s', async pending => {
  vi.useFakeTimers()
  let finish!: () => void
  const delay = new Promise<void>(resolve => { finish = resolve })
  const writeText = vi.fn(async () => { await delay; throw new Error('denied') })
  vi.stubGlobal('navigator', { clipboard: { writeText } })
  request.mockResolvedValueOnce(inspected).mockResolvedValueOnce({ ...ready, remainingMs: 1000 })
    .mockImplementationOnce(async () => {
      if (pending === 'reply') await delay
      return { state: 'copied', command }
    })
  render(view())
  await act(() => vi.advanceTimersByTimeAsync(500))
  click('Copy command')
  await act(() => vi.advanceTimersByTimeAsync(501))
  await act(async () => finish())
  expect(writeText).toHaveBeenCalledTimes(pending === 'reply' ? 0 : 1)
  expect(screen.queryByText(command)).toBeNull()
  expect(screen.getByText(/no longer current/)).toBeTruthy()
})

function mountShell(remote: boolean, onTestFinished: (cleanup: () => void) => void, pending = false) {
  const basename = remote ? '/h/build' : '/'
  const pathname = `${remote ? basename : ''}/p/demo/working`
  initHostContext({ pathname })
  onTestFinished(() => { resetHostConnectionForTests(); resetHostContextForTests() })
  vi.stubGlobal('matchMedia', (q: string) => ({ matches: q === DESKTOP_MEDIA_QUERY, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
  onTestFinished(setApiTransport(() => new Promise<never>(() => {})))
  const client = createQueryClient()
  const project = makeProject('demo')
  const main = makeHealthResponse('demo')
  main.version = '0.21.0'
  main.capabilities.settingsAdmin = true
  const key = remote ? mainQueryKeys.health : queryKeys.health
  if (remote) client.setQueryData(queryKeys.health, makeHealthResponse('demo'))
  if (!pending) client.setQueryData(key, main)
  client.setQueryData(workspaceQueryKeys.projects, makeProjectsResponse([project]))
  client.setQueryData(mainQueryKeys.hostsProjects, makeHostsProjectsResponse({ localProjects: [project],
    hosts: remote ? ['build', 'other'].map(id => makeHostProjectsEntry(id, 'unreachable', null, 'studio')) : [] }))
  if (remote) {
    reportHostGatewayError('build', 'host-unreachable')
    reportHostGatewayError('build', 'host-unreachable')
  }
  render(<QueryClientProvider client={client}><ThemeProvider><MemoryRouter basename={basename} initialEntries={[pathname]}>
    <ProjectRouteMatcherContext.Provider value={() => null}><AppShellContainer>Route</AppShellContainer></ProjectRouteMatcherContext.Provider>
  </MemoryRouter></ThemeProvider></QueryClientProvider>)
  return { client, key, main }
}

async function reviewEntry() {
  fireEvent.keyDown(document.querySelector('[data-slot="ground-button"]')!, { key: 'Enter' })
  return screen.findByRole('menuitem', { name: 'Review updates' })
}

it.for([false, true])('uses only main health with no hosts or duplicate offline labels (remote: %s)', async (remote, { onTestFinished }) => {
  request.mockResolvedValueOnce(inspected).mockResolvedValueOnce(ready)
  const { client, key } = mountShell(remote, onTestFinished)
  const entry = await reviewEntry()
  expect(document.querySelector('[data-slot="version-chip"]')?.textContent).toBe('v0.21.0')
  fireEvent.click(entry)
  await screen.findByText(command)
  expect(request).toHaveBeenCalledTimes(2)
  act(() => { client.getQueryCache().find({ queryKey: key })!.setState({ status: 'error', error: new Error('Main offline') }) })
  await waitFor(() => expect(screen.queryByText(command)).toBeNull())
  expect(request).toHaveBeenCalledTimes(2)
})

const help = 'Ask the host operator to run hsq remote-settings enable --port 4370.'

it.for([false, true])('waits for the first main answer, then binds until grant loss (remote: %s)', async (remote, { onTestFinished }) => {
  const { client, key, main } = mountShell(remote, onTestFinished, true)
  request.mockResolvedValueOnce(inspected).mockResolvedValueOnce(ready)
  fireEvent.click(await reviewEntry())
  const dialog = screen.getByRole('dialog')
  expect(request).not.toHaveBeenCalled()
  act(() => { client.setQueryData(key, main) })
  await screen.findByText(command)
  expect(screen.getByRole('dialog')).toBe(dialog)
  act(() => { client.setQueryData(key, { ...main, capabilities: { ...main.capabilities, settingsAdmin: false } }) })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(request).toHaveBeenCalledTimes(2)
})

it('uses only a validated actual-port refusal for a reader after pending main health', async ({ onTestFinished }) => {
  const { client, key, main } = mountShell(true, onTestFinished, true)
  request.mockRejectedValueOnce(new ApiError(409, help, { command }))
  fireEvent.click(await reviewEntry())
  expect(screen.getByText(/Checking access/)).toBeTruthy()
  expect(request).not.toHaveBeenCalled()
  main.capabilities.settingsAdmin = false
  act(() => { client.setQueryData(key, main) })
  await screen.findByText(help)
  expect(screen.queryByRole('group', { name: 'Review channel' })).toBeNull()
  expect(screen.queryByText(command)).toBeNull()
  expect(request.mock.calls.map(([body]) => body)).toEqual([{ action: 'inspect' }])
})

it.each(['success', 'wrong status', 'invalid port', 'extra text'])('never starts a reader review or displays private data on %s', async mode => {
  if (mode === 'success') request.mockResolvedValueOnce({ ...inspected, dev: true })
  else request.mockRejectedValueOnce(new ApiError(mode === 'wrong status' ? 403 : 409,
    mode === 'invalid port' ? help.replace('4370', '65536') : mode === 'extra text' ? help + command : help))
  render(<StrictMode>{view(false)}</StrictMode>)
  await act(async () => {})
  expect(request.mock.calls.map(([body]) => body)).toEqual([{ action: 'inspect' }])
  expect(screen.getByRole('status').textContent).toBe('Ask an administrator of the main cockpit to review updates.')
  expect(screen.queryByText('Dev')).toBeNull()
})

it('does not request guidance after a failed first answer or automatically retry on recovery', async ({ onTestFinished }) => {
  const { client, key, main } = mountShell(false, onTestFinished, true)
  fireEvent.click(await reviewEntry())
  act(() => { client.getQueryCache().find({ queryKey: key })!.setState({ status: 'error', error: new Error('Offline') }) })
  await screen.findByText(/Could not verify/)
  act(() => { client.setQueryData(key, main) })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(request).not.toHaveBeenCalled()
})

it('discards the first answer after a disconnect while access is pending', async ({ onTestFinished }) => {
  const { client, key, main } = mountShell(false, onTestFinished, true)
  fireEvent.click(await reviewEntry())
  fireEvent(window, new Event('offline'))
  expect(screen.queryByRole('dialog')).toBeNull()
  act(() => { client.setQueryData(key, main) })
  expect(request).not.toHaveBeenCalled()
})

it.for(['base', 'version', 'grant'])('aborts pending reader help on a main %s change without starting a review', async (change, { onTestFinished }) => {
  const { client, key, main } = mountShell(false, onTestFinished, true)
  const reader = { ...main, capabilities: { ...main.capabilities, settingsAdmin: false } }
  act(() => { client.setQueryData(key, reader) })
  let reject!: (error: Error) => void
  request.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
  fireEvent.click(await reviewEntry())
  await waitFor(() => expect(request).toHaveBeenCalledTimes(1))
  if (change === 'base') setMainApiBaseUrl('/other')
  act(() => { client.setQueryData(key, change === 'grant' ? main : { ...reader, latestVersion: '2.0.0', version: change === 'version' ? '1.0.0' : reader.version }) })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(request.mock.calls[0]![1].aborted).toBe(true)
  await act(async () => reject(new ApiError(409, help)))
  expect(screen.queryByText(help)).toBeNull()
  expect(request).toHaveBeenCalledTimes(1)
})
