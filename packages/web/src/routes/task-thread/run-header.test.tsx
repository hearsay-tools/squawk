import { githubItemSchema } from '@open-mercato/cezar-api-client/contract/github'
import {
  RUN_STATUS,
  STEP_KIND,
  STEP_STATUS,
} from '@open-mercato/cezar-api-client/contract/test-factories.testkit';
import {
  makeHumanWait,
  WAIT_KIND,
  WAIT_PHASE,
  WAIT_SOURCE,
  WAIT_VIA,
} from '@open-mercato/cezar-api-client/contract/wait-factories.testkit';
import { needsYouState } from './preview/needs-you'
import { QueryClientProvider } from '@tanstack/react-query'
import { chooseOption, optionValues } from '@/test/option-select.testkit'
import { openHumanWait, summaryOf } from '@/test/run-summary-fixture'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cssRules } from '@/test/css-rules'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import type { ApiRun, Capabilities, RunStatus, StepState } from '@open-mercato/cezar-api-client'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { THREAD_TASK_LIST_STORAGE_KEY } from '@/lib/thread-task-list'
import { MobileRunBarSlotContext } from '@/components/mobile-run-bar'

import type { CockpitTaskTabGroup } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { previewTabLabel, RunHeader, type RunTab } from './run-header'
import { TaskPreviewLayout } from './preview/task-preview-layout'
import { PreviewPaneContext, type PreviewPane } from './preview/preview-state'
import { BUNDLED_FEATURE_CAPABILITIES, seedHealthCapabilities } from '@/test/capabilities.testkit'
import { makeHealthResponse } from '@/test/multi-host.testkit'
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
})

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  vi.unstubAllGlobals()
})

const step = (extra: Partial<StepState> = {}): StepState => ({
  id: 'task',
  name: 'Do the task',
  kind: STEP_KIND.agent,
  status: STEP_STATUS.done,
  iterations: 1,
  tokensUsed: 0,
  ...extra,
})

const run = (status: RunStatus, extra: Partial<ApiRun> = {}): ApiRun => ({
  id: 'r1',
  title: 'do the thing plz',
  titleSummary: 'Do the thing',
  workflow: 'quick-task',
  task: 'Summarize what this project does.',
  status,
  createdAt: '2026-07-14T12:00:00.000Z',
  tokensUsed: 27_000,
  inputTokens: 24_600,
  outputTokens: 2_400,
  archived: false,
  steps: [step({ sessionId: 'sess-1' })],
  // The server's take-over command for that session, as a detail read sends it.
  cliResumeCommand: 'claude --resume sess-1',
  ...extra,
})

interface SentRequest {
  path: string
  method: string
  body: unknown
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Stubs fetch, records every request, and lets a test override specific paths. Defaults:
 *  the runs list is empty, every mutation succeeds with `{}`. */
function stubFetch(overrides: Record<string, () => Response> = {}): SentRequest[] {
  const sent: SentRequest[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input).replace('?archived=recent', '')
      const method = init.method ?? 'GET'
      sent.push({
        path,
        method,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      })
      const override = overrides[path]
      if (override) return override()
      if (method === 'GET' && path.endsWith('/run-summaries')) return jsonResponse([])
      if (method === 'GET' && path === RUNNERS_PATH) return jsonResponse(RUNNERS_RESPONSE)
      if (method === 'GET' && path === '/api/v1/providers/status') {
        return jsonResponse({
          providers: [
            { provider: 'claude', status: 'connected', enabled: true },
            { provider: 'codex', status: 'not-installed', enabled: true },
            { provider: 'opencode', status: 'not-installed', enabled: true },
          ],
        })
      }
      return jsonResponse({})
    }),
  )
  return sent
}

function renderHeader(
  record: ApiRun,
  onMarkedUnread?: () => void,
  tab: RunTab = 'session',
  projectId: string | null = null,
  mobileSlot: HTMLElement | null = null,
  capabilities: Partial<Capabilities> | 'unseeded' = BUNDLED_FEATURE_CAPABILITIES,
) {
  const prefix = projectId ? `/p/${projectId}` : ''
  const client = createQueryClient()
  if (capabilities !== 'unseeded') seedHealthCapabilities(client, capabilities)
  return render(
    <QueryClientProvider client={client}>
      <ProjectScopeProvider projectId={projectId}>
      <MemoryRouter initialEntries={[`${prefix}/tasks/${record.id}`]}>
        <Routes>
          <Route
            path={`${prefix}/tasks/:id`}
            element={<MobileRunBarSlotContext.Provider value={mobileSlot}><RunHeader run={record} tab={tab} onMarkedUnread={onMarkedUnread} /></MobileRunBarSlotContext.Provider>}
          />
          <Route path="/" element={<div data-slot="home-probe" />} />
        </Routes>
        <Toaster />
      </MemoryRouter>
      </ProjectScopeProvider>
    </QueryClientProvider>,
  )
}

const parentId = '10000000-0000-4000-8000-000000000001'
const workerRun = () => run('done', {
  delegation: {
    role: 'worker', permissions: [], parentRunId: parentId,
    workspace: { ownerRunId: 'r1', resourceId: 'r1', kind: 'owned-isolated', path: '/worker', branch: 'cez/worker', baselineSha: 'a'.repeat(40) },
  },
})

