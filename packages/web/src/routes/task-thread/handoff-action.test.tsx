import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { queryKeys } from '@/api/query-keys'
import { createQueryClient } from '@/api/query-client'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { BUNDLED_FEATURE_CAPABILITIES } from '@/test/capabilities.testkit'
import { makeHealthResponse } from '@/test/multi-host.testkit'

import { approvePath, pluginComponents, pluginItems, type PluginPlaceState } from './handoff-actions.testkit'
import { RunHeader, type RunTab } from './run-header'

/** Desktop RunHeader places for plugin task actions and badges (ADR 0085): server-described
 *  actions render in the Run actions menu, dialog actions mount inside PluginTaskDialog, request
 *  actions POST to `/runs/:id/cockpit-actions/:actionId`, and badges render after the status. */

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
})

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  vi.unstubAllGlobals()
})

const run = (extra: Partial<ApiRun> = {}): ApiRun => ({
  id: 'r1',
  title: 'Fix flaky e2e shard',
  workflow: 'quick-task',
  task: 'Fix it',
  status: RUN_STATUS.running,
  createdAt: '2026-09-25T12:00:00.000Z',
  tokensUsed: 0,
  archived: false,
  steps: [],
  ...extra,
})

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function serve(
  state: PluginPlaceState | (() => Promise<Response>),
  submitAnswer: (body: unknown) => Response = (body) => json({ ok: true, received: body }),
  health: 'available' | 'absent' | 'unknown' = 'available',
) {
  const sent: Array<{ path: string; method: string; body: unknown }> = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = String(input).replace('?archived=recent', '')
    const method = init.method ?? 'GET'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined
    sent.push({ path, method, body })
    if (path === '/api/v1/health') {
      if (health === 'unknown') return new Promise<Response>(() => {})
      return json({
        ...makeHealthResponse('demo'),
        cockpitComponents: health === 'available' ? pluginComponents : [],
        capabilities: BUNDLED_FEATURE_CAPABILITIES,
      })
    }
    if (path.endsWith('/cockpit-items')) return typeof state === 'function' ? state() : json(pluginItems(state))
    if (path.endsWith(approvePath) && method === 'POST') return json({ ok: true })
    if (path === '/api/v1/projects') {
      return json({
        projects: [{ id: 'demo', name: 'demo', root: '/repo', addedAt: '', lastOpenedAt: '', source: 'local', status: 'ok' }],
        bootProject: 'demo',
        projectsDir: '~/cezar/projects',
      })
    }
    if (path === '/api/v1/run-summaries') return json([])
    if (path.endsWith('/review-submit') && method === 'POST') return submitAnswer(body)
    return json({})
  }))
  return sent
}

function renderHeader(record: ApiRun, tab: RunTab = 'session', client = createQueryClient()) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`/tasks/${record.id}`]}>
        <Routes>
          <Route path="/tasks/:id" element={<RunHeader run={record} tab={tab} />} />
        </Routes>
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const titleRow = () => document.querySelector<HTMLElement>('[data-slot="run-title-row"]')!
const badge = () => document.querySelector<HTMLElement>('[data-slot="review-status"]')
const openActions = async () => {
  fireEvent.pointerDown(await within(titleRow()).findByRole('button', { name: 'Run actions' }), { button: 0 })
  return within(await screen.findByRole('menu'))
}
const dialogItem = (menu: ReturnType<typeof within>) => menu.queryByRole('menuitem', { name: /^Request review…/ })
const noteItem = (menu: ReturnType<typeof within>) => menu.queryByRole('menuitem', { name: /^Add review note…/ })
const pluginRows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="run-actions-menu"] [data-action^="review-"]')]
const rowMeta = (item: HTMLElement | null) => item?.querySelector<HTMLElement>('[data-slot="task-menu-meta"]') ?? null
const itemsRead = (sent: ReturnType<typeof serve>) => sent.some((r) => r.path.endsWith('/cockpit-items'))

