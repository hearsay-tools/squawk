import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { createQueryClient } from '@/api/query-client'
import { subscribeLive } from '@/api/live-coordinator'
import { PeekSession } from '@/components/peek-session'
import { PermissionDecisionRow } from './session'

vi.mock('@/api/live-coordinator', () => ({ onLiveReconcile: vi.fn(() => () => {}), invalidateLiveReads: vi.fn(), subscribeLive: vi.fn(() => () => {}) }))
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks() })

// real-clock: fixture timestamps do not affect these assertions.
const ts = '2026-12-01T10:00:00Z'
function mount(children: ReactNode, status = 200, multiple: boolean | (() => boolean) = false, answered = new Set<string>(), post?: Promise<void>) {
  const request = vi.fn(async (url: RequestInfo | URL, _init?: RequestInit) => {
    const path = String(url)
    const project = path.includes('/p/alpha/') ? 'alpha' : 'beta'
    const events = [{ seq: 1, ts, type: 'permission.requested', requestId: 'native', title: `Read ${project}?`,
      options: [{ id: 'allow', label: `Allow ${project}`, kind: 'allow_once' }] }]
    if (typeof multiple === 'function' ? multiple() : multiple) events.push({ ...events[0]!, seq: 2, requestId: 'other', title: 'Second request', options: [{ id: 'deny', label: 'Deny', kind: 'reject_once' }] })
    if (path.endsWith('/permissions')) {
      await post
      if (status === 200 || status === 409) answered.add(JSON.parse(String(_init?.body)).requestId)
      return Response.json(status === 200 ? { delivered: true } : { error: 'Expired' }, { status })
    }
    if (path.endsWith('/history-context')) return Response.json({ contextEvents: events.filter(event => !answered.has(event.requestId)), asOfSeq: events.length })
    if (path.endsWith('/history')) return Response.json({ events, asOfSeq: 1, itemCount: 1, liveCursor: 'cursor', hasOlder: false })
    if (path.endsWith('/runs/same')) return Response.json({ id: 'same', status: RUN_STATUS.waiting, hasPendingPermission: true,
      task: `Task in ${project}`, taskImages: ['/api/runs/same/images/foo.png'], runner: 'claude', steps: [], createdAt: ts })
    return Response.json([])
  })
  vi.stubGlobal('fetch', request)
  render(<QueryClientProvider client={createQueryClient()}><MemoryRouter>{children}</MemoryRouter></QueryClientProvider>)
  return request
}

it('separates identical run and request IDs and sends only the selected project’s decision', async () => {
  const onResolved = vi.fn()
  const onStale = vi.fn()
  const request = mount(<>
    <PermissionDecisionRow projectId="alpha" runId="same" onResolved={onResolved} onStale={onStale} />
    <PermissionDecisionRow projectId="beta" runId="same" onResolved={onResolved} onStale={onStale} />
  </>)
  await screen.findByRole('button', { name: 'Allow beta' })
  fireEvent.click(await screen.findByRole('button', { name: 'Allow alpha' }))
  await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
  expect(onStale).not.toHaveBeenCalled()
  const posts = request.mock.calls.filter(([url]) => String(url).endsWith('/permissions'))
  expect(posts).toHaveLength(1)
  expect(String(posts[0]?.[0])).toContain('/p/alpha/runs/same/permissions')
  expect(JSON.parse(String(posts[0]?.[1]?.body))).toEqual({ requestId: 'native', optionId: 'allow' })
})

it('keeps the row open until the last pending request is settled', async () => {
  const onResolved = vi.fn()
  mount(<PermissionDecisionRow projectId="alpha" runId="same" onResolved={onResolved} onStale={vi.fn()} />, 200, true)
  fireEvent.click(await screen.findByRole('button', { name: 'Allow alpha' }))
  await waitFor(() => expect(screen.queryByText('Read alpha?')).toBeNull())
  expect(onResolved).not.toHaveBeenCalled()
  fireEvent.click(await screen.findByRole('button', { name: 'Deny' }))
  await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
})

it('reports an expired decision without advancing', async () => {
  const onResolved = vi.fn()
  const onStale = vi.fn()
  mount(<PermissionDecisionRow projectId="alpha" runId="same" onResolved={onResolved} onStale={onStale} />, 409)
  fireEvent.click(await screen.findByRole('button', { name: 'Allow alpha' }))
  await waitFor(() => expect(onStale).toHaveBeenCalledTimes(1))
  expect(onResolved).not.toHaveBeenCalled()
})

