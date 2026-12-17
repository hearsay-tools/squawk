import { renderWithCockpitKit, type CockpitTestOptions } from '@hearsay-tools/squawk/cockpit-kit/test'
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { Route, Routes } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import AutomationsScreen from './index'

beforeEach(() => { vi.useFakeTimers({ now: new Date('2026-07-15T10:00:00Z'), toFake: ['Date'] }) })
afterEach(() => { vi.useRealTimers() })

// The workspace event bus keeps its listener set private; capture it so a test can fire the SSE
// `automation-change` news the server emits after every edit.
const bus = vi.hoisted(() => ({ listeners: new Set<(name: string, payload: unknown) => void>() }))
vi.mock('@hearsay-tools/squawk/cockpit-kit', async (original) => ({
  ...(await original<typeof import('@hearsay-tools/squawk/cockpit-kit')>()),
  onWorkspaceEvent: (listener: (name: string, payload: unknown) => void) => { bus.listeners.add(listener); return () => bus.listeners.delete(listener) },
}))

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

type Handler = NonNullable<CockpitTestOptions['onPluginApi']>
const paths = ['/automations', '/automations/new', '/automations/a1', '/automations/a1/log']
function mountAt(path: string, onPluginApi: Handler, capabilities: Record<string, boolean> | null = { automations: true }) {
  return renderWithCockpitKit(<AutomationsScreen />, {
    initialEntries: [path], onPluginApi,
    ...(capabilities ? { capabilities } : {}),
    routes: ui => <Routes><Route path="/automations/*" element={ui} /></Routes>,
  })
}

it.each(paths)('keeps %s gated, and says how to turn automations on, when they are off', (path) => {
  const request = vi.fn()
  mountAt(path, request, { automations: false })
  expect(screen.getByText('Automations are off')).not.toBeNull()
  expect(screen.getByText(/Unset HSQ_AUTOMATIONS/)).not.toBeNull()
  expect(screen.queryByRole('button', { name: /^Save/ })).toBeNull()
  expect(request).not.toHaveBeenCalled()
})

it.each(paths)('renders cockpit Not Found for %s when the automations feature is absent', (path) => {
  const request = vi.fn()
  mountAt(path, request, {})
  expect(screen.getByText('Page not found')).not.toBeNull()
  expect(screen.getByRole('link', { name: 'Back to tasks' })).not.toBeNull()
  expect(screen.queryByText('Automations are off')).toBeNull()
  expect(request).not.toHaveBeenCalled()
})

it('waits for health before it renders anything or fetches', () => {
  // Health never answers: a pending query, no cached payload.
  vi.stubGlobal('fetch', vi.fn(() => new Promise(() => undefined)))
  const request = vi.fn()
  mountAt('/automations/new', request, null)
  expect(request).not.toHaveBeenCalled()
  expect(screen.getByText('Loading automations…')).not.toBeNull()
  expect(screen.queryByText('Automations are off')).toBeNull()
  expect(document.querySelector('#automation-name')).toBeNull()
})

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const stored = { id: 'a1', name: 'Saved trigger', description: '', kind: 'schedule', schedule: { type: 'daily' }, task: { prompt: 'Go', workflow: 'quick-task' }, enabled: false, revision: 2, createdAt: '', updatedAt: '', counts: { matches: 0, launched: 0, duplicates: 0, errors: 0 } }
const listBody = { automations: [stored], available: true, timeZone: 'Europe/Warsaw', scheduler: { state: 'idle' } }

it('shows an editor load error and retries the same automation', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  let failed = true
  mountAt('/automations/a1', ({ url }) => /\/automations(\?archived=include)?$/.test(url) ? (failed ? json({ error: 'Unavailable' }, 503) : json(listBody)) : json({ error: 'not found' }, 404))
  const retry = await screen.findByRole('button', { name: 'Retry' })
  failed = false
  fireEvent.click(retry)
  await screen.findByDisplayValue('Saved trigger')
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull())
})

