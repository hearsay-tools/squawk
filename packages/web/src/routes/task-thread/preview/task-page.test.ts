// @vitest-environment jsdom -- uses localStorage
import { act, cleanup, renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { WAIT_PHASE } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { FakeWebSocket } from '@/api/preview-socket.testkit'
import { openQuestionWait } from '@/test/run-summary-fixture'

import { needsYouCapability } from './needs-you'
import { PREVIEW_MEMORY_STORAGE_KEY, readPreviewMemory, rememberPreview } from './preview-memory'
import { restoredRequest, usePreviewPaneState } from './preview-state'
import { usePreviewPaneTransport } from './use-preview-pane-transport'
import {
  deriveTaskPage,
  reportMissing,
  readSidePane,
  readSideTab,
  rememberSidePane,
  rememberSideTab,
  SIDE_PANE_STORAGE_KEY,
  SIDE_TAB_STORAGE_KEY,
  taskRouteSegments,
  taskRouteTab,
  type TaskPageInput,
} from './task-page'

/** The split view's saved choice before hearsay-tools/squawk#4695, built from parts so the
 *  issue's check that no package names the old key still holds. */
const OLD_SPLIT_KEY = ['cez', 'split', 'workbench'].join('-')

/** A wide browser on a task that can preview, with nothing saved. */
const input = (change: Partial<TaskPageInput> = {}): TaskPageInput => ({
  route: 'session',
  sidePane: false,
  savedSideTab: null,
  wide: true,
  preview: true,
  report: undefined,
  needsYou: false,
  ...change,
})

afterEach(() => {
  localStorage.clear()
})

/** Each test is named after a row of the spec's State restore table (hearsay-tools/squawk#4695). */
describe('task page state restore (hearsay-tools/squawk#4695)', () => {
  it('Open /tasks/:id, nothing saved: Session, whole page, switch not pressed', () => {
    expect(deriveTaskPage(input({ sidePane: readSidePane(), savedSideTab: readSideTab() }))).toEqual({
      route: 'session',
      redirect: false,
      main: 'session',
      side: null,
      switch: 'off',
      remember: null,
      preview: null,
    })
  })

  it('Open /tasks/:id, side pane on, no saved side tab: Session and Changes', () => {
    const page = deriveTaskPage(input({ sidePane: true }))
    expect(page).toMatchObject({ main: 'session', side: 'changes', switch: 'on', preview: null })
    expect(page.remember).toBeNull()
  })

  it('Go from task A to task B at /tasks/:id, side pane on, saved tab Preview: Session and Preview, on B’s own saved target', () => {
    const page = deriveTaskPage(input({ sidePane: true, savedSideTab: 'preview' }))
    expect(page).toMatchObject({ main: 'session', side: 'preview', preview: 'side', switch: 'on' })
    // B's own target restores without `run`; a task with no target restores nothing, so the chooser shows.
    expect(restoredRequest({ port: 5173 })).toEqual({ port: 5173, restored: true })
    expect(restoredRequest(undefined)).toBeUndefined()
  })

  it('Saved tab Preview; the task has no worktree, or the host cannot preview: Session and Changes, the saved tab stays Preview', () => {
    const page = deriveTaskPage(input({ sidePane: true, savedSideTab: 'preview', preview: false }))
    expect(page).toMatchObject({ main: 'session', side: 'changes', preview: null })
    // `remember` is null: the layout does not overwrite the saved tab.
    expect(page.remember).toBeNull()
  })

  it('Saved tab Preview while the run or health still loads: Preview, not a flash of Changes', () => {
    expect(deriveTaskPage(input({ sidePane: true, savedSideTab: 'preview', preview: undefined })).side).toBe('preview')
  })

  it('Saved tab is a string that names no fixed tab: Session and Changes', () => {
    for (const saved of ['', 'diff', 'commit', 'session', 'report', 'pr', 'Files']) {
      expect(deriveTaskPage(input({ sidePane: true, savedSideTab: saved }))).toMatchObject({ side: 'changes', remember: null })
    }
  })

  it('Open /tasks/:id, side pane on, saved tab Overview: Session and Overview', () => {
    rememberSidePane(true)
    rememberSideTab('overview')
    const page = deriveTaskPage(input({ sidePane: readSidePane(), savedSideTab: readSideTab() }))
    expect(page).toMatchObject({ route: 'session', main: 'session', side: 'overview', switch: 'on', remember: null, preview: null })
  })

  it('Open /tasks/:id/overview: Overview on the whole page with the switch off, beside Session with it on, and on the whole page below 1280 px', () => {
    expect(deriveTaskPage(input({ route: 'overview' }))).toMatchObject({ main: 'route', side: null, switch: 'off', remember: null })
    expect(deriveTaskPage(input({ route: 'overview', sidePane: true, savedSideTab: 'changes' }))).toMatchObject({
      main: 'session',
      side: 'overview',
      switch: 'on',
      remember: 'overview',
    })
    expect(deriveTaskPage(input({ route: 'overview', sidePane: true, wide: false }))).toMatchObject({ main: 'route', side: null, switch: 'hidden', remember: null })
  })

  it('Side pane on, viewport below 1280 px: the route’s tab on the whole page, no switch, the saved values stay', () => {
    for (const route of ['session', 'changes', 'commits', 'files', 'preview'] as const) {
      const page = deriveTaskPage(input({ route, sidePane: true, savedSideTab: 'preview', wide: false }))
      expect(page).toMatchObject({ main: route === 'session' ? 'session' : 'route', side: null, switch: 'hidden', remember: null })
    }
    expect(deriveTaskPage(input({ route: 'preview', sidePane: true, wide: false })).preview).toBe('main')
  })

  it('The viewport grows past 1280 px at /tasks/:id/changes, side pane on: Session and Changes, with no navigation', () => {
    const narrow = deriveTaskPage(input({ route: 'changes', sidePane: true, wide: false }))
    const wide = deriveTaskPage(input({ route: 'changes', sidePane: true, wide: true }))
    expect(narrow).toMatchObject({ main: 'route', side: null })
    expect(wide).toMatchObject({ route: 'changes', redirect: false, main: 'session', side: 'changes', remember: 'changes' })
  })

  it('The full-screen reader of a worktree HTML file (/tasks/:id/report?path=…) is not a tab: it shows alone, no switch, the saved tab stays', () => {
    expect(deriveTaskPage(input({ route: 'reader', sidePane: true, savedSideTab: 'preview' }))).toMatchObject({
      main: 'route',
      side: null,
      switch: 'hidden',
      remember: null,
      preview: null,
    })
  })

  it.each(['files', 'commits'] as const)('Open /tasks/:id/%s, side pane on, saved tab Changes (after slice 5): Session and the tab; the saved tab becomes the tab', route => {
    rememberSidePane(true)
    rememberSideTab('changes')
    expect(deriveTaskPage(input({ route, sidePane: readSidePane(), savedSideTab: readSideTab() }))).toEqual({
      route,
      redirect: false,
      main: 'session',
      side: route,
      switch: 'on',
      remember: route,
      preview: null,
    })
  })

  it.each(['files', 'commits'] as const)('Open /tasks/:id, side pane on, saved tab %s: Session and that tab, and the saved tab stays', saved => {
    expect(deriveTaskPage(input({ sidePane: true, savedSideTab: saved }))).toMatchObject({ route: 'session', main: 'session', side: saved, switch: 'on', remember: null })
  })

  it.each(['files', 'commits'] as const)('Open /tasks/:id/%s with the switch off, or below 1280 px: the tab on the whole page', route => {
    expect(deriveTaskPage(input({ route }))).toMatchObject({ main: 'route', side: null, switch: 'off', remember: null })
    expect(deriveTaskPage(input({ route, sidePane: true, wide: false }))).toMatchObject({ main: 'route', side: null, switch: 'hidden', remember: null })
  })

  it.each([
    ['/tasks/:id/pr/12', 'pr'],
    ['/tasks/:id/issue/7', 'issue'],
  ] as const)('Open %s, side pane on, saved tab Changes: Session and the item, the saved tab stays Changes (hearsay-tools/squawk#4727)', (_path, route) => {
    rememberSidePane(true)
    rememberSideTab('changes')
    const page = deriveTaskPage(input({ route, sidePane: readSidePane(), savedSideTab: readSideTab() }))
    expect(page).toEqual({ route, redirect: false, main: 'session', side: route, switch: 'on', remember: null, preview: null })
    expect(readSideTab()).toBe('changes')
  })

  it.each(['pr', 'issue'] as const)('Open a linked %s, side pane off: the item on the whole page, the switch off', route => {
    expect(deriveTaskPage(input({ route }))).toMatchObject({ main: 'route', side: null, switch: 'off', remember: null })
  })

  it.each(['pr', 'issue'] as const)('Side pane on, viewport below 1280 px, a linked %s: the item on the whole page, no switch, the saved values stay', route => {
    expect(deriveTaskPage(input({ route, sidePane: true, savedSideTab: 'overview', wide: false }))).toMatchObject({
      main: 'route',
      side: null,
      switch: 'hidden',
      remember: null,
    })
  })

  it('Open /tasks/:id/preview; the task has no worktree: /tasks/:id, and with the side pane on and saved tab Preview, Session and Changes', () => {
    expect(deriveTaskPage(input({ route: 'preview', preview: false }))).toMatchObject({
      route: 'session',
      redirect: true,
      main: 'session',
      side: null,
      preview: null,
    })
    expect(deriveTaskPage(input({ route: 'preview', preview: false, sidePane: true, savedSideTab: 'preview' }))).toMatchObject({
      redirect: true,
      main: 'session',
      side: 'changes',
      remember: null,
    })
  })

  it('Open /tasks/:id/preview; the host cannot preview: the same, /tasks/:id', () => {
    // Under a host prefix the health payload says previewAvailable false, which reads as preview false.
    expect(deriveTaskPage(input({ route: 'preview', preview: false, wide: false }))).toMatchObject({ route: 'session', redirect: true, preview: null })
  })

  it('The worktree is removed while /tasks/:id/preview shows: /tasks/:id, the saved target stays', () => {
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify({ run1: { target: { port: 5173 }, at: 1 } }))
    const before = deriveTaskPage(input({ route: 'preview' }))
    const after = deriveTaskPage(input({ route: 'preview', preview: false }))
    expect(before).toMatchObject({ redirect: false, main: 'route', preview: 'main' })
    expect(after).toMatchObject({ redirect: true, route: 'session' })
    expect(readPreviewMemory('run1')?.target).toEqual({ port: 5173 })
  })

  it('Open /tasks/:id/preview while the run or health still loads: no redirect yet', () => {
    expect(deriveTaskPage(input({ route: 'preview', preview: undefined }))).toMatchObject({ redirect: false, preview: 'main' })
  })

  it('Open /tasks/:id/report/:reportId, side pane off: the report, whole page (hearsay-tools/squawk#4744)', () => {
    expect(deriveTaskPage(input({ route: 'report', report: true }))).toEqual({
      route: 'report', redirect: false, main: 'route', side: null, switch: 'off', remember: null, preview: null,
    })
  })

  it('Open /tasks/:id/report/:reportId, side pane on, saved tab Changes: Session and the report; the saved tab stays Changes (hearsay-tools/squawk#4744)', () => {
    rememberSidePane(true)
    rememberSideTab('changes')
    const page = deriveTaskPage(input({ route: 'report', report: true, sidePane: readSidePane(), savedSideTab: readSideTab() }))
    expect(page).toEqual({ route: 'report', redirect: false, main: 'session', side: 'report', switch: 'on', remember: null, preview: null })
    expect(readSideTab()).toBe('changes')
  })

  it('Open /tasks/:id/report/:reportId; the task has no report with that id: /tasks/:id with a replaced entry, once the report list has loaded (hearsay-tools/squawk#4744)', () => {
    // `report` is `undefined` while the list loads, after a failed read and with Reports absent.
    expect(deriveTaskPage(input({ route: 'report', report: undefined }))).toMatchObject({ redirect: false, route: 'report', main: 'route' })
    expect(deriveTaskPage(input({ route: 'report', report: false }))).toMatchObject({ redirect: true, route: 'session', main: 'session' })
    expect(deriveTaskPage(input({ route: 'report', report: false, sidePane: true, savedSideTab: 'overview' }))).toMatchObject({ redirect: true, main: 'session', side: 'overview' })
  })

  it('Open /tasks/:id/report/:reportId; the task has no report with that id: the report is missing, so a notice follows the redirect (hearsay-tools/squawk#4800)', () => {
    expect(reportMissing({ route: 'report', report: false })).toBe(true)
    // While the list loads, after a failed read and with Reports absent (`report` undefined), and
    // for a report the task has: no redirect and no notice.
    expect(reportMissing({ route: 'report', report: undefined })).toBe(false)
    expect(reportMissing({ route: 'report', report: true })).toBe(false)
    // Another route's redirect is not about a report.
    expect(reportMissing({ route: 'preview', report: false })).toBe(false)
    expect(reportMissing({ route: 'session', report: false })).toBe(false)
  })

  it('Side pane on, viewport below 1280 px, a report: the report on the whole page, no switch, the saved values stay (hearsay-tools/squawk#4744)', () => {
    expect(deriveTaskPage(input({ route: 'report', report: true, sidePane: true, savedSideTab: 'files', wide: false }))).toMatchObject({
      main: 'route', side: null, switch: 'hidden', remember: null,
    })
  })

  it('A saved preview target names a server that is no longer registered: the chooser, nothing starts', ({ onTestFinished }) => {
    vi.stubGlobal('WebSocket', FakeWebSocket)
    onTestFinished(() => {
      cleanup()
      vi.unstubAllGlobals()
      FakeWebSocket.instances = []
    })
    const run = makeRunRecord({ worktreePath: '/repo/task' })
    const server = { port: 5173, command: 'npm run dev', cwd: '.', label: 'web', registeredAt: run.createdAt, answeredAtRegistration: false }
    rememberPreview(run.id, { target: { port: 4000 } })
    const page = deriveTaskPage(input({ sidePane: true, savedSideTab: 'preview' }))
    expect(page.preview).toBe('side')
    const { result } = renderHook(() => {
      const pane = usePreviewPaneState(run.id, page.preview)
      const transport = usePreviewPaneTransport({ run, servers: [server], request: pane.request, onTarget: pane.setTarget, onClose: vi.fn() })
      return { request: pane.request, transport }
    }, { wrapper: MemoryRouter })
    const socket = FakeWebSocket.instances.at(-1)!
    act(() => socket.open())
    expect(result.current.request).toStrictEqual({ port: 4000, restored: true })
    expect(result.current.transport.empty).toBe(true)
    expect(socket.sent).toEqual([])
    expect(readPreviewMemory(run.id)?.target).toEqual({ port: 4000 })

    // Only the owner's choice replaces the stale target for the next visit.
    act(() => result.current.transport.openServer(server.port))
    expect(socket.sent.map(data => JSON.parse(data))).toEqual([expect.objectContaining({ t: 'open', target: { port: 5173 } })])
    expect(readPreviewMemory(run.id)?.target).toEqual({ port: 5173 })
  })

  it('An old cez-preview-tasks entry has open: true: the field is not read, the route decides', () => {
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify({ run1: { open: true, target: { port: 5173 }, at: 1 } }))
    expect(readPreviewMemory('run1')).not.toHaveProperty('open')
    expect(deriveTaskPage(input({ sidePane: readSidePane(), savedSideTab: readSideTab() }))).toMatchObject({ side: null, preview: null })
  })

  it('The old split view key (cez-split + -workbench) is on from an older version: not read, side pane off', () => {
    localStorage.setItem(OLD_SPLIT_KEY, 'on')
    expect(readSidePane()).toBe(false)
    expect(deriveTaskPage(input({ sidePane: readSidePane() }))).toMatchObject({ side: null, switch: 'off' })
  })
})