it.each(['session', 'changes', 'commits', 'files'] as const)('keeps parent navigation above the worker title on %s without opening activity', async tab => {
  const sent = stubFetch({ [`/api/v1/p/sample/runs/${parentId}`]: () => jsonResponse(run('running', { id: parentId, title: 'Parent task title', titleSummary: 'Parent task title' })) })
  renderHeader(workerRun(), undefined, tab, 'sample')
  const link = screen.getByRole('link', { name: `Parent task ${parentId}` })
  expect(link.getAttribute('href')).toBe(`/p/sample/tasks/${parentId}/overview`)
  expect(link.textContent).toContain(parentId) // usable before the parent lookup completes
  expect(link.closest('[data-slot="run-header"]')).toBeTruthy()
  expect(link.compareDocumentPosition(screen.getByRole('heading', { level: 1 })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  await waitFor(() => expect(link.textContent).toContain('Parent task title'))
  expect(sent.some(request => request.path.endsWith('/relationships'))).toBe(false)
})

it('retains the parent link after lookup failure and retries the parent record', async () => {
  let attempts = 0
  stubFetch({ [`/api/v1/runs/${parentId}`]: () => ++attempts === 1
    ? jsonResponse({ error: 'not found' }, 404)
    : jsonResponse(run('done', { id: parentId, titleSummary: 'Recovered parent' })) })
  renderHeader(workerRun())
  expect(await screen.findByText('Parent record unavailable or deleted')).toBeTruthy()
  const link = screen.getByRole('link', { name: `Parent task ${parentId}` })
  expect(link.getAttribute('href')).toBe(`/tasks/${parentId}/overview`)
  fireEvent.click(screen.getByRole('button', { name: 'Retry parent task' }))
  await waitFor(() => expect(link.textContent).toContain('Recovered parent'))
  expect(screen.queryByText('Parent record unavailable or deleted')).toBeNull()
})

function phoneSlot() {
  vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
  const slot = document.createElement('div')
  document.body.append(slot)
  onTestFinished(() => slot.remove())
  return slot
}

function openPhoneActions(record: ApiRun) {
  stubFetch()
  const slot = phoneSlot()
  renderHeader(record, undefined, 'session', null, slot)
  fireEvent.click(within(slot).getByRole('button', { name: 'Run actions' }))
  const sheet = screen.getByRole('dialog', { name: 'Task' })
  return within(within(sheet).getByRole('menu', { name: 'Task actions' }))
}

describe('fixed mobile parent navigation', () => {
  it.each<RunTab>(['session', 'changes', 'commits', 'files', { kind: 'issue', number: 751 }, { kind: githubItemSchema.shape.kind.enum.pr, number: 752 }])('portals a compact scoped parent link on %j before lookup and after failure', async tab => {
    stubFetch({ [`/api/v1/p/sample/runs/${parentId}`]: () => jsonResponse({ error: 'not found' }, 404) })
    const slot = phoneSlot()
    renderHeader(workerRun(), undefined, tab, 'sample', slot)
    const bar = within(slot)
    const link = bar.getByRole('link', { name: `Parent task ${parentId}` })
    expect(link.getAttribute('href')).toBe(`/p/sample/tasks/${parentId}/overview`)
    expect(link.closest('[data-slot="run-header"]')).toBeNull()
    expect(bar.getByRole('heading', { level: 1 })).toBeTruthy()
    // Rename lives in the run actions menu on a phone (hearsay-tools/squawk#4581).
    expect(bar.queryByRole('button', { name: 'Rename task' })).toBeNull()
    expect(bar.getByRole('button', { name: 'Run actions' })).toBeTruthy()
    expect(await screen.findByText('Parent record unavailable or deleted')).toBeTruthy()
    expect(bar.getByRole('link', { name: `Parent task ${parentId}` })).toBe(link)
  })

  it.each([undefined, { role: 'root', permissions: [], receipts: [] }] satisfies ApiRun['delegation'][])('omits the mobile parent link for nonworkers: %j', delegation => {
    stubFetch()
    const slot = phoneSlot()
    renderHeader(run('done', { delegation }), undefined, 'session', null, slot)
    expect(within(slot).queryByRole('link', { name: /Parent task/ })).toBeNull()
    expect(within(slot).getByRole('heading', { level: 1 })).toBeTruthy()
  })

  it('keeps the desktop breadcrumb without publishing a mobile action', () => {
    stubFetch()
    const slot = document.createElement('div')
    renderHeader(workerRun(), undefined, 'session', null, slot)
    expect(slot.childElementCount).toBe(0)
    expect(screen.getByRole('link', { name: `Parent task ${parentId}` }).closest('[data-slot="run-header"]')).toBeTruthy()
  })
})

const actionBar = () => {
  if (!document.querySelector('[data-slot="run-actions-menu"]')) {
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Run actions' }))
  }
  return within(document.querySelector('[data-slot="run-actions-menu"]') as HTMLElement)
}
/** The menu's rows by visible text, in order. */
const menuRows = () => [...document.querySelectorAll('[data-slot="run-actions-menu"] [role^="menuitem"]')].map(el => el.textContent?.trim())
/** The menu's `data-action` keys, one list per group. */
const menuGroups = () => [...document.querySelectorAll('[data-slot="run-actions-menu"] [role="group"]')]
  .map(group => [...group.querySelectorAll('[role^="menuitem"]')].map(el => el.getAttribute('data-action')))
/** The task's settings sit behind the menu's "Task settings…" row, in a dialog (hearsay-tools/squawk#4962). */
const openSettings = async () => {
  fireEvent.click(actionBar().getByRole('menuitem', { name: /^Task settings…/ }))
  const dialog = await screen.findByRole('dialog')
  expect(dialog.getAttribute('data-slot')).toBe('task-settings-dialog')
  return within(dialog.querySelector('[data-slot="task-settings"]') as HTMLElement)
}

it.each([true, false])('shows the automatic reason only for its matching archive event: %s', automatic => {
  stubFetch()
  const receiptAt = '2026-01-02T00:00:00.000Z'
  renderHeader(run('done', {
    archived: true,
    archivedAt: automatic ? receiptAt : '2026-01-03T00:00:00.000Z',
    autoArchive: { reason: 'pull-requests-merged', archivedAt: receiptAt, fingerprint: 'a'.repeat(64), pullRequests: [{ owner: 'o', repo: 'r', number: 42, mergedAt: receiptAt }] },
  }))
  expect(document.querySelector('[data-slot="auto-archive-reason"]') !== null).toBe(automatic)
})

describe('simplified header (hearsay-tools/cezarion#1333)', () => {
  type TimerEntry = Extract<NonNullable<ApiRun['waits']>[number], { kind: 'timer' }>
  const timer: TimerEntry = {
    id: '00000000-0000-4000-8000-000000000005', kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
    turnId: 'turn-1', seconds: 300, registeredAt: '2026-09-22T12:00:00.000Z',
    deadline: '2026-09-22T12:05:00.000Z', phase: WAIT_PHASE.open,
  }

  it('keeps one status pill with the next check on desktop', () => {
    stubFetch()
    renderHeader(run('waiting', { waits: [timer] }))
    const pill = document.querySelector('[data-slot="run-header"] [data-slot="pill"]') as HTMLElement
    expect(pill.textContent).toMatch(/^Monitoring · Next check /)
  })

  it('has the task list button before the title on desktop, and says if the list is open', () => {
    stubFetch()
    const previous = localStorage.getItem(THREAD_TASK_LIST_STORAGE_KEY)
    onTestFinished(() => {
      if (previous === null) localStorage.removeItem(THREAD_TASK_LIST_STORAGE_KEY)
      else localStorage.setItem(THREAD_TASK_LIST_STORAGE_KEY, previous)
    })
    localStorage.setItem(THREAD_TASK_LIST_STORAGE_KEY, 'closed')
    renderHeader(run('done'))
    const toggle = screen.getByRole('button', { name: 'Task list' })
    expect(toggle.compareDocumentPosition(screen.getByRole('heading', { level: 1 })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    fireEvent.click(toggle)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
  })

  it('names the branch of the task, and nothing for a task without one', () => {
    stubFetch()
    const { unmount } = renderHeader(run('done', { branch: 'feat/a-long-branch-name' }))
    expect(screen.getByRole('img', { name: 'Branch feat/a-long-branch-name' }).textContent).toBe('feat/a-long-branch-name')
    unmount()
    renderHeader(run('done'))
    expect(document.querySelector('[data-slot="run-branch"]')).toBeNull()
  })

  it('shows the whole branch name on keyboard focus, for a line that cuts it', async () => {
    stubFetch()
    renderHeader(run('done', { branch: 'feat/a-long-branch-name' }))
    const branch = screen.getByRole('img', { name: 'Branch feat/a-long-branch-name' })
    expect(branch.tabIndex).toBe(0)
    act(() => branch.focus())
    expect((await screen.findByRole('tooltip')).textContent).toBe('feat/a-long-branch-name')
  })

  it('counts changed files on the Changes tab at every width', () => {
    stubFetch()
    renderHeader(run('done', { diffStat: { adds: 3, dels: 1, files: 4 } }))
    const changes = within(document.querySelector('[data-slot="run-tabs"]') as HTMLElement).getByRole('link', { name: /Changes/ })
    expect(changes.querySelector('[data-slot="tab-count"]')?.textContent).toBe('4')
  })
})

describe('Activity on non-Session tabs', () => {
  function renderTab(path: string, mobileSlot: HTMLElement | null = null) {
    const record = run('running', {
      delegation: { role: 'root', permissions: [], receipts: [] },
      currentStepId: 'task',
      steps: [step({ status: STEP_STATUS.running })],
    })
    stubFetch({
      '/api/v1/runs/r1': () => jsonResponse(record),
      '/api/v1/runs/r1/history': () => jsonResponse({ events: [], itemCount: 0, liveCursor: 'live-0', asOfSeq: 0, hasOlder: false }),
      '/api/v1/runs/r1/history-context': () => jsonResponse({ contextEvents: [], asOfSeq: 0 }),
      '/api/v1/runs/r1/relationships': () => jsonResponse({ workers: [] }),
      '/api/v1/runs/r1/cockpit-items': () => jsonResponse({ actions: [], badges: [], lines: [], tabGroups: [] }),
    })
    const client = createQueryClient()
    seedHealthCapabilities(client, BUNDLED_FEATURE_CAPABILITIES)
    render(
      <QueryClientProvider client={client}>
        <MobileRunBarSlotContext.Provider value={mobileSlot}>
          <MemoryRouter initialEntries={[`/tasks/r1/${path}`]}>
            <Routes><Route path="/tasks/:id/*" element={<TaskPreviewLayout />} /></Routes>
          </MemoryRouter>
        </MobileRunBarSlotContext.Provider>
      </QueryClientProvider>,
    )
  }

  it.each(['changes', 'commits', 'files', 'issue/751', 'pr/752'])('opens Workflow and Workers from Activity on %s', async path => {
    renderTab(path)
    const trigger = await screen.findByRole('button', { name: /^Session activity: Running/ })
    expect(screen.queryByRole('group', { name: 'Task relationships' })).toBeNull()
    expect(screen.queryByRole('button', { name: /^Workflow/ })).toBeNull()
    fireEvent.click(trigger)
    const panel = within(await screen.findByRole('dialog'))
    expect(panel.getByRole('button', { name: /^Workflow/ }).textContent).toContain('Do the task')
    expect(panel.getByRole('button', { name: /^Workers/ }).getAttribute('aria-expanded')).toBe('true')
    const relationships = panel.getByRole('group', { name: 'Task relationships' })
    expect(await within(relationships).findByText('No workers')).toBeTruthy()
  })

  it('opens Activity from the phone bar on Changes', async () => {
    const slot = phoneSlot()
    renderTab('changes', slot)
    fireEvent.click(await within(slot).findByRole('button', { name: /^Session activity: Running/ }))
    expect(within(await screen.findByRole('dialog')).getByRole('button', { name: /^Workflow/ })).toBeTruthy()
  })
})

describe('editable title (#389)', () => {
  it('pencil flips the h1 into an input; Enter PATCHes the trimmed title exactly once', async () => {
    const sent = stubFetch()
    renderHeader(run('waiting'))

    fireEvent.click(screen.getByRole('button', { name: 'Rename task' }))
    const input = screen.getByLabelText('Task title') as HTMLInputElement
    expect(input.value).toBe('Do the thing') // seeded with the displayed title, not the raw one

    fireEvent.change(input, { target: { value: '  New name  ' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    // Enter is typically followed by the blur of the unmounting input — one PATCH, not two.
    fireEvent.blur(input)

    await waitFor(() => {
      expect(sent.filter((r) => r.method === 'PATCH')).toHaveLength(1)
    })
    expect(sent.find((r) => r.method === 'PATCH')).toMatchObject({
      path: '/api/v1/runs/r1',
      body: { title: 'New name' },
    })
    // Back to the heading immediately — the edit UI does not wait for the server.
    expect(screen.getByRole('heading', { level: 1 })).not.toBeNull()
  })

  it('blur commits like Enter', async () => {
    const sent = stubFetch()
    renderHeader(run('done'))
    fireEvent.click(screen.getByRole('button', { name: 'Rename task' }))
    const input = screen.getByLabelText('Task title')
    fireEvent.change(input, { target: { value: 'Renamed on blur' } })
    fireEvent.blur(input)
    await waitFor(() => {
      expect(sent.find((r) => r.method === 'PATCH')?.body).toEqual({ title: 'Renamed on blur' })
    })
  })

  it('Escape abandons the draft — no PATCH, the old title stays', () => {
    const sent = stubFetch()
    renderHeader(run('waiting'))
    fireEvent.click(screen.getByRole('button', { name: 'Rename task' }))
    const input = screen.getByLabelText('Task title')
    fireEvent.change(input, { target: { value: 'Never sent' } })
    fireEvent.keyDown(input, { key: 'Escape' })

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Do the thing')
    expect(sent.some((r) => r.method === 'PATCH')).toBe(false)
  })

  it('an unchanged or emptied draft is not worth a request', () => {
    const sent = stubFetch()
    renderHeader(run('waiting'))
    for (const value of ['Do the thing', '   ']) {
      fireEvent.click(screen.getByRole('button', { name: 'Rename task' }))
      const input = screen.getByLabelText('Task title')
      fireEvent.change(input, { target: { value } })
      fireEvent.keyDown(input, { key: 'Enter' })
    }
    expect(sent.some((r) => r.method === 'PATCH')).toBe(false)
  })
})

describe('action bar visibility per status (the legacy rules, rendered)', () => {
  // Pin (#935) is in every row: unlike every other action here it asks nothing of the engine,
  // so it is offered whatever the run is doing — only archiving takes it away.
  // Finish belongs only to the composer; Archive stays outside this menu on every tab.
  const matrix: Array<{ status: RunStatus; visible: string[] }> = [
    { status: RUN_STATUS.queued, visible: ['Pin task'] },
    { status: RUN_STATUS.running, visible: ['Pin task'] },
    { status: RUN_STATUS.waiting, visible: ['Pin task'] },
    // Terminal folded into the Open in… menu — it shows whenever the session can be resumed.
    // That chooser holds the resume command, so the menu does not repeat it (hearsay-tools/squawk#4962).
    { status: RUN_STATUS.review, visible: ['Pin task', 'Open in…', 'Delete task…'] },
    { status: RUN_STATUS.done, visible: ['Pin task', 'Open in…', 'Delete task…'] },
    { status: RUN_STATUS.failed, visible: ['Pin task', 'Open in…', 'Delete task…'] },
    { status: RUN_STATUS.cancelled, visible: ['Pin task', 'Open in…', 'Delete task…'] },
  ]

  it.each(matrix)('$status → $visible', ({ status, visible }) => {
    stubFetch()
    renderHeader(run(status))
    actionBar()
    // The settings are one row, above the group that removes the task.
    const settings = ['Task settings…']
    const deleteIndex = visible.indexOf('Delete task…')
    expect(menuRows()).toEqual(deleteIndex < 0 ? [...visible, ...settings] : [...visible.slice(0, deleteIndex), ...settings, ...visible.slice(deleteIndex)])
  })

  it('holds actions only: plain rows in groups, no checkbox, heading or help text', () => {
    stubFetch()
    renderHeader(run('done'))
    actionBar()
    const menu = document.querySelector('[data-slot="run-actions-menu"]') as HTMLElement
    expect(menuGroups()).toEqual([['pin-run'], ['open-in'], ['task-settings'], ['delete-task']])
    expect(menu.querySelectorAll('[role="menuitemcheckbox"], [role="switch"], p, [data-slot="dropdown-menu-label"]')).toHaveLength(0)
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(3)
    // Every row leads with its icon; only the action that deletes is red.
    for (const row of menu.querySelectorAll('[role="menuitem"]')) expect(row.querySelector('svg')).not.toBeNull()
    expect([...menu.querySelectorAll('[data-variant="destructive"]')].map(el => el.getAttribute('data-action'))).toEqual(['delete-task'])
    expect(menu.textContent).not.toMatch(/Archive when Done|Auto-merge PR|Allow Squawk workers|Allow task messaging/)
  })

  it.each(matrix)('opens the phone action sheet for $status with Rename and the available task actions', ({ status, visible }) => {
    const menu = openPhoneActions(run(status))
    const rows = menu.getAllByRole('menuitem').map(row => row.textContent?.trim())
    const expected = visible.includes('Delete task…')
      ? ['Rename', 'Pin task', 'Open in…', 'Task settings', 'Archive task', 'Delete task…']
      : ['Rename', 'Pin task', 'Task settings']
    expect(rows).toEqual(expected)
  })
})

describe('Mark unread (#775)', () => {
  const FINISHED_AT = '2026-07-14T13:00:00.000Z'
  const SEEN_AT = '2026-07-14T13:05:00.000Z'
  /** A finished run that has already been read — the one state the action is offered in. */
  const readDone = (extra: Partial<ApiRun> = {}) =>
    run('done', { finishedAt: FINISHED_AT, seenAt: SEEN_AT, ...extra })

  it('offers the control for a read, finished run — after Pin, closing the first group', () => {
    stubFetch()
    renderHeader(readDone())
    actionBar()
    expect(menuRows()).toEqual(['Pin task', 'Mark unread', 'Open in…', 'Task settings…', 'Delete task…'])
    expect(menuGroups()[0]).toEqual(['pin-run', 'mark-unread'])
  })

  it.each([
    ['an already-unread run', run('done', { finishedAt: FINISHED_AT })],
    ['an archived run', readDone({ archived: true })],
    ['a cancelled run', run('cancelled', { finishedAt: FINISHED_AT, seenAt: SEEN_AT })],
    ['a still-running run', run('running', { seenAt: SEEN_AT })],
    ['a done run caught with no finishedAt', run('done', { seenAt: SEEN_AT })],
  ] as Array<[string, ApiRun]>)('hides the control for %s', (_name, record) => {
    stubFetch()
    renderHeader(record)
    expect(actionBar().queryByRole('menuitem', { name: 'Mark unread' })).toBeNull()
  })

  it('Mark unread → POST /unread, bodyless like its read twin', async () => {
    const sent = stubFetch()
    renderHeader(readDone())
    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Mark unread' }))
    await waitFor(() => {
      const request = sent.find((r) => r.path === '/api/v1/runs/r1/unread')
      expect(request?.method).toBe('POST')
      expect(request?.body).toBeUndefined()
    })
  })

  it('notifies the host BEFORE the request goes out, so the thread can suppress its auto-read', async () => {
    // Ordering is the whole contract: the optimistic cache write re-renders the open thread and
    // re-runs its auto-mark-read effect, which would re-stamp the receipt if it were not already
    // suppressed by the time that happens.
    const sent = stubFetch()
    const onMarkedUnread = vi.fn(() => {
      expect(sent.some((r) => r.path === '/api/v1/runs/r1/unread')).toBe(false)
    })
    renderHeader(readDone(), onMarkedUnread)
    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Mark unread' }))
    expect(onMarkedUnread).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(sent.some((r) => r.path === '/api/v1/runs/r1/unread')).toBe(true))
  })

  it('surfaces a server refusal as a danger toast and leaves the run read', async () => {
    // The mixed-version failure mode (#769): an older server has no such route. The guarded
    // rollback in `useMarkRunUnseen` means the cockpit says so rather than showing a marker
    // the server does not agree with.
    stubFetch({
      '/api/v1/runs/r1/unread': () => jsonResponse({ error: 'not found' }, 404),
    })
    renderHeader(readDone())
    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Mark unread' }))
    await waitFor(() => expect(screen.getByText('not found')).not.toBeNull())
  })

  it('offers Mark unread for a read, finished run in the phone action sheet', () => {
    const menu = openPhoneActions(readDone())
    expect(menu.getByRole('menuitem', { name: 'Mark unread' })).not.toBeNull()
  })
})

describe('actions hit their endpoints', () => {
  it('Archive → POST /archive with the flipped flag', async () => {
    const sent = stubFetch()
    renderHeader(run('done', { archived: true }), undefined, 'changes')
    fireEvent.click(document.querySelector('[data-slot="archive-action"]') as HTMLElement)
    await waitFor(() => {
      expect(sent.find((r) => r.path === '/api/v1/runs/r1/archive')?.body).toEqual({ archived: false })
    })
  })

  it('Pin → POST /pin with the flipped flag, and reads Unpin once pinned (#935)', async () => {
    const sent = stubFetch()
    renderHeader(run('done'))
    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Pin task' }))
    await waitFor(() => {
      expect(sent.find((r) => r.path === '/api/v1/runs/r1/pin')?.body).toEqual({ pinned: true })
    })

    cleanup()
    const unpinning = stubFetch()
    renderHeader(run('done', { pinned: true, pinnedAt: '2026-08-29T10:00:00.000Z' }))
    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Unpin task' }))
    await waitFor(() => {
      expect(unpinning.find((r) => r.path === '/api/v1/runs/r1/pin')?.body).toEqual({ pinned: false })
    })
  })

  it('an archived run offers no pin at all — archiving retires it (#935)', () => {
    stubFetch()
    renderHeader(run('done', { archived: true }))
    expect(actionBar().queryByRole('menuitem', { name: /^(Pin|Unpin) task$/ })).toBeNull()
    expect(document.querySelector('[data-slot="run-actions-menu"] [data-action="pin-run"]')).toBeNull()
  })

  it('a worker header offers neither Pin task nor Unpin task', () => {
    stubFetch()
    renderHeader(
      run('running', {
        delegation: {
          role: 'worker',
          permissions: [],
          parentRunId: '10000000-0000-4000-8000-000000000001',
          workspace: {
            ownerRunId: 'r1',
            resourceId: 'r1',
            kind: 'owned-isolated',
            path: '/worker',
            branch: 'cez/worker',
            baselineSha: 'a'.repeat(40),
          },
        },
      }),
    )
    expect(actionBar().queryByRole('menuitem', { name: /^(Pin|Unpin) task$/ })).toBeNull()
    expect(document.querySelector('[data-slot="run-actions-menu"] [data-action="pin-run"]')).toBeNull()
  })

  it('identifies Pin in the phone action sheet', () => {
    const menu = openPhoneActions(run('running'))
    expect(menu.getByRole('menuitem', { name: 'Pin task' }).getAttribute('data-action')).toBe('pin-run')
  })

  it('Delete confirms, DELETEs, and navigates home', async () => {
    const sent = stubFetch()
    renderHeader(run('failed'))
    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Delete task…' }))

    expect(sent.some((r) => r.method === 'DELETE')).toBe(false)
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete task' }))
    await waitFor(() => {
      expect(sent.some((r) => r.method === 'DELETE' && r.path === '/api/v1/runs/r1')).toBe(true)
    })
    // The run is gone — the header sent us home rather than leaving a dead page up.
    await waitFor(() => {
      expect(document.querySelector('[data-slot="home-probe"]')).not.toBeNull()
    })
    expect(document.querySelector('[data-slot="toast"]')).toBeNull()
  })

  it('Delete surfaces teardownWarning as a danger toast while navigating home (E4 D3)', async () => {
    const warning = 'worktree teardown failed: `docker compose down` exited 1'
    stubFetch({
      '/api/v1/runs/r1': () => jsonResponse({ id: 'r1', state: 'complete', removedWorktree: true, removedHistory: true, teardownWarning: warning }),
    })
    renderHeader(run('done'))
    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Delete task…' }))

    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete task' }))

    await waitFor(() => {
      expect(document.querySelector('[data-slot="home-probe"]')).not.toBeNull()
    })
    const status = await screen.findByRole('status')
    expect(status.getAttribute('data-tone')).toBe('danger')
    expect(status.textContent).toContain(warning)
  })

  it('the delete confirm button stays "Delete task" even for a long task name, which appears in the description instead (#403)', async () => {
    stubFetch()
    const longTitle = 'create a github issue for saving unsuccessfully finished tasks automatically'
    renderHeader(run('failed', { titleSummary: longTitle }))
    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Delete task…' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(within(dialog).getByRole('button', { name: 'Delete task' })).not.toBeNull()
    expect(within(dialog).getByText(longTitle)).not.toBeNull()
  })

  it('Delete of a task that started workers lists each worker and what Delete does to it', async () => {
    const running = '10000000-0000-4000-8000-000000000002'
    const cleaned = '10000000-0000-4000-8000-000000000003'
    const parent = '10000000-0000-4000-8000-000000000001'
    const workspace = (id: string) => ({ ownerRunId: id, resourceId: id, kind: 'owned-isolated' as const, path: `/managed/${id}`, branch: `cez/${id}`, baselineSha: 'a'.repeat(40) })
    stubFetch({ '/api/v1/runs/r1/relationships': () => jsonResponse({
      workers: [
        { workerId: running, parentRunId: parent, settled: false, status: RUN_STATUS.running, workspace: workspace(running) },
        { workerId: cleaned, parentRunId: parent, settled: true, status: RUN_STATUS.done, workspace: workspace(cleaned),
          destroy: { requestedAt: run('done').createdAt, phase: 'complete', remaining: [] } },
      ],
      titles: [{ id: running, title: 'Review round 2' }, { id: cleaned, title: 'Review round 1' }],
    }) })
    renderHeader(run('cancelled', { delegation: { role: 'root', permissions: [], receipts: [] } }))
    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Delete task…' }))
    const dialog = within(await screen.findByRole('alertdialog'))
    expect(await dialog.findByText(/also deletes the 2 workers this task started/)).not.toBeNull()
    expect(dialog.getByText(/unlanded commits in their worktrees are discarded/)).not.toBeNull()
    const rows = [...document.querySelectorAll('[data-slot="delete-worker-family"] li')].map(row => row.textContent)
    expect(rows).toEqual(['Review round 2 — stopped, then deleted', 'Review round 1 — deleted'])
    // Screen readers hear the worker note as part of the dialog's description.
    expect(screen.getByRole('alertdialog', { description: /also deletes the 2 workers this task started/ })).not.toBeNull()
  })

  it('Delete of a task that started workers still warns when the worker list cannot load', async () => {
    stubFetch({ '/api/v1/runs/r1/relationships': () => jsonResponse({ error: 'unavailable' }, 500) })
    renderHeader(run('cancelled', { delegation: { role: 'root', permissions: [], receipts: [] } }))
    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Delete task…' }))
    const dialog = within(await screen.findByRole('alertdialog'))
    expect(dialog.getByText(/also stops and deletes any worker this task started/)).not.toBeNull()
  })

  it('dismissing the confirm keeps the run', async () => {
    const sent = stubFetch()
    renderHeader(run('done'))
    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Delete task…' }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull()
    })
    expect(sent.some((r) => r.method === 'DELETE')).toBe(false)
  })

  it('a mutation failure surfaces the server message as a danger toast', async () => {
    stubFetch({
      '/api/v1/runs/r1/archive': () => jsonResponse({ error: 'run is still active' }, 409),
    })
    renderHeader(run('done'), undefined, 'changes')
    fireEvent.click(document.querySelector('[data-slot="archive-action"]') as HTMLElement)
    fireEvent.click(screen.getByRole('button', { name: 'Archive task' }))
    const item = await screen.findByRole('status')
    expect(item.textContent).toBe('run is still active')
    expect(item.getAttribute('data-tone')).toBe('danger')
  })
})

/** Terminal now lives inside the Open in… menu: open it (Radix opens on pointerdown) and click
 *  the resume item. */
async function clickTerminalResume(): Promise<void> {
  fireEvent.click(actionBar().getByRole('menuitem', { name: 'Open in…' }))
  const menu = await screen.findByRole('region', { name: 'Open task worktree in…' })
  fireEvent.click(within(menu).getByRole('button', { name: /Terminal \(resume session\)/ }))
}

describe('Terminal — the copy-command 409 fallback', () => {
  it('copies the server-sent command to the clipboard and says so', async () => {
    const command = "cd '/tmp/wt' && claude --resume sess-1"
    stubFetch({
      '/api/v1/runs/r1/open-in-cli': () =>
        jsonResponse({ error: 'no terminal emulator found', command }, 409),
    })
    const writeText = vi.fn(() => Promise.resolve())
    vi.stubGlobal('navigator', { clipboard: { writeText } })

    renderHeader(run('done'))
    await clickTerminalResume()

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(command))
    expect((await screen.findByRole('status')).textContent).toBe(
      'No terminal found — command copied to clipboard.',
    )
  })

  it('with no clipboard access the toast carries the command itself', async () => {
    const command = "cd '/tmp/wt' && claude --resume sess-1"
    stubFetch({
      '/api/v1/runs/r1/open-in-cli': () =>
        jsonResponse({ error: 'no terminal emulator found', command }, 409),
    })
    vi.stubGlobal('navigator', {}) // http, denied permission — no clipboard at all

    renderHeader(run('done'))
    await clickTerminalResume()

    expect((await screen.findByRole('status')).textContent).toBe(`Run manually: ${command}`)
  })

  it('a 409 without a command is an ordinary error toast', async () => {
    stubFetch({
      '/api/v1/runs/r1/open-in-cli': () => jsonResponse({ error: 'no agent session to resume' }, 409),
    })
    renderHeader(run('done'))
    await clickTerminalResume()
    expect((await screen.findByRole('status')).textContent).toBe('no agent session to resume')
  })
})

describe('Open in… menu — agent CLI resume labeling (#402)', () => {
  const CLI_LABELS: Record<string, string> = {
    'cli:claude': 'Claude CLI',
    'cli:codex': 'Codex CLI',
    'cli:opencode': 'OpenCode',
  }
  const openTargets = (ids: string[]) => ({
    targets: ids.map((id) => ({ id, label: CLI_LABELS[id] ?? id })),
  })

  async function openMenu(): Promise<HTMLElement> {
    // Without a resumable Terminal item, the button itself only appears once the async
    // worktreeTargets query resolves (empty-until-loaded) — findByRole waits it in.
    const trigger = await actionBar().findByRole('menuitem', { name: 'Open in…' })
    fireEvent.click(trigger)
    return screen.findByRole('region', { name: 'Open task worktree in…' })
  }

  it.each([true, false])('offers VS Code in the worktree chooser only when advertised: %s', async advertised => {
    const targets = [{ id: 'idea', label: 'IntelliJ IDEA', icon: 'idea' }]
    if (advertised) targets.push({ id: 'vscode', label: 'VS Code', icon: 'vscode' })
    stubFetch({ '/api/v1/open-targets': () => jsonResponse({ targets }) })
    renderHeader(run('done', { worktreePath: '/tmp/wt' }))
    const chooser = within(await openMenu())
    await chooser.findByRole('button', { name: 'IntelliJ IDEA' })
    expect(chooser.queryByRole('button', { name: 'VS Code' }) !== null).toBe(advertised)
  })

  it('labels the CLI matching the run\'s own runner "(resume)"; a foreign CLI stays plain', async () => {
    stubFetch({
      '/api/v1/open-targets': () => jsonResponse(openTargets(['cli:claude', 'cli:codex'])),
      '/api/v1/providers/status': () => jsonResponse({
        providers: [
          { provider: 'claude', status: 'connected', enabled: true },
          { provider: 'codex', status: 'connected', enabled: true },
          { provider: 'opencode', status: 'not-installed', enabled: true },
        ],
      }),
    })
    renderHeader(run('done', { runner: 'claude', worktreePath: '/tmp/wt' }))
    const menu = await openMenu()
    // The CLI targets load async (useOpenTargets) — findByRole waits them in, unlike the
    // static Terminal/Copy items already asserted synchronously elsewhere in this file.
    expect(await within(menu).findByRole('button', { name: 'Claude CLI (resume)' })).not.toBeNull()
    expect(within(menu).getByRole('button', { name: 'Codex CLI' })).not.toBeNull()
  })

  it('a run with no session yet: not even the matching CLI claims to resume', async () => {
    stubFetch({ '/api/v1/open-targets': () => jsonResponse(openTargets(['cli:claude'])) })
    renderHeader(run('done', { runner: 'claude', worktreePath: '/tmp/wt', steps: [step()] }))
    const menu = await openMenu()
    expect(await within(menu).findByRole('button', { name: 'Claude CLI' })).not.toBeNull()
  })

  it('picking a CLI target POSTs /open-in with that target id, resuming or not', async () => {
    const sent = stubFetch({
      '/api/v1/open-targets': () => jsonResponse(openTargets(['cli:codex'])),
      '/api/v1/providers/status': () => jsonResponse({
        providers: [
          { provider: 'claude', status: 'connected', enabled: true },
          { provider: 'codex', status: 'connected', enabled: true },
          { provider: 'opencode', status: 'not-installed', enabled: true },
        ],
      }),
    })
    renderHeader(run('done', { runner: 'claude', worktreePath: '/tmp/wt' }))
    const menu = await openMenu()
    // Cross-runner (this run is Claude): Codex opens fresh, not "(resume)".
    fireEvent.click(await within(menu).findByRole('button', { name: 'Codex CLI' }))
    await waitFor(() => {
      expect(sent.find((r) => r.path === '/api/v1/runs/r1/open-in')?.body).toEqual({ target: 'cli:codex' })
    })
  })

  it.each([
    ['disabled', { provider: 'codex', status: 'connected', enabled: false }],
    ['disconnected', { provider: 'codex', status: 'disconnected', enabled: true }],
  ] as const)('keeps non-agent targets while hiding %s Codex handoff targets', async (_case, codex) => {
    stubFetch({
      '/api/v1/open-targets': () => jsonResponse({
        targets: [
          { id: 'cli:codex', label: 'Codex CLI' },
          { id: 'idea', label: 'IntelliJ IDEA', icon: 'idea' },
        ],
      }),
      '/api/v1/providers/status': () => jsonResponse({
        providers: [
          { provider: 'claude', status: 'connected', enabled: true },
          codex,
          { provider: 'opencode', status: 'not-installed', enabled: true },
        ],
      }),
    })
    renderHeader(run('done', { runner: 'codex', worktreePath: '/tmp/wt' }))
    const menu = await openMenu()

    expect(await within(menu).findByRole('button', { name: 'IntelliJ IDEA' })).not.toBeNull()
    expect(within(menu).queryByRole('button', { name: /Terminal \(resume session\)/ })).toBeNull()
    expect(within(menu).queryByRole('button', { name: /Codex CLI/ })).toBeNull()
  })

  // hearsay-tools/squawk#3898: only the runners list names the runners, so an agent handoff waits for it.
  it('hides agent handoff targets while the runners list has not answered, and keeps non-agent targets', async () => {
    stubFetch({
      [RUNNERS_PATH]: () => jsonResponse({ error: 'no runners' }, 404),
      '/api/v1/open-targets': () => jsonResponse({
        targets: [
          { id: 'cli:claude', label: 'Claude CLI' },
          { id: 'idea', label: 'IntelliJ IDEA', icon: 'idea' },
        ],
      }),
    })
    renderHeader(run('done', { runner: 'claude', worktreePath: '/tmp/wt' }))
    const menu = await openMenu()

    expect(await within(menu).findByRole('button', { name: 'IntelliJ IDEA' })).not.toBeNull()
    expect(within(menu).queryByRole('button', { name: /Claude CLI/ })).toBeNull()
  })
})

describe('Open in… menu per-target icons (#361)', () => {
  it('lists targets with known, unknown and missing icon keys, and POSTs the clicked id', async () => {
    const sent = stubFetch({
      '/api/v1/open-targets': () =>
        jsonResponse({
          targets: [
            { id: 'idea', label: 'IntelliJ IDEA', icon: 'idea' },
            { id: 'mystery-app', label: 'Mystery App', icon: 'not-a-real-icon' },
            { id: 'no-icon-app', label: 'No Icon App' },
          ],
        }),
    })
    renderHeader(run('done', { worktreePath: '/tmp/wt' }))
    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Open in…' }))
    const menu = await screen.findByRole('region', { name: 'Open task worktree in…' })

    // The menu opens immediately; the worktree targets only appear once useOpenTargets resolves.
    const ideaItem = await within(menu).findByRole('button', { name: 'IntelliJ IDEA' })
    expect(within(menu).getByRole('button', { name: 'Mystery App' })).not.toBeNull()
    expect(within(menu).getByRole('button', { name: 'No Icon App' })).not.toBeNull()

    fireEvent.click(ideaItem)
    await waitFor(() => {
      expect(sent.find((r) => r.path === '/api/v1/runs/r1/open-in')?.body).toEqual({ target: 'idea' })
    })
  })
})

describe('header layout, tabs, pill and resume hint', () => {
  it('tabs: Session is current; Changes and Files link to the routed surfaces', () => {
    stubFetch()
    renderHeader(run('done'))
    const tabs = within(document.querySelector('[data-slot="run-tabs"]') as HTMLElement)
    expect(tabs.getByRole('link', { name: 'Session' }).getAttribute('aria-current')).toBe('page')
    expect(tabs.getByRole('link', { name: 'Changes' }).getAttribute('href')).toBe('/tasks/r1/changes')
    expect(tabs.getByRole('link', { name: 'Files' }).getAttribute('href')).toBe('/tasks/r1/files')
  })

  it('the Overview tab follows Session, links to /tasks/:id/overview and is current on that tab (hearsay-tools/squawk#4726)', () => {
    stubFetch()
    renderHeader(run('done'), undefined, 'overview')
    const tabs = within(document.querySelector('[data-slot="run-tabs"]') as HTMLElement)
    const overview = tabs.getByRole('link', { name: 'Overview' })
    expect(overview.getAttribute('href')).toBe('/tasks/r1/overview')
    expect(overview.getAttribute('aria-current')).toBe('page')
    expect(tabs.getByRole('link', { name: 'Session' }).getAttribute('aria-current')).toBeNull()
    expect(tabs.getAllByRole('link').map((link) => link.textContent)).toEqual(['Session', 'Overview', 'Changes', 'Commits', 'Files'])
  })

  it('a queued run shows its position in the pill, from the shared runs list', async () => {
    stubFetch({
      '/api/v1/run-summaries': () =>
        jsonResponse([
          summaryOf(run('queued', { id: 'earlier', createdAt: '2026-07-14T11:00:00.000Z' })),
          summaryOf(run('queued')),
        ]),
    })
    renderHeader(run('queued'))
    await waitFor(() => {
      expect(document.querySelector('[data-slot="pill"]')?.textContent).toBe('Queued #2')
    })
  })

  it('a closed run keeps its resume command under Open in', async () => {
    stubFetch()
    const writeText = vi.fn(() => Promise.resolve())
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    renderHeader(run('failed', { runner: 'opencode', worktreePath: '/tmp/wt', cliResumeCommand: 'opencode --session sess-1' }))

    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Open in…' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Copy resume command' }))
    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith('cd /tmp/wt && opencode --session sess-1')
    })
  })

})