it('says an unknown automation was not found, with a way back', async () => {
  mountAt('/automations/missing', () => json(listBody))
  expect(await screen.findByText('Automation not found')).not.toBeNull()
  expect(screen.getByRole('link', { name: 'Back to automations' })).not.toBeNull()
})

it('opens the execution log with the automation name and the zone from the list', async () => {
  mountAt('/automations/a1/log', ({ url }) => url.includes('/automation-log?')
    ? json({ records: [{ seq: 1, ts: '2026-07-15T02:00:00Z', automationId: 'a1', revision: 1, result: 'manual', runId: 'run-42' }] })
    : json(listBody))
  expect(await screen.findByText('Saved trigger')).not.toBeNull()
  expect((await screen.findByRole('link', { name: 'Open task' })).getAttribute('href')).toBe('/tasks/run-42')
})

it('keeps the typed name when another cockpit bumps the revision, and drops it only on an explicit Reload', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  let body = listBody
  const reads = vi.fn()
  mountAt('/automations/a1', ({ url: path, method }) => {
    if (method === 'GET' && path.includes('/automations?')) reads()
    if (method === 'PUT') return json({ error: 'automation revision conflict' }, 409)
    return /\/automations(\?archived=include)?$/.test(path) ? json(body) : json({ error: 'not found' }, 404)
  })
  const name = await screen.findByDisplayValue('Saved trigger')
  fireEvent.change(name, { target: { value: 'Typed locally' } })
  // Someone else edits it: revision 3, a new name, and the SSE signal that follows.
  body = { ...listBody, automations: [{ ...stored, revision: 3, name: 'Edited elsewhere name' }] }
  bus.listeners.forEach((listener) => listener('automation-change', { project: 'p', automationId: 'a1', revision: 3 }))
  await waitFor(() => expect(reads).toHaveBeenCalledTimes(2))
  expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Typed locally')
  // Saving surfaces the conflict, and Reload is the one act that replaces the draft.
  fireEvent.click(screen.getByRole('button', { name: 'Save changes' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Reload' }))
  await waitFor(() => expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('Edited elsewhere name'))
})

it('renders the automations list at /automations', async () => {
  mountAt('/automations', () => json(listBody))
  expect(await screen.findByText('Saved trigger')).not.toBeNull()
  expect(screen.getByRole('link', { name: 'New automation' })).not.toBeNull()
  expect(screen.queryByText('Automation not found.')).toBeNull()
})

// hearsay-tools/cezarion#1465: the list fetches active and archived entries once; the tabs split
// and count them, and the Archived filter switches the view without another request.
it('the Archived filter shows the archived entries from one include fetch, with both counts', async () => {
  const urls: string[] = []
  // The card shows the outcome, not the archive time, so the entry needs no calendar date.
  const archivedEntry = { ...stored, id: 'o9', name: 'Old rollout check', onceStatus: 'archived', archived: { at: stored.updatedAt, outcome: 'cancelled' } }
  mountAt('/automations', ({ url }) => { urls.push(url); return json({ ...listBody, automations: [...listBody.automations, archivedEntry] }) })
  expect(await screen.findByText('Saved trigger')).not.toBeNull()
  const lists = urls.filter((url) => /\/automations(\?|$)/.test(url))
  expect(lists.length).toBeGreaterThan(0)
  expect(lists.every((url) => url.endsWith('/automations?archived=include'))).toBe(true)
  expect(screen.queryByText('Old rollout check')).toBeNull()
  const archivedTab = screen.getByRole('button', { name: /^Archived/ })
  expect(archivedTab.textContent).toBe('Archived· 1')
  expect(screen.getByRole('button', { name: /^Current/ }).textContent).toBe('Current· 1')
  const count = lists.length
  fireEvent.click(archivedTab)
  expect(await screen.findByText('Old rollout check')).not.toBeNull()
  expect(screen.queryByText('Saved trigger')).toBeNull()
  expect(urls.filter((url) => /\/automations(\?|$)/.test(url)).length).toBe(count)
})

// Review of #1465: the link the CLI and the agent tools print for an archived one-time schedule
// opens a read-only record: what happened, the task, what it ran with, its log, and Delete.
it('an archived one-time schedule opens read-only with its task, inputs, log and Delete', async () => {
  const archived = {
    ...stored, id: 'o1', name: 'Check the rollout', schedule: { type: 'once', at: '2030-01-15T09:00', timeZone: 'Europe/Warsaw' },
    task: { prompt: 'Check the rollout of the parser', workflow: 'quick-task', model: 'opus' }, onceStatus: 'archived',
    archived: { at: '2030-01-15T08:00:05Z', outcome: 'launched', runId: 'run-9', receiptId: 'r1' },
  }
  const calls: { url: string; method: string }[] = []
  mountAt('/automations/o1', ({ url, method }) => {
    calls.push({ url, method })
    if (url.includes('/automation-log?')) return json({ records: [{ seq: 1, ts: '2030-01-15T08:00:05Z', automationId: 'o1', revision: 2, result: 'launched', runId: 'run-9' }] })
    if (method === 'DELETE') return new Response(null, { status: 204 })
    return url.endsWith('/automations?archived=include') ? json({ ...listBody, automations: [archived] }) : json({ error: 'not found' }, 404)
  })
  expect(await screen.findByText('Started its task.')).not.toBeNull()
  expect(screen.getAllByRole('link', { name: 'Open task' })[0]!.getAttribute('href')).toBe('/tasks/run-9')
  expect(screen.getByText('Check the rollout of the parser')).not.toBeNull()
  expect(screen.getByText('opus')).not.toBeNull()
  expect(screen.queryByRole('button', { name: 'Save changes' })).toBeNull()
  expect(screen.queryByLabelText('Name')).toBeNull()
  await screen.findByRole('heading', { name: /Recent activity/ })
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }))
  fireEvent.click(screen.getByRole('button', { name: 'Delete schedule' }))
  await waitFor(() => expect(calls.some((call) => call.method === 'DELETE' && call.url.endsWith('/automations/o1'))).toBe(true))
})

