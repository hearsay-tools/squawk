import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { requestUpdateGuidance } from '@/api/update-guidance'
import { UpdateGuidanceDialog } from './update-guidance'

vi.mock('@/api/update-guidance', () => ({ requestUpdateGuidance: vi.fn() }))
const request = vi.mocked(requestUpdateGuidance)
const inspected = { state: 'inspected', dev: false, remainingMs: 300_000, id: crypto.randomUUID() } as const
const command = "npx -p @hearsay-tools/squawk@2.0.0 hsq serve --repo 'other repo' --port 0"
const message = 'This server: studio (127.0.0.1:4370). Running 0.21.0. Stable: 2.0.0. Run manually in /launch with the same shell environment.'
const ready = { ...inspected, state: 'ready', id: crypto.randomUUID(), channel: 'stable', message, command } as const
const view = (admin = true) => <UpdateGuidanceDialog admin={admin} onClose={vi.fn()} />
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
