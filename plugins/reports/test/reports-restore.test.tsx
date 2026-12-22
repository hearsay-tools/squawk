import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { renderWithCockpitKit, seedCockpitTestState } from '@hearsay-tools/squawk/cockpit-kit/test'
import ReportsScreen from '../src/screen/reports-screen'

function entry(id: string) {
  return { id, runId: 'source', title: `Report ${id}`, name: `${id}.html`, taskTitle: 'Source', createdAt: '2026-11-01T12:00:00Z' }
}
function Reader() {
  const navigate = useNavigate()
  return <button onClick={() => navigate(-1)}>Reader Back</button>
}
const list = () => document.querySelector<HTMLDivElement>('[data-slot="reports-list"]')!
const loadMore = () => screen.getByRole('button', { name: 'Load more reports' })
beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-11-01T12:05:00Z'), toFake: ['Date'] })
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

it.each(['row', 'preview', 'removed', 'failed'])('restores a page-two selection after cache removal: %s', async mode => {
  const state = { projectId: 'shop', capabilities: { reports: true } }
  const cursors: (string | null)[] = []
  let returning = false
  const { queryClient } = renderWithCockpitKit(<ReportsScreen />, {
    ...state, initialEntries: [`/p/shop/reports?q=${mode}`],
    routes: ui => <Routes>
      <Route path="/p/:projectId/reports" element={ui} />
      <Route path="/p/:projectId/tasks/:id/report/:reportId" element={<Reader />} />
    </Routes>,
    onPluginApi: ({ url }) => {
      const before = new URL(url, location.origin).searchParams.get('before')
      cursors.push(before)
      if (!before) return { reports: [entry('0')], nextCursor: 'next' }
      if (returning && mode === 'failed') throw new Error('Next page unavailable')
      return { reports: returning && mode === 'removed' ? [] : [entry('deep')], nextCursor: null }
    },
  })
  await screen.findByRole('link', { name: 'Report 0' })
  fireEvent.click(loadMore())
  const row = await screen.findByRole('link', { name: 'Report deep' })
  list().scrollTop = 1700
  if (mode === 'preview') {
    fireEvent.click(screen.getByRole('button', { name: 'Preview Report deep' }))
    fireEvent.click(screen.getByRole('link', { name: 'Open reader' }))
  } else fireEvent.click(row)
  const back = await screen.findByText('Reader Back')
  queryClient.clear()
  seedCockpitTestState(queryClient, state)
  returning = true
  cursors.length = 0
  fireEvent.click(back)
  await waitFor(() => expect(cursors).toEqual([null, 'next']))
  if (mode === 'failed' || mode === 'removed') {
    if (mode === 'failed') await waitFor(() => expect(loadMore().hasAttribute('disabled')).toBe(false))
    else await waitFor(() => expect(screen.queryByText('Load more reports')).toBeNull())
    expect(list().scrollTop).toBe(0)
    expect(screen.queryByRole('link', { name: 'Report deep' })).toBeNull()
    if (mode === 'failed') {
      // A manual retry must not jump to the old selection.
      list().scrollTop = 200
      returning = false
      fireEvent.click(loadMore())
      expect(await screen.findByRole('link', { name: 'Report deep' })).not.toBe(document.activeElement)
      expect(list().scrollTop).toBe(200)
      expect(cursors).toEqual([null, 'next', 'next'])
    }
  } else {
    await waitFor(() => expect(list().scrollTop).toBe(1700))
    expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Report deep' }))
  }
})

it('waits for placeholder rows to settle before restoring scroll and focus on Back', async () => {
  function OtherSearch() {
    const navigate = useNavigate()
    return <button onClick={() => navigate('/p/shop/reports?q=other', { replace: true })}>Other search</button>
  }
  const state = { projectId: 'shop', capabilities: { reports: true } }
  let finish!: (value: unknown) => void
  const pending = new Promise(resolve => { finish = resolve })
  let returning = false
  function Back() {
    const navigate = useNavigate()
    return <button onClick={() => navigate(-1)}>Back</button>
  }
  const { queryClient } = renderWithCockpitKit(<ReportsScreen />, {
    ...state, initialEntries: ['/p/shop/reports'],
    routes: ui => <Routes>
      <Route path="/p/:projectId/reports" element={<><Back />{ui}</>} />
      <Route path="/p/:projectId/tasks/:id/report/:reportId" element={<OtherSearch />} />
    </Routes>,
    onPluginApi: ({ url }) => {
      if (url.endsWith('q=other')) return { reports: [entry('other')] }
      return returning ? pending : { reports: [entry('first')] }
    },
  })
  const row = await screen.findByRole('link', { name: 'Report first' })
  list().scrollTop = 320
  fireEvent.click(row)
  const other = await screen.findByText('Other search')
  queryClient.clear()
  seedCockpitTestState(queryClient, state)
  returning = true
  fireEvent.click(other)
  await screen.findByRole('link', { name: 'Report other' })
  fireEvent.click(screen.getByText('Back'))
  await waitFor(() => expect((screen.getByRole('textbox') as HTMLInputElement).value).toBe(''))
  expect(screen.getByRole('link', { name: 'Report other' })).toBeTruthy()
  expect(list().scrollTop).toBe(0)
  finish({ reports: [entry('first')] })
  await waitFor(() => expect(list().scrollTop).toBe(320))
  expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Report first' }))
})