it('uses one actions menu', () => {
  stubFetch()
  renderHeader(run('done'))
  expect(screen.getAllByRole('button', { name: 'Run actions' })).toHaveLength(1)
})

it('confirms archive before retiring an active-list task', async () => {
  const sent = stubFetch()
  renderHeader(run('done'), undefined, 'changes')
  fireEvent.click(document.querySelector('[data-slot="archive-action"]') as HTMLElement)
  expect(sent.some(r => r.path.endsWith('/archive'))).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Archive task' }))
  await waitFor(() => expect(sent.find(r => r.path.endsWith('/archive'))?.body).toEqual({ archived: true, expectedResult: expect.any(String) }))
})

describe('Copy resume command in the task actions menu (hearsay-tools/squawk#4962)', () => {
  it('copies the resumable command directly from the menu when "Open in…" is absent', async () => {
    // Codex is not installed here and the run has no worktree, so nothing can open this task.
    stubFetch()
    const writeText = vi.fn(() => Promise.resolve())
    vi.stubGlobal('navigator', { clipboard: { writeText } })
    renderHeader(run('done', { runner: 'codex', cliResumeCommand: 'codex resume sess-1' }))
    const copy = await actionBar().findByRole('menuitem', { name: 'Copy resume command' })
    expect(copy.getAttribute('data-action')).toBe('copy-resume-command')
    expect(actionBar().queryByRole('menuitem', { name: 'Open in…' })).toBeNull()
    expect(menuGroups()).toEqual([['pin-run'], ['copy-resume-command'], ['task-settings'], ['delete-task']])
    fireEvent.click(copy)
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('codex resume sess-1'))
  })

  it('leaves the command to the chooser when "Open in…" is offered', async () => {
    const sent = stubFetch()
    renderHeader(run('done'))
    // Once the provider status and the runners list have answered, the session is still resumable here.
    await waitFor(() => expect(sent.some(r => r.path === '/api/v1/providers/status') && sent.some(r => r.path === RUNNERS_PATH)).toBe(true))
    await act(async () => {})
    expect(actionBar().getByRole('menuitem', { name: 'Open in…' }).getAttribute('data-action')).toBe('open-in')
    expect(actionBar().queryByRole('menuitem', { name: 'Copy resume command' })).toBeNull()
    fireEvent.click(actionBar().getByRole('menuitem', { name: 'Open in…' }))
    const chooser = await screen.findByRole('region', { name: 'Open task worktree in…' })
    expect(within(chooser).getByRole('button', { name: 'Copy resume command' })).toBeTruthy()
  })

  it('offers neither row while the engine still drives the session', () => {
    stubFetch()
    renderHeader(run('running'))
    expect(actionBar().queryByRole('menuitem', { name: /Open in…|Copy resume command/ })).toBeNull()
  })
})

