import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { projectAddress, runAddress, type RunAddress } from '@/api/run-address'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError } from '@/api/client-core'
import { createQueryClient } from '@/api/query-client'
import type { RunRecord, RunSummary } from '@open-mercato/cezar-api-client'

const api = vi.hoisted(() => ({
  archiveRun: vi.fn(),
}))
vi.mock('@/api/client', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/api/client')>()), ...api }))
const toastMock = vi.hoisted(() => vi.fn())
vi.mock('@/components/ui/toaster', () => ({ toast: toastMock }))

import { archivedToastMessage, undoArchive, useSidebarArchive } from '@/components/sidebar-archive'

const record = (over: Partial<RunRecord> = {}) => ({ id: 'a', title: 'Fix the thing', workflow: 'w', task: 't', status: RUN_STATUS.done, createdAt: '2026-01-01T00:00:00Z', tokensUsed: 0, archived: false, steps: [], ...over }) as unknown as RunSummary

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset().mockResolvedValue({})
  toastMock.mockReset()
})
afterEach(() => vi.restoreAllMocks())

describe('archivedToastMessage', () => {
  it('names one row, counts several', () => {
    expect(archivedToastMessage({ title: 'X' })).toBe('Archived "X"')
    expect(archivedToastMessage({ count: 1 })).toBe('Archived 1 task')
    expect(archivedToastMessage({ count: 4 })).toBe('Archived 4 tasks')
  })

  it('truncates a long title to 60 characters with an ellipsis', () => {
    const long = 'x'.repeat(100)
    expect(archivedToastMessage({ title: long })).toBe(`Archived "${'x'.repeat(59)}…"`)
    expect(archivedToastMessage({ title: 'y'.repeat(60) })).toBe(`Archived "${'y'.repeat(60)}"`)
  })
})

describe('undoArchive', () => {
  const archived = (id: string) => ({ id, title: `Task ${id}`, receipt: `receipt-${id}` })
  const stale = (reason: string) => new ApiError(409, reason, { code: 'stale_result' })

  it('takes back each archive by its receipt, on the host that owns the task', async () => {
    const address = { projectId: 'proj', hostId: 'lab' }
    expect(await undoArchive(address, [archived('a'), archived('b')])).toBe(true)
    expect(api.archiveRun.mock.calls).toEqual(['a', 'b'].map(id => [runAddress(id, address), false, { receipt: `receipt-${id}` }]))
    expect(toastMock).not.toHaveBeenCalled()
  })

  it('names each task that was archived again later, and offers no new Undo for it', async () => {
    api.archiveRun.mockImplementation(async ({ runId: id }: RunAddress) => {
      if (id !== 'b') throw stale('The task was archived again later.')
      return {}
    })
    expect(await undoArchive({ projectId: 'proj' }, ['a', 'b', 'c'].map(archived), vi.fn())).toBe(false)
    expect(toastMock.mock.calls).toEqual([['Task a: The task was archived again later.\nTask c: The task was archived again later.', { tone: 'danger' }]])
  })

  it('offers Undo again only for the tasks that a new press can still bring back', async () => {
    api.archiveRun.mockImplementation(async ({ runId: id }: RunAddress) => {
      throw id === 'a' ? stale('The task is not archived any more.') : new Error('No connection')
    })
    const again = vi.fn()
    await undoArchive({ projectId: 'proj' }, ['a', 'b', 'c'].map(archived), again)
    expect(toastMock).toHaveBeenCalledTimes(1)
    expect(toastMock.mock.calls[0]![0]).toBe('Task a: The task is not archived any more.\nTask b: No connection')
    toastMock.mock.calls[0]![1].action.onAction()
    expect(again).toHaveBeenCalledWith([archived('b'), archived('c')])
  })
})

describe('useSidebarArchive', () => {
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={createQueryClient()}>{children}</QueryClientProvider>

  it('archives one row in its own project and offers Undo bound to that project', async () => {
    const { result, rerender } = renderHook(({ project }: { project: string }) => useSidebarArchive(projectAddress({ projectId: project })), { wrapper, initialProps: { project: 'p1' } })
    api.archiveRun.mockResolvedValue({ archiveReceipt: { id: 'receipt-1', pinned: true } })
    act(() => { void result.current.archiveOne(record({ id: 'r1', pinned: true, resultId: 'finish-1' })) })
    await waitFor(() => expect(toastMock).toHaveBeenCalledTimes(1))
    expect(api.archiveRun).toHaveBeenCalledWith(runAddress('r1', { projectId: 'p1' }), true, { expectedResult: 'id:finish-1' })
    expect(toastMock.mock.calls[0]![0]).toBe('Archived "Fix the thing"')
    // The user navigates to another project before pressing Undo (Review Focus 5).
    rerender({ project: 'p2' })
    api.archiveRun.mockClear()
    await act(async () => { toastMock.mock.calls[0]![1].action.onAction() })
    // bound: hang guard; the mock resolves on the next microtask
    await waitFor(() => expect(api.archiveRun).toHaveBeenCalledWith(runAddress('r1', { projectId: 'p1' }), false, { receipt: 'receipt-1' }))
  })

  it('surfaces a failed archive as a danger toast', async () => {
    api.archiveRun.mockRejectedValue(new Error('Nope'))
    const { result } = renderHook(() => useSidebarArchive(projectAddress({ projectId: 'p1' })), { wrapper })
    act(() => { void result.current.archiveOne(record()) })
    await waitFor(() => expect(toastMock).toHaveBeenCalledWith('Fix the thing: Nope', { tone: 'danger' }))
  })
})

