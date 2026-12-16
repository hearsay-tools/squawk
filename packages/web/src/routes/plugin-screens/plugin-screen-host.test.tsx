import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { setApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import { PluginScreenHost } from './plugin-screen-host'
import { matchScreen } from '@/lib/plugin-screens'

const notes = { id: 'notes', scope: 'project', title: 'Notes', route: '/notes', entryUrl: '/screen.mjs', styleUrl: '/screen.css' } as const
const Ready = () => <h1>Ready</h1>
const link = () => document.querySelector<HTMLLinkElement>('link[rel=stylesheet]')!

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  setApiBaseUrl('')
})

it('matches only complete segments in this scope and prefers the longest prefix', () => {
  const detail = { ...notes, route: '/notes/all' }
  expect(matchScreen('/%6Eotes/all/42', 'project', [notes, detail])).toBe(detail)
  for (const path of ['/NOTES', '/notes%2Fall', '/notes-other']) expect(matchScreen(path, 'project', [notes])).toBeUndefined()
  expect(matchScreen('/notes', 'workspace', [notes])).toBeUndefined()
})

it('waits for CSS and discards the previous host stylesheet and component', async () => {
  const load = vi.fn(async () => ({ default: Ready }))
  const view = render(<PluginScreenHost screen={notes} load={load} />)
  expect(screen.getByRole('status').textContent).toBe('Loading Notes…')
  const first = link()
  fireEvent.load(first)
  const page = await screen.findByText('Ready')
  expect(page.closest('[data-slot="plugin-screen-host"]')).not.toBeNull()
  setApiBaseUrl('/api/v1/hosts/other')
  view.rerender(<PluginScreenHost screen={notes} load={load} />)
  expect(first.isConnected).toBe(false)
  expect(screen.queryByText('Ready')).toBeNull()
  expect(link().getAttribute('href')).toBe('/api/v1/hosts/other/screen.css')
  fireEvent.error(link())
  await screen.findByText('Ready')
  expect(load).toHaveBeenLastCalledWith('/api/v1/hosts/other/screen.mjs')
  view.unmount()
  expect(link()).toBeNull()
})

it('contains import and render failures and retries with a fresh module URL', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  const load = vi.fn(async (_url: string) => ({ default: Ready }))
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ default: () => { throw new Error('render') } })
  const { styleUrl: _style, ...plain } = notes
  render(<PluginScreenHost screen={plain} load={load} />)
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
  render(<PluginScreenHost screen={plain} load={load} />)
  const alert = await screen.findByRole('alert')
  expect(alert.textContent).toContain('Could not open Notes')
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
  await screen.findByText('Ready')
  expect(load).toHaveBeenCalledTimes(2)
})

it('mounts after three seconds when the stylesheet never answers', async () => {
  vi.useFakeTimers()
  render(<PluginScreenHost screen={notes} load={async () => ({ default: Ready })} />)
  await act(() => vi.advanceTimersByTimeAsync(2999))
  expect(screen.queryByText('Ready')).toBeNull()
  await act(() => vi.advanceTimersByTimeAsync(1))
  expect(screen.getByText('Ready')).toBeTruthy()
})