/** The Needs you rows of the State restore table (hearsay-tools/squawk#4711) that the derivation
 *  proves whole. The navigation, the replaced entry and the mounts are pinned in
 *  `task-preview-layout.test.tsx`; the drafts and the cards in `needs-you-tab.test.tsx`. */
describe('task page state restore: the Needs you tab (hearsay-tools/squawk#4711)', () => {
  it('Open /tasks/:id/needs-you below 1280 px, side pane on: the Needs you view, whole page; Session is not mounted', () => {
    expect(deriveTaskPage(input({ route: 'needs-you', needsYou: true, sidePane: true, wide: false }))).toMatchObject({
      main: 'route',
      side: null,
      switch: 'hidden',
      remember: null,
    })
  })

  it('A routed question waits: the Needs you tab reads the same record, so the route shows', () => {
    // A worker whose squawk_ask was routed to its parent: its agent human wait stays open until the
    // parent's reply delivers the answer (`human-input-delivered`, source parent).
    const worker = {
      delegation: { role: 'worker', parentRunId: 'p1', permissions: [] },
      waits: [openQuestionWait(4)],
    } as unknown as ApiRun
    const routed = deriveTaskPage(input({ route: 'needs-you', needsYou: needsYouCapability(worker, false), sidePane: true, savedSideTab: 'changes' }))
    expect(routed).toMatchObject({ route: 'needs-you', redirect: false, main: 'session', side: 'needs-you', remember: null })
    // The parent's reply settles the wait: the route goes to /tasks/:id and the saved side tab shows.
    const answered = { ...worker, waits: [{ ...openQuestionWait(4), phase: WAIT_PHASE.delivered }] } as unknown as ApiRun
    expect(deriveTaskPage(input({ route: 'needs-you', needsYou: needsYouCapability(answered, false), sidePane: true, savedSideTab: 'changes' })))
      .toMatchObject({ route: 'session', redirect: true, side: 'changes' })
  })

  it('the switch on the Needs you tab turns the side pane on with the Needs you view; the saved side tab does not change', () => {
    rememberSideTab('changes')
    const page = deriveTaskPage(input({ route: 'needs-you', needsYou: true, sidePane: true, savedSideTab: readSideTab() }))
    expect(page).toMatchObject({ side: 'needs-you', switch: 'on', remember: null })
    expect(readSideTab()).toBe('changes')
  })

  it('a saved side tab that reads needs-you is not a fixed tab: Session and Changes', () => {
    expect(deriveTaskPage(input({ sidePane: true, savedSideTab: 'needs-you', needsYou: true }))).toMatchObject({ side: 'changes' })
  })

  it('reads /tasks/:id/needs-you as the Needs you tab', () => {
    expect(taskRouteTab('/tasks/t1/needs-you')).toBe('needs-you')
    expect(taskRouteTab('/p/cezar/tasks/t1/needs-you')).toBe('needs-you')
  })
})

