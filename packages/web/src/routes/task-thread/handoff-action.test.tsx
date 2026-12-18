import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { queryKeys } from '@/api/query-keys'
import { createQueryClient } from '@/api/query-client'
import type { ApiRun, ProjectWebhook } from '@open-mercato/cezar-api-client'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { BUNDLED_FEATURE_CAPABILITIES } from '@/test/capabilities.testkit'
import { makeHealthResponse } from '@/test/multi-host.testkit'

import { handoffComponents, handoffItems, loadHandoff, stopPath, type HandoffState } from './handoff-actions.testkit'
import { RunHeader, type RunTab } from './run-header'

/** The thread header's "Hand off" (#589): offered only where the project has a webhook, sends
 *  the optional note to `POST /runs/:id/notify`. At a desktop width the run actions menu holds
 *  the hand-off items, and a mark after the status shows a run that notifies
 *  (hearsay-tools/squawk#4694). The phone header has its own tests in run-header-mobile.test.tsx. */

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

type Registry = { webhook?: { url: string; tokenSet: boolean }; webhooks?: ProjectWebhook[] }

function serve(
  state: HandoffState | (() => Promise<Response>),
  registry?: Registry,
  notifyAnswer: (body: unknown) => Response = (body) => json({ ...run(), notify: (body as { notify: boolean }).notify }),
  health: 'available' | 'absent' | 'unknown' = 'available',
) {
  loadHandoff.mockImplementation(() => vi.importActual<Record<string, unknown>>('../../../../cezar/src/features/webhooks/screen-src/components'))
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
        cockpitComponents: health === 'available' ? handoffComponents : [],
        capabilities: health === 'available' ? BUNDLED_FEATURE_CAPABILITIES : { reports: true },
      })
    }
    if (path.endsWith('/cockpit-items')) return typeof state === 'function' ? state() : json(handoffItems(state))
    if (path.endsWith(stopPath) && method === 'POST') return json({ ok: true })
    if (path === '/api/v1/projects') {
      return json({
        projects: [{ id: 'demo', name: 'demo', root: '/repo', addedAt: '', lastOpenedAt: '', source: 'local', status: 'ok', ...registry }],
        bootProject: 'demo',
        projectsDir: '~/cezar/projects',
      })
    }
    if (path === '/api/v1/run-summaries') return json([])
    if (path.endsWith('/notify') && method === 'POST') return notifyAnswer(body)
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

const hook = (id: string, name: string, url: string, extra: Partial<ProjectWebhook> = {}): ProjectWebhook => ({
  id, name, url, tokenSet: true, tasks: true, agent: false, ...extra,
})
const WEBHOOK: Registry = { webhooks: [hook('w1', 'Team bot', 'https://bot.example/hooks/cez?key=secret')] }
/** Two task webhooks and one that only takes agent reports (hearsay-tools/cezarion#1576). */
const SEVERAL: Registry = {
  webhooks: [
    hook('w1', 'Team bot', 'https://bot.example/hooks/cez?key=secret'),
    hook('w2', 'Reports', 'https://reports.example/in', { tasks: false, agent: true }),
    hook('w3', 'Ops pager', 'https://ops.example/page'),
  ],
}

const titleRow = () => document.querySelector<HTMLElement>('[data-slot="run-title-row"]')!
const mark = () => document.querySelector<HTMLElement>('[data-slot="notifying-status"]')
const openActions = async () => {
  fireEvent.pointerDown(await within(titleRow()).findByRole('button', { name: 'Run actions' }), { button: 0 })
  return within(await screen.findByRole('menu'))
}
// The first webhook row also carries the webhook names, so its accessible name starts with the label.
const handOffItem = (menu: ReturnType<typeof within>) => menu.queryByRole('menuitem', { name: /^Hand off to webhook…/ })
const noteItem = (menu: ReturnType<typeof within>) => menu.queryByRole('menuitem', { name: /^Send a note…/ })
const webhookRows = () => [...document.querySelectorAll<HTMLElement>('[data-slot="run-actions-menu"] [data-action^="handoff"]')]
/** The webhook names at the end of a webhook row; their tooltip holds the destinations. */
const webhookMeta = (item: HTMLElement | null) => item?.querySelector<HTMLElement>('[data-slot="task-menu-meta"]') ?? null
const projectsRead = (sent: ReturnType<typeof serve>) => sent.some((r) => r.path === '/api/v1/projects')