describe('useSidebarArchive guards and focus (#780)', () => {
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={createQueryClient()}>{children}</QueryClientProvider>

  it('a repeat while in flight follows the first request to its real outcome', async () => {
    let reject!: (error: Error) => void
    api.archiveRun.mockImplementation(() => new Promise((_r, j) => { reject = j }))
    const { result } = renderHook(() => useSidebarArchive(projectAddress({ projectId: 'p1' })), { wrapper })
    let first!: Promise<boolean>
    let second!: Promise<boolean>
    act(() => { first = result.current.archiveOne(record({ id: 'r1' })); second = result.current.archiveOne(record({ id: 'r1' })) })
    await act(async () => reject(new Error('Nope')))
    await expect(first).resolves.toBe(false)
    await expect(second).resolves.toBe(false)
    expect(api.archiveRun).toHaveBeenCalledTimes(1)
  })

  it('ignores a repeat click on a row whose archive is still in flight', async () => {
    let resolve!: (value: unknown) => void
    api.archiveRun.mockImplementation(() => new Promise((r) => { resolve = r }))
    const { result } = renderHook(() => useSidebarArchive(projectAddress({ projectId: 'p1' })), { wrapper })
    act(() => { void result.current.archiveOne(record({ id: 'r1' })); void result.current.archiveOne(record({ id: 'r1' })) })
    await act(async () => resolve({}))
    await waitFor(() => expect(toastMock).toHaveBeenCalledTimes(1))
    expect(api.archiveRun).toHaveBeenCalledTimes(1)
    // Settled: the same row may be archived again (after an Undo, say).
    api.archiveRun.mockResolvedValue({})
    act(() => { void result.current.archiveOne(record({ id: 'r1' })) })
    // bound: hang guard; the mock resolves on the next microtask
    await waitFor(() => expect(api.archiveRun).toHaveBeenCalledTimes(2))
  })

  function mountBucket(ids: string[]) {
    const list = document.createElement('div')
    list.innerHTML = `<div data-slot="quick-list-bucket">${ids
      .map((id) => `<div data-slot="task-row" data-run-id="${id}"><a href="#${id}">${id}</a><button data-action="archive-run">x</button></div>`)
      .join('')}</div>`
    document.body.append(list)
    const row = (id: string) => list.querySelector<HTMLElement>(`[data-run-id="${id}"]`)!
    return { list, row, link: (id: string) => row(id).querySelector('a')!, button: (id: string) => row(id).querySelector('button')! }
  }

  async function archiveAndRemove(ui: ReturnType<typeof mountBucket>, id: string) {
    const { result } = renderHook(() => useSidebarArchive(projectAddress({ projectId: 'p1' })), { wrapper })
    ui.button(id).focus()
    act(() => { void result.current.archiveOne(record({ id })) })
    await waitFor(() => expect(toastMock).toHaveBeenCalled())
    // The SSE removes the row a moment after the request answers.
    act(() => ui.row(id).remove())
  }

  afterEach(() => { document.body.innerHTML = '' })

  it('moves focus to the next row, else the previous one, after the focused row leaves', async () => {
    const ui = mountBucket(['a', 'b', 'c'])
    await archiveAndRemove(ui, 'b')
    await waitFor(() => expect(document.activeElement).toBe(ui.link('c')))
    toastMock.mockClear()
    ui.button('c').focus()
    await archiveAndRemove(ui, 'c')
    await waitFor(() => expect(document.activeElement).toBe(ui.link('a')))
  })

  it('falls back to the list container when the group emptied', async () => {
    const ui = mountBucket(['only'])
    await archiveAndRemove(ui, 'only')
    await waitFor(() => expect(document.activeElement).toBe(ui.list))
  })

  it('leaves focus alone when the user already moved it', async () => {
    const ui = mountBucket(['a', 'b'])
    const elsewhere = document.createElement('input')
    document.body.append(elsewhere)
    const { result } = renderHook(() => useSidebarArchive(projectAddress({ projectId: 'p1' })), { wrapper })
    ui.button('a').focus()
    act(() => { void result.current.archiveOne(record({ id: 'a' })) })
    elsewhere.focus()
    await waitFor(() => expect(toastMock).toHaveBeenCalled())
    // Observers hear a mutation in the order they were created: the hook's own observer is
    // registered when the toast is offered, so this one runs after it has acted on the removal.
    const delivered = new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => { observer.disconnect(); resolve() })
      observer.observe(document.body, { childList: true, subtree: true })
    })
    act(() => ui.row('a').remove())
    await delivered
    expect(document.activeElement).toBe(elsewhere)
  })
})