/**
 * #281 — who owns Finish and Archive on each tab. The composer holds both on Session, where it is
 * thumb-reachable; the three git tabs have no composer, so the header carries Archive there and
 * Finish is absent from the kebab. Exactly one surface offers each action on any given screen, which is
 * what keeps one mutation from growing two pending states.
 */
describe('the promoted actions, per tab (#281)', () => {
  const renderTab = (record: ApiRun, tab: 'session' | 'changes' | 'commits' | 'files') =>
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={[`/tasks/${record.id}`]}>
          <Routes>
            <Route path="/tasks/:id" element={<RunHeader run={record} tab={tab} />} />
            <Route path="/" element={<div data-slot="home-probe" />} />
          </Routes>
          <Toaster />
        </MemoryRouter>
      </QueryClientProvider>,
    )

  const headerArchive = () => document.querySelector('[data-slot="archive-action"]')

  it.each(['session', 'changes', 'commits', 'files'] as const)('%s — the header carries Archive in one fixed slot, the kebab drops it', (tab) => {
    stubFetch()
    renderTab(run('done'), tab)
    expect(headerArchive()?.textContent).toContain('Archive task')
    expect(actionBar().queryByRole('menuitem', { name: 'Archive task' })).toBeNull()
  })

  it.each(['running', 'waiting', 'queued'] as const)('%s offers no Archive anywhere — it is still active', (status) => {
    stubFetch()
    renderTab(run(status), 'changes')
    expect(headerArchive()).toBeNull()
    expect(actionBar().queryByRole('menuitem', { name: 'Archive task' })).toBeNull()
  })

  it('an archived run offers Unarchive in the header slot', () => {
    stubFetch()
    renderTab(run('done', { archived: true }), 'changes')
    expect(headerArchive()?.textContent).toContain('Unarchive')
  })

  // hearsay-tools/cezarion#1233: a failed run holding wait results offers Stop in the composer,
  // the header still carries Archive, and the kebab still offers Delete.
  const heldFailed = (extra: Partial<ApiRun> = {}) => run('failed', {
    waits: [{
      id: '00000000-0000-4000-8000-0000000000e2', kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
      turnId: 'turn-1', seconds: 60, registeredAt: '2026-09-22T12:00:00.000Z',
      deadline: '2026-09-22T12:01:00.000Z', resolvedAt: '2026-09-22T12:01:00.000Z', phase: WAIT_PHASE.resolved,
    }],
    ...extra,
  })

  it.each(['session', 'changes'] as const)('%s — a failed run holding wait results gets Archive in the header', (tab) => {
    stubFetch()
    renderTab(heldFailed(), tab)
    expect(headerArchive()?.textContent).toContain('Archive task')
  })

  it('a failed run holding wait results keeps Delete in the kebab', () => {
    stubFetch()
    renderTab(heldFailed(), 'session')
    expect(actionBar().getByRole('menuitem', { name: 'Delete task…' })).toBeTruthy()
  })

  it('Session — the kebab drops Finish, because the composer promoted it', () => {
    stubFetch()
    renderTab(run('waiting'), 'session')
    expect(actionBar().queryByRole('menuitem', { name: 'Finish' })).toBeNull()
  })

  it.each(['changes', 'commits', 'files'] as const)('%s — the kebab never offers Finish', (tab) => {
    stubFetch()
    renderTab(run('waiting'), tab)
    expect(actionBar().queryByRole('menuitem', { name: 'Finish' })).toBeNull()
  })

  it('review has no Finish in the kebab', () => {
    stubFetch()
    renderTab(run('review'), 'session')
    expect(actionBar().queryByRole('menuitem', { name: 'Finish' })).toBeNull()
  })

  it('an ordinary waiting task with a pending ask has Finish promoted, so the kebab drops it', () => {
    stubFetch()
    renderTab(run('waiting', { waits: [openHumanWait()] }), 'session')
    expect(actionBar().queryByRole('menuitem', { name: 'Finish' })).toBeNull()
  })

  it('a blocked root offers no Finish in the kebab', () => {
    stubFetch()
    renderTab(run('waiting', {
      waits: [openHumanWait()],
      delegation: { role: 'root', permissions: [], receipts: [] },
    }), 'session')
    expect(actionBar().queryByRole('menuitem', { name: 'Finish' })).toBeNull()
  })
})