it('the full log of an archived schedule offers no Retry task', async () => {
  const archived = {
    ...stored, id: 'o1', name: 'Check the rollout', schedule: { type: 'once', at: '2030-01-15T09:00', timeZone: 'Europe/Warsaw' },
    task: { prompt: 'Check it' }, onceStatus: 'archived',
    archived: { at: '2030-01-15T10:00:00Z', outcome: 'cancelled' },
  }
  mountAt('/automations/o1/log', ({ url }) => {
    if (url.includes('/automation-log?')) return json({ records: [{ seq: 1, ts: '2030-01-15T08:00:05Z', automationId: 'o1', revision: 2, result: 'failed', reason: 'model gone', receiptId: 'r1' }] })
    return url.endsWith('/automations?archived=include') ? json({ ...listBody, automations: [archived] }) : json({ error: 'not found' }, 404)
  })
  expect(await screen.findByText('model gone')).not.toBeNull()
  expect(screen.queryByRole('button', { name: 'Retry task' })).toBeNull()
})

// Review of #1469: a cancelled schedule can keep an earlier failed-launch row. The server refuses
// a retry of an archived schedule, so its read-only page offers none.
it('an archived schedule shows its failed-launch rows without Retry task', async () => {
  const archived = {
    ...stored, id: 'o1', name: 'Check the rollout', schedule: { type: 'once', at: '2030-01-15T09:00', timeZone: 'Europe/Warsaw' },
    task: { prompt: 'Check it' }, onceStatus: 'archived',
    archived: { at: '2030-01-15T10:00:00Z', outcome: 'cancelled' },
  }
  mountAt('/automations/o1', ({ url }) => {
    if (url.includes('/automation-log?')) return json({ records: [{ seq: 1, ts: '2030-01-15T08:00:05Z', automationId: 'o1', revision: 2, result: 'failed', reason: 'model gone', receiptId: 'r1' }] })
    return url.endsWith('/automations?archived=include') ? json({ ...listBody, automations: [archived] }) : json({ error: 'not found' }, 404)
  })
  expect(await screen.findByText('model gone')).not.toBeNull()
  expect(screen.queryByRole('button', { name: 'Retry task' })).toBeNull()
})