describe('Plugin task actions in the run actions menu', () => {
  it('offers no plugin rows or badge when cockpit-items returns none', async () => {
    const client = createQueryClient()
    let state: PluginPlaceState = 'active'
    serve(async () => json(pluginItems(state)))
    renderHeader(run(), 'session', client)
    expect(await screen.findByRole('img', { name: 'In review: Alice' })).toBeTruthy()
    const menu = await openActions()
    expect(noteItem(menu)).not.toBeNull()
    expect(menu.getByRole('menuitem', { name: 'Approve review' })).toBeTruthy()

    state = 'none'
    const queryKey = queryKeys.runs.cockpitItems('r1')
    await act(async () => { await client.refetchQueries({ queryKey }, { throwOnError: true }) })
    expect(client.getQueryState(queryKey)).toMatchObject({ status: 'success', data: { actions: [], badges: [] } })
    await waitFor(() => {
      const refreshed = within(screen.getByRole('menu'))
      expect(dialogItem(refreshed)).toBeNull()
      expect(noteItem(refreshed)).toBeNull()
      expect(refreshed.queryByRole('menuitem', { name: 'Approve review' })).toBeNull()
      expect(pluginRows()).toEqual([])
      expect(badge()).toBeNull()
    })
  })

  it('leaves the title row with the task list button, the title, the status, the badge and the menu buttons only', async () => {
    serve('active')
    renderHeader(run())
    await waitFor(() => expect(badge()).not.toBeNull())
    const row = titleRow()
    expect([...row.querySelectorAll('button')].map((button) => button.getAttribute('aria-label'))).toEqual(['Task list', 'Rename task', 'Run actions'])
  })

  it('opens the plugin dialog with payload, submits trimmed input, closes, and toasts', async () => {
    const sent = serve('dialog')
    renderHeader(run())
    const menu = await openActions()
    expect(pluginRows().map((row) => row.dataset.action)).toEqual(['review-request'])
    const names = rowMeta(dialogItem(menu))
    expect(names?.textContent).toBe('Alice')
    expect(names?.getAttribute('title')).toBe('Alice: review.example/a')
    fireEvent.click(dialogItem(menu)!)

    // The dialog renders beside the menu, so it stays open after the menu closes.
    const dialog = within(await screen.findByRole('dialog'))
    await dialog.findByLabelText('Note')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(dialog.getByText('Request review')).toBeTruthy()
    const description = document.querySelector('[data-slot="dialog-description"]')
    expect(description?.textContent).toContain('Alice receives this update.')
    expect(description?.querySelector('[data-plugin-destination]')?.getAttribute('title')).toBe('Alice: review.example/a')

    fireEvent.change(dialog.getByLabelText('Note'), { target: { value: '  Check error handling  ' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Submit review' }))

    await waitFor(() => {
      expect(sent.find((r) => r.method === 'POST' && r.path.endsWith('/runs/r1/review-submit'))?.body).toEqual({
        mode: 'review',
        message: 'Check error handling',
      })
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(await screen.findByText('Submitted for review')).toBeTruthy()
  })

  it('submits a dialog action without a note', async () => {
    const sent = serve('dialog')
    renderHeader(run())
    fireEvent.click(dialogItem(await openActions())!)
    fireEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Submit review' }))
    await waitFor(() => {
      expect(sent.find((r) => r.method === 'POST' && r.path.endsWith('/review-submit'))?.body).toEqual({ mode: 'review' })
    })
  })

  it('keeps the dialog open and toasts the refusal when the plugin endpoint fails', async () => {
    serve('dialog', () => json({ error: 'refused' }, 400))
    renderHeader(run())
    fireEvent.click(dialogItem(await openActions())!)
    fireEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Submit review' }))
    expect(await screen.findByText('Could not submit review')).toBeTruthy()
    expect(screen.queryByRole('dialog')).not.toBeNull()
  })

  it('keeps plugin actions offered while health is still loading', async () => {
    serve('dialog', undefined, 'unknown')
    renderHeader(run())
    const menu = await openActions()
    await waitFor(() => expect(dialogItem(menu)).not.toBeNull())
  })
})

describe('Plugin badges and request actions', () => {
  it('shows the badge after the status with label and tooltip', async () => {
    serve('active')
    renderHeader(run())
    const rendered = await screen.findByRole('img', { name: 'In review: Alice' })
    expect(rendered.getAttribute('title')).toBe('Alice: review.example/a')
    const status = titleRow().querySelector('[data-slot="run-status-slot"]')!
    expect(rendered.closest('[data-slot="run-title-row"]')).toBe(titleRow())
    expect(status.compareDocumentPosition(rendered) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders dialog and request rows with meta only on the row that sets it', async () => {
    serve('active')
    renderHeader(run())
    await waitFor(() => expect(badge()).not.toBeNull())
    const menu = await openActions()
    expect(dialogItem(menu)).toBeNull()
    expect(noteItem(menu)).not.toBeNull()
    const approve = menu.getByRole('menuitem', { name: 'Approve review' })
    expect(pluginRows().map((row) => row.dataset.action)).toEqual(['review-note', 'review-approve'])
    expect(approve.getAttribute('data-variant')).toBe('default')
    const names = rowMeta(noteItem(menu))
    expect(names?.textContent).toBe('Alice')
    expect(names?.getAttribute('title')).toBe('Alice: review.example/a')
    expect(rowMeta(approve)).toBeNull()
  })

  it.each(['session', 'changes', 'commits', 'files'] as const)('shows the badge and menu items on the %s tab', async (tab) => {
    serve('active')
    renderHeader(run(), tab)
    expect(await screen.findByRole('img', { name: 'In review: Alice' })).toBeTruthy()
    expect((await openActions()).getByRole('menuitem', { name: 'Approve review' })).toBeTruthy()
  })

  it('mounts a fresh dialog state each time a dialog action reopens', async () => {
    const sent = serve('active')
    renderHeader(run())
    await waitFor(() => expect(badge()).not.toBeNull())
    fireEvent.click(noteItem(await openActions())!)
    let dialog = within(await screen.findByRole('dialog'))
    await dialog.findByLabelText('Note')
    const send = dialog.getByRole('button', { name: 'Send note' })
    expect(send.hasAttribute('disabled')).toBe(true)
    fireEvent.change(dialog.getByLabelText('Note'), { target: { value: 'Looks good' } })
    fireEvent.click(send)
    await waitFor(() => {
      expect(sent.find((r) => r.method === 'POST' && r.path.endsWith('/review-submit'))?.body).toEqual({
        mode: 'note',
        message: 'Looks good',
      })
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(noteItem(await openActions())!)
    dialog = within(await screen.findByRole('dialog'))
    await dialog.findByLabelText('Note')
    expect((dialog.getByLabelText('Note') as HTMLTextAreaElement).value).toBe('')
  })

  it('dispatches a request action to cockpit-actions/:actionId with its providerId', async () => {
    const sent = serve('active')
    renderHeader(run())
    await waitFor(() => expect(badge()).not.toBeNull())
    fireEvent.click((await openActions()).getByRole('menuitem', { name: 'Approve review' }))
    await waitFor(() => {
      expect(sent.find((r) => r.method === 'POST' && r.path.endsWith(approvePath))?.body).toEqual({ providerId: 'reviews' })
    })
  })

  it('renders server-supplied multi-target meta, tooltip, badge, and dialog payload verbatim', async () => {
    serve('several')
    renderHeader(run())
    const rendered = await screen.findByRole('img', { name: 'In review: Alice and Bob' })
    expect(rendered.getAttribute('title')).toBe('Alice: review.example/a; Bob: review.example/b')
    const menu = await openActions()
    const names = rowMeta(noteItem(menu))
    expect(names?.textContent).toBe('Alice and Bob')
    expect(names?.getAttribute('title')).toBe('Alice: review.example/a; Bob: review.example/b')
    fireEvent.click(noteItem(menu)!)
    await screen.findByRole('dialog')
    await screen.findByLabelText('Note')
    expect(document.querySelector('[data-slot="dialog-description"]')?.textContent).toContain('Alice and Bob receive this update.')
  })

  it('renders request-only actions and fallback badge without meta', async () => {
    const sent = serve('request-only')
    renderHeader(run())
    await waitFor(() => expect(itemsRead(sent)).toBe(true))
    expect(await screen.findByRole('img', { name: 'In review' })).toBeTruthy()
    const menu = await openActions()
    expect(pluginRows().map((row) => row.dataset.action)).toEqual(['review-approve'])
    expect(noteItem(menu)).toBeNull()
    const approve = menu.getByRole('menuitem', { name: 'Approve review' })
    expect(rowMeta(approve)).toBeNull()
    fireEvent.click(approve)
    await waitFor(() => expect(sent.find((r) => r.method === 'POST' && r.path.endsWith(approvePath))?.body).toEqual({ providerId: 'reviews' }))
  })

  it('drops the plugin menu group and badge when cockpit-items clears or fails', async () => {
    const client = createQueryClient()
    let response: () => Promise<Response> = async () => json(pluginItems('active'))
    serve(() => response())
    renderHeader(run(), 'session', client)
    expect(await screen.findByRole('img', { name: 'In review: Alice' })).toBeTruthy()

    response = async () => json({ error: 'Unavailable' }, 500)
    await act(async () => { await client.invalidateQueries({ queryKey: queryKeys.runs.cockpitItems('r1') }) })
    await waitFor(() => expect(badge()).toBeNull())
    const menu = await openActions()
    expect(menu.queryByRole('menuitem', { name: 'Approve review' })).toBeNull()
    expect(pluginRows()).toEqual([])
  })
})

it('blocks stale submissions on refresh, failure and provider replacement without handing over the draft', async () => {
  const client = createQueryClient()
  const refresh = () => client.invalidateQueries({ queryKey: queryKeys.runs.cockpitItems('r1') })
  let read = async () => json(pluginItems('active'))
  const sent = serve(() => read())
  renderHeader(run(), 'session', client)
  fireEvent.click(noteItem(await openActions())!)
  const note = await screen.findByLabelText<HTMLTextAreaElement>('Note')
  note.focus()
  fireEvent.change(note, { target: { value: 'draft' } })
  const blocked = () => {
    expect(document.querySelector('[data-plugin-destination]')).toBeNull()
    expect(note.form?.querySelector('button[type="submit"]:disabled')).toBeTruthy()
    expect(fireEvent.submit(note.form!)).toBe(false)
    expect(sent.filter(request => request.method === 'POST')).toEqual([])
  }
  let finish!: (value: Response) => void
  const response = new Promise<Response>(resolve => { finish = resolve })
  read = () => response
  act(() => { void refresh() })
  await screen.findByText('Checking review targets…')
  blocked()
  expect(document.activeElement).toBe(note)
  fireEvent.change(note, { target: { value: 'still typing' } })
  finish(json({ error: 'Unavailable' }, 500))
  const retry = await screen.findByRole('button', { name: 'Retry' })
  blocked()
  const replacement = pluginItems('active')
  replacement.actions[0]!.action.providerId = 'different'
  read = async () => json(replacement)
  fireEvent.click(retry)
  await waitFor(() => expect(client.getQueryData(queryKeys.runs.cockpitItems('r1'))).toEqual(replacement))
  blocked()
  expect(screen.queryByRole('textbox')).toBeNull()
  read = async () => json(pluginItems('several'))
  await act(refresh)
  expect(await screen.findByRole('textbox')).toBe(note)
  expect(note.value).toBe('still typing')
  expect(document.querySelector('[data-plugin-destination]')?.textContent).toContain('Bob')
})