describe('linked issue and PR tabs (#692)', () => {
  const tabRow = () => document.querySelector('[data-slot="run-tabs"]') as HTMLElement
  const tabNames = () => within(tabRow()).getAllByRole('link').map((link) => link.getAttribute('aria-label') ?? link.textContent)
  const fiveRefs = (): Partial<ApiRun> => ({
    markerRefs: { pr: 1 },
    pullRequestUrl: 'https://github.com/acme/demo/pull/2',
    referencedPullRequestUrl: 'https://github.com/acme/demo/pull/3',
    prNumber: 4,
    issueNumber: 5,
  })
  const withRepo = () => stubFetch({
    '/api/v1/health': () => jsonResponse({ ...makeHealthResponse('acme'), repo: { root: '/work/acme', branch: 'main', remote: 'git@github.com:acme/demo.git' } }),
  })

  it('adds one tab per linked PR and issue after Files', () => {
    stubFetch()
    renderHeader(run('done', { prNumber: 801, issueNumber: 692 }))
    const tabs = within(tabRow())
    expect(tabs.getAllByRole('link').map((link) => link.textContent?.replace(/\s+/g, ' ').trim())).toEqual([
      'Session', 'Overview', 'Changes', 'Commits', 'Files', 'Pull request #801', 'Issue #692',
    ])
    expect(tabs.getByRole('link', { name: 'Pull request #801' }).getAttribute('href')).toBe('/tasks/r1/pr/801')
    expect(tabs.getByRole('link', { name: 'Issue #692' }).getAttribute('href')).toBe('/tasks/r1/issue/692')
    expect(tabs.getByRole('link', { name: 'Pull request #801' }).getAttribute('aria-current')).toBeNull()
  })

  it('marks the item tab active and Session inactive', () => {
    stubFetch()
    renderHeader(run('done', { prNumber: 801, issueNumber: 692 }), undefined, { kind: githubItemSchema.shape.kind.enum.pr, number: 801 })
    const tabs = within(tabRow())
    expect(tabs.getByRole('link', { name: 'Pull request #801' }).getAttribute('aria-current')).toBe('page')
    expect(tabs.getByRole('link', { name: 'Issue #692' }).getAttribute('aria-current')).toBeNull()
    expect(tabs.getByRole('link', { name: 'Session' }).getAttribute('aria-current')).toBeNull()
  })

  it('puts tabs past the third into a +N menu that links to them', async () => {
    withRepo()
    renderHeader(run('done', fiveRefs()), undefined, 'session', null, null, 'unseeded')
    const tabs = within(tabRow())
    await waitFor(() => expect(tabs.getByRole('link', { name: 'Pull request #3' })).toBeTruthy())
    expect(tabs.queryByRole('link', { name: 'Pull request #4' })).toBeNull()
    const more = tabs.getByRole('button', { name: '2 more linked items' })
    expect(more.textContent).toBe('+2')
    fireEvent.pointerDown(more)
    const menu = await screen.findByRole('menu')
    expect(within(menu).getByRole('menuitem', { name: 'Pull request #4' }).getAttribute('href')).toBe('/tasks/r1/pr/4')
    expect(within(menu).getByRole('menuitem', { name: 'Issue #5' }).getAttribute('href')).toBe('/tasks/r1/issue/5')
  })

  it('shows the active overflow tab inline', async () => {
    withRepo()
    renderHeader(run('done', fiveRefs()), undefined, { kind: 'issue', number: 5 }, null, null, 'unseeded')
    const tabs = within(tabRow())
    await waitFor(() => expect(tabs.getByRole('link', { name: 'Issue #5' }).getAttribute('aria-current')).toBe('page'))
    expect(tabs.queryByRole('link', { name: 'Pull request #3' })).toBeNull()
  })

  describe('plugin task tab groups (hearsay-tools/squawk#5461)', () => {
    const A = '11111111-1111-4111-8111-111111111111'
    const B = '22222222-2222-4222-8222-222222222222'
    const C = '33333333-3333-4333-8333-333333333333'
    const artifactTab = (id: string, title: string) => ({
      id,
      title,
      target: { kind: 'artifact' as const, artifactId: id },
    })
    const reportsGroup = (...tabs: ReturnType<typeof artifactTab>[]): CockpitTaskTabGroup => ({
      id: 'reports',
      label: 'Reports',
      icon: 'file-text',
      targetKind: 'artifact',
      tabs,
    })
    const renderWithTabGroups = (record: ApiRun, tabGroups: CockpitTaskTabGroup[], tab: RunTab = 'session') => render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={['/tasks/r1']}>
          <Routes><Route path="/tasks/:id" element={<RunHeader run={record} tab={tab} tabGroups={tabGroups} />} /></Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )

    it('keeps a lone tab inline after linked PRs and issues, labelled with its group label and title', () => {
      stubFetch()
      renderWithTabGroups(run('done', { prNumber: 801 }), [reportsGroup(artifactTab(A, 'Release findings'))])
      expect(tabNames()).toEqual(['Session', 'Overview', 'Changes', 'Commits', 'Files', 'Pull request #801', 'Reports Release findings'])
      const only = within(tabRow()).getByRole('link', { name: 'Reports Release findings' })
      expect(only.getAttribute('href')).toBe(`/tasks/r1/report/${A}`)
      expect(only.querySelector('[data-slot="plugin-tab-title"]')?.getAttribute('title')).toBe('Release findings')
      expect(only.getAttribute('aria-current')).toBeNull()
      expect(within(tabRow()).queryByRole('button', { name: /^Reports/ })).toBeNull()
    })

    it('groups two or more tabs in a labeled group under one <label> · N menu listing every full title in order', async () => {
      stubFetch()
      const long = 'Rate Limiter P99 Latency Regression Under Burst Load'
      renderWithTabGroups(
        run('done', { prNumber: 801, issueNumber: 692 }),
        [reportsGroup(artifactTab(A, long), artifactTab(B, 'Refresh Token Grace Window Review'))],
      )
      expect(tabNames()).toEqual(['Session', 'Overview', 'Changes', 'Commits', 'Files', 'Pull request #801', 'Issue #692'])
      expect(within(tabRow()).queryByRole('button', { name: /more linked items/ })).toBeNull()
      const reports = within(tabRow()).getByRole('button', { name: 'Reports, 2' })
      expect(reports.getAttribute('data-slot')).toBe('run-tabs-reports')
      expect(reports.hasAttribute('data-tab-group')).toBe(true)
      expect(reports.textContent?.replace(/\s+/g, ' ').trim()).toBe('Reports · 2')
      expect(reports.getAttribute('aria-current')).toBeNull()
      fireEvent.pointerDown(reports)
      const menu = await screen.findByRole('menu')
      const items = within(menu).getAllByRole('menuitem')
      expect(items.map(item => item.textContent)).toEqual([long, 'Refresh Token Grace Window Review'])
      expect(items.map(item => item.getAttribute('href'))).toEqual([`/tasks/r1/report/${A}`, `/tasks/r1/report/${B}`])
    })

    it('marks the group button current while any tab in it is open, and that tab current in its menu', async () => {
      stubFetch()
      renderWithTabGroups(
        run('done', { prNumber: 801, issueNumber: 692 }),
        [reportsGroup(artifactTab(A, 'Newest'), artifactTab(B, 'Middle'), artifactTab(C, 'Oldest'))],
        { kind: 'tab', groupId: 'reports', id: C },
      )
      const reports = within(tabRow()).getByRole('button', { name: 'Reports, 3, showing Oldest' })
      expect(reports.getAttribute('aria-current')).toBe('page')
      expect(reports.className).toContain('border-foreground')
      expect(within(tabRow()).getByRole('link', { name: 'Session' }).getAttribute('aria-current')).toBeNull()
      expect(within(tabRow()).getByRole('link', { name: 'Pull request #801' })).toBeTruthy()
      fireEvent.pointerDown(reports)
      const menu = await screen.findByRole('menu')
      expect(within(menu).getByRole('menuitem', { name: 'Oldest' }).getAttribute('aria-current')).toBe('page')
      expect(within(menu).getByRole('menuitem', { name: 'Newest' }).getAttribute('aria-current')).toBeNull()
    })

    it('renders nothing for an empty group, and renders unlabeled multi-tab groups with page and route targets inline', () => {
      stubFetch()
      renderWithTabGroups(run('done'), [
        reportsGroup(),
        {
          id: 'trace-tools',
          icon: 'puzzle',
          tabs: [
            { id: 'summary', title: 'Summary page', target: { kind: 'page', path: '/trace/r1' } },
            { id: 'raw', title: 'Raw trace', target: { kind: 'route', path: '/api/v1/plugins/trace/raw' } },
          ],
        },
      ])
      expect(tabNames()).toEqual(['Session', 'Overview', 'Changes', 'Commits', 'Files', 'Summary page', 'Raw trace'])
      expect(within(tabRow()).getByRole('link', { name: 'Summary page' }).getAttribute('href')).toBe('/trace/r1')
      const raw = within(tabRow()).getByRole('link', { name: 'Raw trace' })
      expect(raw.getAttribute('href')).toBe('/api/v1/plugins/trace/raw')
      expect(raw.getAttribute('target')).toBe('_blank')
      expect(raw.getAttribute('rel')).toBe('noopener noreferrer')
    })

    describe('the phone row scrolls the active tab into view once (hearsay-tools/squawk#4908)', () => {
      const scrolled: Element[] = []
      beforeEach(() => {
        scrolled.length = 0
        vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
        // jsdom has no scrollIntoView.
        HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) { scrolled.push(this) }
      })
      afterEach(() => { Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView') })
      const header = (tab: RunTab, tabGroups: CockpitTaskTabGroup[]) => (
        <QueryClientProvider client={createQueryClient()}>
          <MemoryRouter initialEntries={['/tasks/r1']}>
            <Routes><Route path="/tasks/:id" element={<RunHeader run={run('done')} tab={tab} tabGroups={tabGroups} />} /></Routes>
          </MemoryRouter>
        </QueryClientProvider>
      )
      const link = (name: string) => within(tabRow()).getByRole('link', { name })
      const names = () => scrolled.map(element => element.getAttribute('aria-label') ?? element.textContent)

      it('a plugin tab that joins later leaves the row where it is', () => {
        stubFetch()
        const view = render(header('session', []))
        expect(scrolled).toEqual([link('Session')])
        view.rerender(header('session', [reportsGroup(artifactTab(A, 'Late'))]))
        expect(link('Reports Late')).toBeTruthy()
        expect(names()).toEqual(['Session'])
      })

      it('a new active tab, or an active plugin tab that mounts late, still scrolls into view', () => {
        stubFetch()
        const view = render(header('session', []))
        view.rerender(header('files', []))
        expect(scrolled.at(-1)).toBe(link('Files'))
        view.rerender(header({ kind: 'tab', groupId: 'reports', id: A }, []))
        view.rerender(header({ kind: 'tab', groupId: 'reports', id: A }, [reportsGroup(artifactTab(A, 'Late'))]))
        expect(scrolled.at(-1)).toBe(link('Reports Late'))
        expect(names()).toEqual(['Session', 'Files', 'Reports Late'])
      })

      it('an active tab whose grouped menu mounts late still scrolls it into view (hearsay-tools/squawk#5137)', () => {
        stubFetch()
        const view = render(header({ kind: 'tab', groupId: 'reports', id: A }, []))
        view.rerender(header({ kind: 'tab', groupId: 'reports', id: A }, [reportsGroup(artifactTab(A, 'Late'), artifactTab(B, 'Later'))]))
        expect(scrolled.at(-1)).toBe(within(tabRow()).getByRole('button', { name: 'Reports, 2, showing Late' }))
      })
    })
  })

  it('a task with no own-repo references keeps exactly the five fixed tabs', () => {
    stubFetch()
    // Without a repo base, a URL reference cannot be proven own, so it gets no tab.
    renderHeader(run('done', { pullRequestUrl: 'https://github.com/other/repo/pull/9' }))
    expect(tabNames()).toEqual(['Session', 'Overview', 'Changes', 'Commits', 'Files'])
    expect(within(tabRow()).queryByRole('button')).toBeNull()
  })

  it('paints the shared reference mark and state colour on the item tab', async () => {
    stubFetch({
      '/api/v1/health': () => jsonResponse(makeHealthResponse('acme')),
      '/api/v1/p/acme/github/ref-status?prs=801': () =>
        jsonResponse({ available: true, prs: { 801: 'merged' }, issues: {}, recheckAfterMs: null }),
    })
    renderHeader(run('done', { prNumber: 801 }), undefined, 'session', null, null, 'unseeded')
    const tab = within(tabRow()).getByRole('link', { name: 'Pull request #801' })
    await waitFor(() => expect(tab.querySelector('[data-slot="reference-inline"]')?.getAttribute('data-status')).toBe('merged'))
    const inline = tab.querySelector('[data-slot="reference-inline"]') as HTMLElement
    expect(inline.className).toContain('text-merged-text')
    // One mark, before the number: the kind and the state in one glyph.
    expect([...inline.querySelectorAll('svg')].map((svg) => svg.getAttribute('data-design-icon'))).toEqual(['git-merge'])
    expect(inline.firstElementChild?.getAttribute('data-slot')).toBe('reference-mark')
  })
})