it('loads only on Peek, scopes history and the live tail, and returns focus on close', async () => {
  const request = mount(<PeekSession projectId="alpha" runId="same" />)
  expect(request).not.toHaveBeenCalled()
  const trigger = screen.getByRole('button', { name: 'Peek at session' })
  fireEvent.click(trigger)
  const sheet = within(await screen.findByRole('dialog'))
  await sheet.findByText('Read alpha?')
  expect(sheet.getByAltText('attached').getAttribute('src')).toContain('/p/alpha/runs/same/images/foo.png')
  expect(sheet.getByText('Allow alpha')).toBeTruthy()
  expect(sheet.queryByRole('button', { name: 'Allow alpha' })).toBeNull()
  expect(sheet.getByRole('link', { name: 'Open task' }).getAttribute('href')).toBe('/p/alpha/tasks/same')
  const paths = request.mock.calls.map(([url]) => String(url))
  for (const suffix of ['runs/same', 'runs/same/history', 'runs/same/history-context', 'run-summaries']) {
    expect(paths.some(path => path.includes(`/p/alpha/${suffix}`))).toBe(true)
  }
  expect(vi.mocked(subscribeLive).mock.calls[0]?.[0]).toMatchObject({ projectId: 'alpha', runId: 'same' })
  fireEvent.click(sheet.getByRole('button', { name: 'Close' }))
  await waitFor(() => expect(document.activeElement).toBe(trigger))
})

it.each([200, 409])('keeps a permission that arrived after mount when the first POST returns %i', async status => {
  let arrived = false
  const settled = vi.fn()
  mount(<PermissionDecisionRow projectId="alpha" runId="same" onResolved={settled} onStale={settled} />, status, () => arrived)
  const first = await screen.findByRole('button', { name: 'Allow alpha' })
  arrived = true
  fireEvent.click(first)
  expect(await screen.findByRole('button', { name: 'Deny' })).toBeTruthy()
  expect(settled).not.toHaveBeenCalled()
})

it('replaces an externally answered request from the live permission stream', async () => {
  const answered = new Set<string>()
  const settled = vi.fn()
  mount(<PermissionDecisionRow projectId="alpha" runId="same" onResolved={settled} onStale={settled} />, 200, true, answered)
  await screen.findByRole('button', { name: 'Allow alpha' })
  answered.add('native')
  resolveLive()
  expect(await screen.findByRole('button', { name: 'Deny' })).toBeTruthy()
  expect(settled).not.toHaveBeenCalled()
})

function resolveLive() {
  vi.mocked(subscribeLive).mock.calls[0]![1].frame?.({
    type: 'event', projectId: 'alpha', runId: 'same', name: 'run-event',
    event: { type: 'permission.resolved', requestId: 'native', seq: 3, ts },
  })
}

it('expires the row when the last permission is answered elsewhere', async () => {
  const answered = new Set<string>()
  const onStale = vi.fn()
  const onResolved = vi.fn()
  mount(<PermissionDecisionRow projectId="alpha" runId="same" onResolved={onResolved} onStale={onStale} />, 200, false, answered)
  await screen.findByRole('button', { name: 'Allow alpha' })
  answered.add('native')
  resolveLive()
  await screen.findByText('No pending permission request.')
  expect(onStale).toHaveBeenCalledTimes(1)
  expect(onResolved).not.toHaveBeenCalled()
})

it('waits for the local decision when its live event arrives before the POST response', async () => {
  const answered = new Set<string>()
  const onStale = vi.fn()
  const onResolved = vi.fn()
  let release!: () => void
  const post = new Promise<void>(resolve => { release = resolve })
  mount(<PermissionDecisionRow projectId="alpha" runId="same" onResolved={onResolved} onStale={onStale} />, 200, false, answered, post)
  fireEvent.click(await screen.findByRole('button', { name: 'Allow alpha' }))
  answered.add('native')
  resolveLive()
  await screen.findByText('No pending permission request.')
  expect(onStale).not.toHaveBeenCalled()
  release()
  await waitFor(() => expect(onResolved).toHaveBeenCalledTimes(1))
  expect(onStale).not.toHaveBeenCalled()
})