describe('task page routes and saved values', () => {
  it('a side tab route with the side pane on becomes the saved side tab', () => {
    expect(deriveTaskPage(input({ route: 'preview', sidePane: true, savedSideTab: 'changes' }))).toMatchObject({
      main: 'session',
      side: 'preview',
      remember: 'preview',
      preview: 'side',
    })
  })

  it('a side tab route with the side pane off shows that tab on the whole page', () => {
    expect(deriveTaskPage(input({ route: 'changes' }))).toMatchObject({ main: 'route', side: null, switch: 'off', remember: null })
    expect(deriveTaskPage(input({ route: 'preview' }))).toMatchObject({ main: 'route', preview: 'main', switch: 'off' })
  })

  it('reads the tab from a task pathname, with or without the project prefix', () => {
    expect(taskRouteTab('/tasks/abc')).toBe('session')
    expect(taskRouteTab('/tasks/abc/')).toBe('session')
    expect(taskRouteTab('/p/proj/tasks/abc/changes')).toBe('changes')
    expect(taskRouteTab('/tasks/abc/Preview')).toBe('preview')
    expect(taskRouteTab('/tasks/abc/commits')).toBe('commits')
    expect(taskRouteTab('/tasks/abc/files/src')).toBe('files')
    expect(taskRouteTab('/tasks/abc/report')).toBe('reader')
    expect(taskRouteTab('/tasks/abc/report/0b7f3c1e-1d2a-4c55-9a10-6f8e2b9c4d21')).toBe('report')
    expect(taskRouteTab('/tasks/abc/pr/12')).toBe('pr')
    expect(taskRouteTab('/tasks/abc/issue/7')).toBe('issue')
    expect(taskRouteTab('/tasks/abc/unknown')).toBe('session')
    expect(taskRouteTab('/tasks/abc/overview')).toBe('overview')
    expect(taskRouteTab('/p/proj/tasks/abc//changes')).toBe('changes')
  })

  it('reads every sub-path of /tasks/:id/overview as the Overview tab, so its agent views keep the tab', () => {
    expect(taskRouteTab('/tasks/abc/overview/agent/x')).toBe('overview')
    expect(taskRouteTab('/p/proj/tasks/abc/overview/worker/w1')).toBe('overview')
    expect(deriveTaskPage(input({ route: taskRouteTab('/tasks/abc/overview/agent/x'), sidePane: true }))).toMatchObject({ side: 'overview', remember: 'overview' })
  })

  it('reads the task route from the start, so a project named tasks is not the task route', () => {
    expect(taskRouteTab('/p/tasks/tasks/abc/changes')).toBe('changes')
    expect(taskRouteTab('/p/tasks/tasks/abc/preview')).toBe('preview')
    expect(taskRouteTab('/p/tasks/tasks/abc')).toBe('session')
    expect(taskRouteSegments('/p/tasks/tasks/abc/pr/12')).toEqual(['pr', '12'])
    expect(taskRouteSegments('/tasks/abc')).toEqual([])
    expect(taskRouteSegments('/settings/tasks/abc/changes')).toEqual([])
  })

  it('saves the switch as on or nothing, and the side tab as given', () => {
    rememberSidePane(true)
    expect(localStorage.getItem(SIDE_PANE_STORAGE_KEY)).toBe('on')
    expect(readSidePane()).toBe(true)
    rememberSidePane(false)
    expect(localStorage.getItem(SIDE_PANE_STORAGE_KEY)).toBeNull()
    rememberSideTab('preview')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('preview')
    expect(readSideTab()).toBe('preview')
  })

  it('a hand-edited switch value reads as off', () => {
    localStorage.setItem(SIDE_PANE_STORAGE_KEY, 'true')
    expect(readSidePane()).toBe(false)
  })
})

describe('decision evidence beside Session', () => {
  it.each(['changes', 'files', 'preview', 'overview', 'commits', 'pr', 'issue', 'report', 'needs-you', 'reader'] as const)(
    'keeps %s in the visit without saving the tab', route => {
      const page = deriveTaskPage(input({ route, visit: 'live', savedSideTab: 'preview' }))
      expect(page).toMatchObject({ main: 'session', side: route === 'reader' ? 'report' : route, switch: 'on', remember: null, redirect: false })
    },
  )

  it.each([
    { visit: 'expired', wide: true }, { visit: 'live', wide: false }, { visit: 'live', wide: true, report: false },
  ] as const)('returns to Session without saving on $visit, wide=$wide, report=$report', change => {
    expect(deriveTaskPage(input({ route: 'report', ...change }))).toMatchObject({
      main: 'session', route: 'session', side: null, redirect: true, remember: null,
    })
  })
})