describe('the Preview tab (hearsay-tools/squawk#4695)', () => {
  const server = (port: number) => ({
    port,
    command: 'npm run dev',
    label: `s${port}`,
    registeredAt: '2026-10-02T10:00:00.000Z',
    answeredAtRegistration: false,
  })
  const withWorktree = (servers: number[] = []) =>
    run('done', { worktreePath: '/tmp/wt', previewServers: servers.map(server) })
  const tabRow = () => within(document.querySelector('[data-slot="run-tabs"]') as HTMLElement)
  const previewLink = () => tabRow().queryByRole('link', { name: /^Preview/ })

  /** The layout passes `previewTab` where Preview can show; the pane context carries the agent's
   *  page and whether frames flow. */
  function renderPreviewTab(record: ApiRun, pane: Partial<PreviewPane> = {}, tab: RunTab = 'session') {
    stubFetch()
    const value: PreviewPane = { open: false, live: false, openPane: vi.fn(), ...pane }
    render(
      <QueryClientProvider client={createQueryClient()}>
        <PreviewPaneContext.Provider value={value}>
          <MemoryRouter initialEntries={[`/tasks/${record.id}`]}>
            <Routes>
              <Route path="/tasks/:id" element={<RunHeader run={record} tab={tab} previewTab />} />
            </Routes>
          </MemoryRouter>
        </PreviewPaneContext.Provider>
      </QueryClientProvider>,
    )
  }

  it('names the entries: Preview, Preview :5173, Preview :5173 +1, and Preview · agent alone (hearsay-tools/cezarion#784)', () => {
    expect(previewTabLabel([], false)).toBe('Preview')
    expect(previewTabLabel([server(5173)], false)).toBe('Preview :5173')
    expect(previewTabLabel([server(5173), server(3000)], false)).toBe('Preview :5173 +1')
    expect(previewTabLabel([], true)).toBe('Preview · agent')
    expect(previewTabLabel([server(5173)], true)).toBe('Preview :5173 +1')
    expect(previewTabLabel([server(5173), server(3000)], true)).toBe('Preview :5173 +2')
  })

  it.each([
    { servers: [], agentLive: false, name: 'Preview', count: undefined },
    { servers: [5173], agentLive: false, name: 'Preview :5173', count: ':5173' },
    { servers: [5173, 3000], agentLive: false, name: 'Preview :5173 +1', count: ':5173 +1' },
    { servers: [], agentLive: true, name: 'Preview · agent', count: '· agent' },
    { servers: [5173], agentLive: true, name: 'Preview :5173 +1', count: ':5173 +1' },
  ])('reads $name, with the detail in the quiet count slot', ({ servers, agentLive, name, count }) => {
    renderPreviewTab(withWorktree(servers), { agentLive })
    const link = tabRow().getByRole('link', { name })
    expect(link.getAttribute('aria-label')).toBe(name)
    expect(link.querySelector('[data-slot="tab-count"]')?.textContent).toBe(count)
  })

  it('links to /tasks/:id/preview after Files, current only on the Preview tab', () => {
    renderPreviewTab(withWorktree([5173]))
    expect(tabRow().getAllByRole('link').map((link) => link.getAttribute('aria-label') ?? link.textContent)).toEqual([
      'Session', 'Overview', 'Changes', 'Commits', 'Files', 'Preview :5173',
    ])
    expect(previewLink()?.getAttribute('href')).toMatch(/\/tasks\/r1\/preview$/)
    expect(previewLink()?.getAttribute('aria-current')).toBeNull()
    cleanup()
    renderPreviewTab(withWorktree([5173]), {}, 'preview')
    expect(previewLink()?.getAttribute('aria-current')).toBe('page')
    expect(tabRow().getByRole('link', { name: 'Session' }).getAttribute('aria-current')).toBeNull()
  })

  it('shows the green dot only while the pane is live', () => {
    renderPreviewTab(withWorktree([5173]), { open: true, live: false })
    expect(previewLink()?.querySelector('[data-slot="preview-live-dot"]')).toBeNull()
    cleanup()
    renderPreviewTab(withWorktree([5173]), { open: true, live: true })
    expect(previewLink()?.querySelector('[data-slot="preview-live-dot"]')?.getAttribute('data-tone')).toBe('success')
  })

  const renderNeedsYouTab = (tab: RunTab, subject: ApiRun = withWorktree([5173]), needsYouTab = { count: 1, blocking: true }) => {
    stubFetch()
    const value: PreviewPane = { open: false, live: false, openPane: vi.fn() }
    render(
      <QueryClientProvider client={createQueryClient()}>
        <PreviewPaneContext.Provider value={value}>
          <MemoryRouter initialEntries={['/tasks/r1']}>
            <Routes>
              <Route path="/tasks/:id" element={<RunHeader run={subject} tab={tab} previewTab needsYouTab={needsYouTab} />} />
            </Routes>
          </MemoryRouter>
        </PreviewPaneContext.Provider>
      </QueryClientProvider>,
    )
  }

  // The open tab sits directly after Session while a question waits so it stays reachable
  // without horizontal scrolling on phones and narrow desktops.
  it('shows the Needs you tab with its pending dot directly after Session while a question waits, current only on the Needs you tab', () => {
    renderNeedsYouTab('changes')
    expect(tabRow().getAllByRole('link').map((link) => link.getAttribute('aria-label') ?? link.textContent)).toEqual([
      'Session', 'Needs you, 1 item, blocking', 'Overview', 'Changes', 'Commits', 'Files', 'Preview :5173',
    ])
    const question = tabRow().getByRole('link', { name: /^Needs you/ })
    expect(question.getAttribute('href')).toMatch(/\/tasks\/r1\/needs-you$/)
    expect(question.getAttribute('aria-current')).toBeNull()
    expect(question.querySelector('[data-slot="needs-you-tab-dot"]')?.getAttribute('data-tone')).toBe('pending')
    cleanup()
    renderNeedsYouTab('needs-you')
    expect(tabRow().getByRole('link', { name: /^Needs you/ }).getAttribute('aria-current')).toBe('page')
  })

  // A routed question keeps its open wait with its card; only the transcript says where it went
  // (`worker-question-routed`). The task layout reads `needsYouState` for the tab.
  it.each([
    { name: "the agent's question, routed to its parent", source: WAIT_SOURCE.agent },
    { name: "Squawk's fallback question a worker routes to its parent", source: WAIT_SOURCE.cezar },
  ])("State restore row 'A routed question waits': the Needs you tab shows with its pending dot ($name)", ({ source }) => {
    const routed = { ...withWorktree([5173]), waits: [makeHumanWait({ source, phase: WAIT_PHASE.open, questions: [{ header: 'Pick', question: 'Which way?' }], askSeq: 2 })] }
    const { items } = needsYouState(routed, false)
    expect(items).toEqual({ count: 1, blocking: true })
    renderNeedsYouTab('session', routed, items)
    const question = tabRow().getByRole('link', { name: 'Needs you, 1 item, blocking' })
    expect(question.querySelector('[data-slot="needs-you-tab-dot"]')?.getAttribute('data-tone')).toBe('pending')
  })

  it('counts individual non-blocking cards without a pending dot', () => {
    renderNeedsYouTab('session', withWorktree([5173]), { count: 2, blocking: false })
    const link = tabRow().getByRole('link', { name: 'Needs you, 2 items' })
    expect(link.querySelector('[data-slot="count"]')?.textContent).toBe('2')
    expect(link.querySelector('[data-slot="needs-you-tab-dot"]')).toBeNull()
  })

  it('has no Needs you tab while no question waits', async () => {
    stubFetch()
    renderHeader(withWorktree([5173]))
    await act(async () => {})
    expect(tabRow().queryByRole('link', { name: /^Needs you/ })).toBeNull()
  })

  it('is absent without previewTab, as on a run Preview cannot show', async () => {
    stubFetch()
    renderHeader(withWorktree([5173]))
    await act(async () => {})
    expect(previewLink()).toBeNull()
    expect(screen.queryByRole('button', { name: /^Preview/ })).toBeNull()
  })
})