describe('Hand off in the run actions menu', () => {
  it('is not offered when the project has no webhook', async () => {
    const sent = serve('none')
    renderHeader(run())
    await waitFor(() => expect(projectsRead(sent)).toBe(true))
    const menu = await openActions()
    expect(handOffItem(menu)).toBeNull()
    expect(webhookRows()).toEqual([])
  })

  it('leaves the title row with the title, the status and the menu: no Hand off button, no Notifying chip', async () => {
    serve('note', WEBHOOK)
    renderHeader(run({ notify: true }))
    await waitFor(() => expect(mark()).not.toBeNull())
    const row = titleRow()
    expect(row.querySelector('[data-action="handoff"], [data-slot="notifying-chip"]')).toBeNull()
    expect([...row.querySelectorAll('button')].map((button) => button.getAttribute('aria-label'))).toEqual(['Rename task', 'Run actions'])
  })

  it('opens the dialog, says where the note goes, and sends it with notify:true', async () => {
    const sent = serve('handoff', WEBHOOK)
    renderHeader(run())
    const menu = await openActions()
    expect(webhookRows().map((row) => row.dataset.action)).toEqual(['handoff'])
    const names = webhookMeta(handOffItem(menu))
    expect(names?.textContent).toBe('Team bot')
    expect(names?.getAttribute('title')).toBe('Team bot: bot.example/hooks/cez')
    fireEvent.click(handOffItem(menu)!)

    // The dialog renders beside the menu, so it stays open after the menu closes.
    const dialog = within(await screen.findByRole('dialog'))
    await dialog.findByLabelText('Note')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(dialog.getByText('Hand off to webhook')).toBeTruthy()
    // Primary copy stays short. Host and path are the description tooltip, never the query string (#614).
    const description = document.querySelector('[data-slot="dialog-description"]')
    expect(description?.textContent).not.toContain('bot.example')
    expect(description?.querySelector('[data-webhook-destination]')?.getAttribute('title')).toContain('bot.example/hooks/cez')
    expect(document.querySelector('[data-slot="handoff-dialog"]')?.textContent).not.toContain('secret')

    fireEvent.change(dialog.getByLabelText('Note'), { target: { value: '  Take over from here  ' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Hand off' }))

    await waitFor(() => {
      expect(sent.find((r) => r.method === 'POST' && r.path.endsWith('/runs/r1/notify'))?.body).toEqual({
        notify: true,
        message: 'Take over from here',
      })
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(await screen.findByText('Handed off to the webhook')).toBeTruthy()
  })

  it('hands off without a note', async () => {
    const sent = serve('handoff', WEBHOOK)
    renderHeader(run())
    fireEvent.click(handOffItem(await openActions())!)
    fireEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Hand off' }))
    await waitFor(() => {
      expect(sent.find((r) => r.method === 'POST' && r.path.endsWith('/notify'))?.body).toEqual({ notify: true })
    })
  })

  it('keeps the dialog open and toasts the refusal when the server says no', async () => {
    serve('handoff', WEBHOOK, () => json({ error: 'this project has no task webhook' }, 400))
    renderHeader(run())
    fireEvent.click(handOffItem(await openActions())!)
    fireEvent.click(await within(await screen.findByRole('dialog')).findByRole('button', { name: 'Hand off' }))
    expect(await screen.findByText(/Could not hand off/)).toBeTruthy()
    expect(screen.queryByRole('dialog')).not.toBeNull()
  })

  it('is not offered when every webhook is agent-only', async () => {
    const sent = serve('none', { webhooks: [hook('w2', 'Reports', 'https://reports.example/in', { tasks: false, agent: true })] })
    renderHeader(run())
    await waitFor(() => expect(projectsRead(sent)).toBe(true))
    expect(handOffItem(await openActions())).toBeNull()
  })

  it('keeps Hand off offered while health is still loading', async () => {
    serve('handoff', WEBHOOK, undefined, 'unknown')
    renderHeader(run())
    const menu = await openActions()
    await waitFor(() => expect(handOffItem(menu)).not.toBeNull())
  })
})

describe('A run that notifies', () => {
  it('shows the mark after the status, named by the webhooks', async () => {
    serve('note', WEBHOOK)
    renderHeader(run({ notify: true }))
    const notifying = await screen.findByRole('img', { name: 'Notifying Team bot' })
    expect(notifying.getAttribute('title')).toBe('Team bot: bot.example/hooks/cez')
    const status = titleRow().querySelector('[data-slot="run-status-slot"]')!
    expect(notifying.closest('[data-slot="run-title-row"]')).toBe(titleRow())
    expect(status.compareDocumentPosition(notifying) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('offers "Send a note…" and "Stop notifying" in the menu instead of Hand off', async () => {
    serve('note', WEBHOOK)
    renderHeader(run({ notify: true }))
    await waitFor(() => expect(mark()).not.toBeNull())
    const menu = await openActions()
    expect(handOffItem(menu)).toBeNull()
    expect(noteItem(menu)).not.toBeNull()
    const stop = menu.getByRole('menuitem', { name: 'Stop notifying' })
    expect(webhookRows().map((row) => row.dataset.action)).toEqual(['handoff-note', 'handoff-stop'])
    // Stopping deletes nothing, so only "Delete task…" is red.
    expect(stop.getAttribute('data-variant')).toBe('default')
    // The names sit on the first webhook row only.
    const names = webhookMeta(noteItem(menu))
    expect(names?.textContent).toBe('Team bot')
    expect(names?.getAttribute('title')).toContain('bot.example/hooks/cez')
    expect(webhookMeta(stop)).toBeNull()
  })

  it.each(['session', 'changes', 'commits', 'files'] as const)('shows the mark and the menu items on the %s tab', async (tab) => {
    serve('note', WEBHOOK)
    renderHeader(run({ notify: true }), tab)
    expect(await screen.findByRole('img', { name: 'Notifying Team bot' })).toBeTruthy()
    expect((await openActions()).getByRole('menuitem', { name: 'Stop notifying' })).toBeTruthy()
  })

  it('sends another note from "Send a note…"', async () => {
    const sent = serve('note', WEBHOOK)
    renderHeader(run({ notify: true }))
    await waitFor(() => expect(mark()).not.toBeNull())
    fireEvent.click(noteItem(await openActions())!)
    const dialog = within(await screen.findByRole('dialog'))
    await dialog.findByLabelText('Note')
    const noteDescription = document.querySelector('[data-slot="dialog-description"]')
    expect(noteDescription?.textContent).not.toContain('bot.example')
    expect(noteDescription?.querySelector('[data-webhook-destination]')?.getAttribute('title')).toContain('bot.example/hooks/cez')
    const send = dialog.getByRole('button', { name: 'Send note' })
    // A note dialog with no note has nothing to send.
    expect(send.hasAttribute('disabled')).toBe(true)
    fireEvent.change(dialog.getByLabelText('Note'), { target: { value: 'PR is green' } })
    fireEvent.click(send)
    await waitFor(() => {
      expect(sent.find((r) => r.method === 'POST' && r.path.endsWith('/notify'))?.body).toEqual({ notify: true, message: 'PR is green' })
    })
  })

  it('opens "Send a note…" empty after a note was sent (#594 review)', async () => {
    serve('note', WEBHOOK)
    renderHeader(run({ notify: true }))
    await waitFor(() => expect(mark()).not.toBeNull())
    fireEvent.click(noteItem(await openActions())!)
    let dialog = within(await screen.findByRole('dialog'))
    await dialog.findByLabelText('Note')
    fireEvent.change(dialog.getByLabelText('Note'), { target: { value: 'PR is green' } })
    fireEvent.click(dialog.getByRole('button', { name: 'Send note' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(noteItem(await openActions())!)
    dialog = within(await screen.findByRole('dialog'))
    await dialog.findByLabelText('Note')
    expect((dialog.getByLabelText('Note') as HTMLTextAreaElement).value).toBe('')
  })

  it('stops notifying', async () => {
    const sent = serve('note', WEBHOOK)
    renderHeader(run({ notify: true }))
    await waitFor(() => expect(mark()).not.toBeNull())
    fireEvent.click((await openActions()).getByRole('menuitem', { name: 'Stop notifying' }))
    await waitFor(() => {
      expect(sent.find((r) => r.method === 'POST' && r.path.endsWith(stopPath))?.body).toEqual({ providerId: 'webhooks' })
    })
  })

  it('names every task webhook it reaches, and no agent-only one', async () => {
    serve('several', SEVERAL)
    renderHeader(run({ notify: true }))
    const notifying = await screen.findByRole('img', { name: 'Notifying Team bot and Ops pager' })
    expect(notifying.getAttribute('title')).toBe('Team bot: bot.example/hooks/cez\nOps pager: ops.example/page')
    const menu = await openActions()
    const names = webhookMeta(noteItem(menu))
    expect(names?.textContent).toBe('Team bot and Ops pager')
    expect(names?.getAttribute('title')).toBe('Team bot: bot.example/hooks/cez; Ops pager: ops.example/page')
    expect(menu.queryByText(/Reports/)).toBeNull()
    fireEvent.click(noteItem(menu)!)
    await screen.findByRole('dialog')
    await screen.findByLabelText('Note')
    expect(document.querySelector('[data-slot="dialog-description"]')?.textContent).toContain('Team bot and Ops pager get this note')
  })

  it('still reads a server that knows one webhook only', async () => {
    serve('none', { webhook: { url: 'https://bot.example/hooks/cez', tokenSet: true } })
    renderHeader(run({ notify: true }))
    expect(await screen.findByRole('img', { name: 'Notifying Task webhook' })).toBeTruthy()
  })

  it('still lets a run stop notifying after the project webhook was removed', async () => {
    const sent = serve('removed')
    renderHeader(run({ notify: true }))
    await waitFor(() => expect(projectsRead(sent)).toBe(true))
    expect(await screen.findByRole('img', { name: 'Notifying' })).toBeTruthy()
    const menu = await openActions()
    // A removed webhook leaves "Stop notifying" alone, with no webhook to name.
    expect(webhookRows().map((row) => row.dataset.action)).toEqual(['handoff-stop'])
    expect(noteItem(menu)).toBeNull()
    const stop = menu.getByRole('menuitem', { name: 'Stop notifying' })
    expect(webhookMeta(stop)).toBeNull()
    fireEvent.click(stop)
    await waitFor(() => expect(sent.find((r) => r.method === 'POST' && r.path.endsWith(stopPath))?.body).toEqual({ providerId: 'webhooks' }))
  })

  it('hides the menu group and the mark when capabilities.webhooks is absent', async () => {
    const sent = serve('none', WEBHOOK, undefined, 'absent')
    const view = renderHeader(run())
    await waitFor(() => expect(sent.some((r) => r.path === '/api/v1/health')).toBe(true))
    await waitFor(() => expect(projectsRead(sent)).toBe(true))
    const menu = await openActions()
    await waitFor(() => expect(handOffItem(menu)).toBeNull())
    expect(webhookRows()).toEqual([])
    view.unmount()

    renderHeader(run({ notify: true }))
    await waitFor(() => expect(sent.filter((r) => r.path === '/api/v1/health').length).toBeGreaterThanOrEqual(2))
    const notifyingMenu = await openActions()
    await waitFor(() => expect(notifyingMenu.queryByRole('menuitem', { name: 'Stop notifying' })).toBeNull())
    expect(webhookRows()).toEqual([])
    expect(mark()).toBeNull()
  })
})

it('blocks stale submissions on refresh, failure and provider replacement without handing over the draft', async () => {
  const client = createQueryClient()
  const refresh = () => client.invalidateQueries({ queryKey: queryKeys.runs.cockpitItems('r1') })
  let read = async () => json(handoffItems('note'))
  const sent = serve(() => read(), WEBHOOK)
  renderHeader(run({ notify: true }), 'session', client)
  fireEvent.click(noteItem(await openActions())!)
  const note = await screen.findByLabelText<HTMLTextAreaElement>('Note')
  note.focus()
  fireEvent.change(note, { target: { value: 'draft' } })
  const blocked = () => {
    expect(document.querySelector('[data-webhook-destination]')).toBeNull()
    expect(note.form?.querySelector('button[type="submit"]:disabled')).toBeTruthy()
    expect(fireEvent.submit(note.form!)).toBe(false)
    expect(sent.filter(request => request.method === 'POST')).toEqual([])
  }
  let finish!: (value: Response) => void
  const response = new Promise<Response>(resolve => { finish = resolve })
  read = () => response
  act(() => { void refresh() })
  await screen.findByText('Checking webhook destinations…')
  blocked()
  expect(document.activeElement).toBe(note)
  fireEvent.change(note, { target: { value: 'still typing' } })
  finish(json({ error: 'Unavailable' }, 500))
  const retry = await screen.findByRole('button', { name: 'Retry' })
  blocked()
  const replacement = handoffItems('note')
  replacement.actions[0]!.action.providerId = 'different'
  read = async () => json(replacement)
  fireEvent.click(retry)
  await waitFor(() => expect(client.getQueryData(queryKeys.runs.cockpitItems('r1'))).toEqual(replacement))
  blocked()
  expect(screen.queryByRole('textbox')).toBeNull()
  read = async () => json(handoffItems('several'))
  await act(refresh)
  expect(await screen.findByRole('textbox')).toBe(note)
  expect(note.value).toBe('still typing')
  expect(document.querySelector('[data-webhook-destination]')?.textContent).toContain('Ops pager')
})