describe('completion settings', () => {
  it.each(['queued', 'running', 'waiting', 'review', 'done', 'failed', 'cancelled'] as const)('lets a %s task opt in with a scoped PATCH', async status => {
    const sent = stubFetch()
    renderHeader(run(status), undefined, 'session', 'sample')
    const archive = (await openSettings()).getByRole('switch', { name: 'Archive when Done' })
    expect(archive.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(archive)
    await waitFor(() => expect(sent.find(request => request.method === 'PATCH')).toMatchObject({
      path: '/api/v1/p/sample/runs/r1', body: { archiveWhenDone: true },
    }))
  })

  it('sends an explicit false to disable saved auto-merge', async () => {
    const sent = stubFetch()
    renderHeader(run('done', { autoMergePr: true, archiveWhenDone: true }))
    const merge = (await openSettings()).getByRole('switch', { name: 'Auto-merge PR' })
    expect(merge.getAttribute('aria-checked')).toBe('true')
    fireEvent.click(merge)
    await waitFor(() => expect(sent.find(request => request.method === 'PATCH')?.body).toEqual({ autoMergePr: false }))
  })

  it.each([
    [{}, undefined],
    [{ archiveWhenDone: true }, 'Archive on'],
    [{ autoMergePr: true }, 'Auto-merge on'],
    [{ archiveWhenDone: true, autoMergePr: true }, 'Archive, auto-merge on'],
  ] as const)('names the After Done settings that are on, on the settings row: %j', (saved, summary) => {
    stubFetch()
    renderHeader(run('done', saved))
    const row = actionBar().getByRole('menuitem', { name: /^Task settings…/ })
    expect(row.getAttribute('data-action')).toBe('task-settings')
    expect(row.querySelector('[data-slot="task-menu-meta"]')?.textContent).toBe(summary)
  })

  it('opens the settings in a dialog beside the menu, with the After Done and Task access switches', async () => {
    stubFetch()
    renderHeader(run('done'))
    const settings = await openSettings()
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
    expect(within(screen.getByRole('dialog')).getByRole('heading', { name: 'Task settings' })).toBeTruthy()
    expect(settings.getAllByRole('switch').map(control => control.getAttribute('aria-labelledby')).map(id => document.getElementById(id!)?.textContent))
      .toEqual(['Archive when Done', 'Auto-merge PR', 'Allow Squawk workers', 'Allow task messaging'])
  })

  it('surfaces PATCH errors and keeps the saved setting', async () => {
    stubFetch({ '/api/v1/runs/r1': () => jsonResponse({ error: 'Cannot save completion settings' }, 409) })
    renderHeader(run('done', { autoMergePr: true }))
    const settings = await openSettings()
    fireEvent.click(settings.getByRole('switch', { name: 'Auto-merge PR' }))
    expect(await screen.findByText('Cannot save completion settings')).toBeTruthy()
    expect(settings.getByRole('switch', { name: 'Auto-merge PR' }).getAttribute('aria-checked')).toBe('true')
  })

  it('renders completion work beside the task title without changing its Done status', () => {
    stubFetch()
    renderHeader(run('done', { autoMergePr: true, completionAction: {
      id: '00000000-0000-4000-8000-000000000001', phase: 'blocked', message: 'Required checks have not passed.',
    } }))
    expect(within(screen.getByRole('region', { name: 'Completion action' })).getByRole('status').textContent).toContain('Required checks have not passed.')
    expect(screen.getByRole('button', { name: 'Disable auto-merge' })).toBeTruthy()
  })
})

describe('task access settings (hearsay-tools/cezarion#2784)', () => {
  it('shows a legacy run without the fields as allowed', async () => {
    stubFetch()
    renderHeader(run('done'))
    const settings = await openSettings()
    expect(settings.getByRole('switch', { name: `Allow Squawk workers` }).getAttribute('aria-checked')).toBe('true')
    expect(settings.getByRole('switch', { name: 'Allow task messaging' }).getAttribute('aria-checked')).toBe('true')
  })

  it.each(['queued', 'running', 'waiting', 'review', 'done', 'failed', 'cancelled'] as const)('lets a %s task turn workers off with a scoped PATCH', async status => {
    const sent = stubFetch()
    renderHeader(run(status), undefined, 'session', 'sample')
    const workers = (await openSettings()).getByRole('switch', { name: `Allow Squawk workers` })
    expect(workers.getAttribute('aria-describedby')).toBeTruthy()
    const described = workers.getAttribute('aria-describedby')!.split(' ').map(id => document.getElementById(id)?.textContent ?? '').join(' ')
    expect(described.trim()).not.toBe('')
    // When a change reaches a running agent is said once, under both switches.
    expect(document.querySelector('[data-slot="task-settings"] [data-slot="task-access-session-note"]')?.textContent).toMatch(/next session/)
    fireEvent.click(workers)
    await waitFor(() => expect(sent.find(request => request.method === 'PATCH')).toMatchObject({
      path: '/api/v1/p/sample/runs/r1', body: { allowWorkers: false },
    }))
  })

  it('turns saved-off messaging back on with an explicit true', async () => {
    const sent = stubFetch()
    renderHeader(run('done', { allowMessaging: false }))
    const messaging = (await openSettings()).getByRole('switch', { name: 'Allow task messaging' })
    expect(messaging.getAttribute('aria-checked')).toBe('false')
    fireEvent.click(messaging)
    await waitFor(() => expect(sent.find(request => request.method === 'PATCH')?.body).toEqual({ allowMessaging: true }))
  })

  it('surfaces PATCH errors and keeps the saved setting', async () => {
    stubFetch({ '/api/v1/runs/r1': () => jsonResponse({ error: 'Cannot save task access' }, 409) })
    renderHeader(run('done'))
    const settings = await openSettings()
    fireEvent.click(settings.getByRole('switch', { name: `Allow Squawk workers` }))
    expect(await screen.findByText('Cannot save task access')).toBeTruthy()
    expect(settings.getByRole('switch', { name: `Allow Squawk workers` }).getAttribute('aria-checked')).toBe('true')
  })

  it('hides both switches for an owned worker', async () => {
    stubFetch()
    renderHeader(workerRun())
    const settings = await openSettings()
    expect(settings.queryByRole('switch', { name: `Allow Squawk workers` })).toBeNull()
    expect(settings.queryByRole('switch', { name: 'Allow task messaging' })).toBeNull()
    expect(document.querySelector('[data-slot="task-access-session-note"]')).toBeNull()
    expect(settings.getAllByRole('switch')).toHaveLength(2)
    expect(settings.getByRole('switch', { name: 'Archive when Done' })).toBeTruthy()
    expect(settings.getByRole('switch', { name: 'Auto-merge PR' })).toBeTruthy()
  })

  it('hides both items for a task carrying top-level supervisorRunId (hearsay-tools/squawk#4810)', async () => {
    stubFetch()
    renderHeader(run('done', { supervisorRunId: parentId }))
    const settings = await openSettings()
    expect(settings.queryByRole('switch', { name: `Allow Squawk workers` })).toBeNull()
    expect(settings.queryByRole('switch', { name: 'Allow task messaging' })).toBeNull()
    expect(settings.queryByText('Task access')).toBeNull()
    expect(document.querySelector('[data-slot="task-access-session-note"]')).toBeNull()
    expect(settings.getByRole('switch', { name: 'Archive when Done' })).toBeTruthy()
  })

  it.each<{
    label: string
    capabilities: Partial<Capabilities> | 'unseeded'
    showWorkers: boolean
    showMessaging: boolean
    showSection: boolean
  }>([
    { label: 'both capabilities available', capabilities: { workers: true, conversations: true }, showWorkers: true, showMessaging: true, showSection: true },
    { label: 'workers absent alone', capabilities: { conversations: true }, showWorkers: false, showMessaging: true, showSection: true },
    { label: 'conversations absent alone', capabilities: { workers: true }, showWorkers: true, showMessaging: false, showSection: true },
    { label: 'both capabilities absent', capabilities: {}, showWorkers: false, showMessaging: false, showSection: false },
    { label: 'health unknown (pending)', capabilities: 'unseeded', showWorkers: false, showMessaging: false, showSection: false },
  ])('gates TaskAccessControls in Task settings when $label (hearsay-tools/squawk#4810)', async ({ capabilities, showWorkers, showMessaging, showSection }) => {
    const sent = stubFetch(capabilities === 'unseeded'
      ? { '/api/v1/health': () => new Promise<Response>(() => undefined) as unknown as Response }
      : {})
    renderHeader(run('done', { allowWorkers: false, allowMessaging: false }), undefined, 'session', null, null, capabilities)
    const settings = await openSettings()
    expect(settings.queryByRole('switch', { name: 'Allow Squawk workers' }) !== null).toBe(showWorkers)
    expect(settings.queryByRole('switch', { name: 'Allow task messaging' }) !== null).toBe(showMessaging)
    expect(settings.queryAllByText('Task access').length > 0).toBe(showSection)
    expect(document.querySelector('[data-slot="task-access-controls"]') !== null).toBe(showSection)
    expect(document.querySelector('[data-slot="task-access-session-note"]') !== null).toBe(showSection)
    expect(settings.getByRole('switch', { name: 'Archive when Done' })).toBeTruthy()
    expect(sent.some(request => request.method === 'PATCH')).toBe(false)
  })
})

describe('the timer wake-up limit in Task settings (hearsay-tools/squawk#188)', () => {
  const limit = (settings: Awaited<ReturnType<typeof openSettings>>) => settings.getByRole('combobox', { name: 'Timer wake-up limit' })

  it('offers Default on a run without a value and PATCHes a choice', async () => {
    const sent = stubFetch()
    renderHeader(run('waiting'), undefined, 'session', 'sample')
    const select = limit(await openSettings())
    expect(select.textContent).toBe('Default (40)')
    expect(await optionValues(select)).toEqual(['', '40', '100', '500', 'none'])
    await chooseOption(select, 'No limit')
    await waitFor(() => expect(sent.find(request => request.method === 'PATCH')).toMatchObject({
      path: '/api/v1/p/sample/runs/r1', body: { wakeLimit: 'none' },
    }))
  })

  it('has no Default for a saved value, warns for No limit and says when a higher limit applies', async () => {
    stubFetch()
    renderHeader(run('running', { wakeLimit: 'none' }))
    const settings = await openSettings()
    expect(await optionValues(limit(settings))).toEqual(['40', '100', '500', 'none'])
    expect(document.querySelector('[data-slot="task-settings"] [data-slot="wake-limit-warning"]')).not.toBeNull()
    expect(settings.getByText(/A higher limit applies from the next timer/)).toBeTruthy()
  })

  it('is hidden for an owned worker', async () => {
    stubFetch()
    renderHeader(workerRun())
    expect((await openSettings()).queryByRole('combobox', { name: 'Timer wake-up limit' })).toBeNull()
  })
})

describe('the side-pane switch (hearsay-tools/squawk#4695)', () => {
  const tabs: RunTab[] = ['session', 'changes', 'commits', 'files', 'preview']

  function renderSwitch(tab: RunTab, sidePane?: { on: boolean; onChange: (on: boolean) => void }, sessionBeside = false, record = run('review', { worktreePath: '/tmp/wt' })) {
    stubFetch()
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={['/tasks/r1']}>
          <Routes>
            <Route path="/tasks/:id" element={<RunHeader run={record} tab={tab} sidePane={sidePane} sessionBeside={sessionBeside} previewTab />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
  }
  const sideSwitch = () => screen.queryByRole('button', { name: 'Side pane' })

  it('renders only where the layout gives it', () => {
    renderSwitch('session')
    expect(sideSwitch()).toBeNull()
    expect(document.querySelector('[data-slot="side-pane-switch"]')).toBeNull()
    expect(document.querySelector('[data-slot="run-tab-actions"]')).toBeNull()
  })

  it.each(['session', 'changes', 'preview'] as const)('on %s it sits alone at the end of the tab row and flips the side pane', (tab) => {
    const onChange = vi.fn()
    renderSwitch(tab, { on: false, onChange })
    const button = sideSwitch()!
    expect(button.dataset.slot).toBe('side-pane-switch')
    const actions = button.closest('[data-slot="run-tabs"] [data-slot="run-tab-actions"]') as HTMLElement
    expect(actions).not.toBeNull()
    expect(actions.parentElement?.lastElementChild).toBe(actions)
    expect([...actions.querySelectorAll('button, a')]).toEqual([button])
    expect(button.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(button)
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it('reads pressed while the side pane is on, and turns it off', () => {
    const onChange = vi.fn()
    renderSwitch('changes', { on: true, onChange }, true)
    expect(sideSwitch()?.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(sideSwitch()!)
    expect(onChange).toHaveBeenCalledWith(false)
  })

  it('beside Session, the side tab is current and Session is not', () => {
    renderSwitch('changes', { on: true, onChange: vi.fn() }, true)
    const row = within(document.querySelector('[data-slot="run-tabs"]') as HTMLElement)
    expect(row.getByRole('link', { name: /^Changes/ }).getAttribute('aria-current')).toBe('page')
    expect(row.getByRole('link', { name: 'Session' }).getAttribute('aria-current')).toBeNull()
  })

  it.each([
    [{ kind: githubItemSchema.shape.kind.enum.pr, number: 801 }, 'Pull request #801'],
    [{ kind: githubItemSchema.shape.kind.enum.issue, number: 692 }, 'Issue #692'],
  ] as const)('beside Session, a linked item is current, Session has the neutral underline, and the switch reads pressed (hearsay-tools/squawk#4727)', (item, name) => {
    const onChange = vi.fn()
    renderSwitch(item, { on: true, onChange }, true, run('review', { worktreePath: '/tmp/wt', prNumber: 801, issueNumber: 692 }))
    const row = within(document.querySelector('[data-slot="run-tabs"]') as HTMLElement)
    expect(row.getByRole('link', { name }).getAttribute('aria-current')).toBe('page')
    const session = row.getByRole('link', { name: 'Session' })
    expect(session.getAttribute('aria-current')).toBeNull()
    expect(session.className).toContain('border-soft-foreground')
    expect(sideSwitch()?.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(sideSwitch()!)
    expect(onChange).toHaveBeenCalledWith(false)
  })

  // hearsay-tools/squawk#4665: the title row holds the same controls on every tab, so the title
  // keeps its width and line count. The tab row holds no Split view or Preview button any more:
  // Preview is a tab, and the switch is the row's one control.
  it('leaves the title row the same on every tab, and the tab row with no Split view or Preview button', () => {
    const rows = tabs.map((tab) => {
      renderSwitch(tab, { on: false, onChange: vi.fn() })
      const row = document.querySelector('[data-slot="run-title-row"]')!
      const controls = [...row.querySelectorAll('button, a')].map((el) => el.getAttribute('aria-label') ?? el.textContent)
      const status = row.querySelector('[data-slot="run-status-slot"]')?.textContent
      const tabButtons = [...document.querySelectorAll('[data-slot="run-tabs"] button')].map((el) => el.getAttribute('aria-label') ?? el.textContent)
      cleanup()
      return { controls, status, tabButtons }
    })
    for (const { controls, status, tabButtons } of rows) {
      expect(controls).toEqual(rows[0]!.controls)
      expect(status).toBe('Needs review')
      expect(tabButtons).toEqual(['Side pane'])
    }
    expect(rows[0]!.controls).not.toContain('Side pane')
    expect(rows[0]!.controls.some((name) => name === 'Split view' || name?.startsWith('Preview'))).toBe(false)
  })
})

describe('the grouped tab stylesheet (hearsay-tools/squawk#5142)', () => {
  const rules = () => cssRules(readFileSync(resolve(import.meta.dirname, 'run-header.css'), 'utf8'))
  const PHONE = '@media (max-width: 767px)'
  const declared = (at: string[], match: (selector: string) => boolean) =>
    Object.assign({}, ...rules().filter((rule) => rule.at.join() === at.join() && match(rule.selector)).map((rule) => rule.declarations)) as Record<string, string>
  const groupedTab = (selector: string) => selector.includes('[data-tab-group]')

  it('gives grouped tabs the height, padding and type of the sibling tabs, so they sit on their baseline', () => {
    const tab = { height: '44px', 'padding-inline': '4px', 'font-size': '12px', 'font-weight': '400' }
    expect(declared([], (selector) => groupedTab(selector) && selector.includes(':is(a,') && !selector.includes('aria-current'))).toMatchObject(tab)
  })

  it('draws an active grouped tab like an active link tab, on desktop and in the phone bar', () => {
    const active = (selector: string) => groupedTab(selector) && selector.includes("[aria-current='page']")
    expect(declared([], active)).toMatchObject({ color: 'var(--foreground)', 'border-block-end-color': 'var(--accent-text)', 'font-weight': '600' })
    expect(declared([PHONE], (selector) => active(selector) && selector.includes('[data-phone-bar]'))).toMatchObject({ 'font-weight': '600', 'border-block-end-width': '2px' })
    expect(declared([PHONE], (selector) => groupedTab(selector) && selector.includes('[data-phone-bar]') && !selector.includes('aria-current') && !selector.includes('tab-count'))).toMatchObject({ color: 'var(--soft-foreground)', 'font-weight': '500' })
  })
})
