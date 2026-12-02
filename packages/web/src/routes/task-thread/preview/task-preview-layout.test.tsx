import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { makeHumanWait } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useContext, useEffect, useLayoutEffect } from 'react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SessionLayoutOwnerContext } from '@/components/shell-contexts'

const state = vi.hoisted(() => ({
  preview: true,
  runLoading: false,
  agentLive: false,
  agentReads: [] as Array<string | undefined>,
  runs: {} as Record<string, Record<string, unknown>>,
  requests: [] as unknown[],
  paneMounts: [] as string[],
  reveals: [] as string[],
}))

vi.mock('@/api/queries', () => ({
  useRun: (id: string) => ({ data: state.runLoading ? undefined : state.runs[id] ?? { id, worktreePath: '/w', previewServers: [] } }),
  useHealth: () => ({ data: { capabilities: { preview: state.preview } } }),
}))

vi.mock('../report-source', () => ({ useReportSource: (runId: string, artifactId?: string, knownSource?: string) => ({ data: artifactId ? knownSource ?? runId : undefined, isPending: false, isError: false, error: null }) }))

vi.mock('./use-preview-server-states', () => ({ usePreviewServerStates: () => new Map() }))
vi.mock('./use-agent-page-live', () => ({
  useAgentPageLive: (id: string | undefined) => {
    state.agentReads.push(id)
    return state.agentLive
  },
}))

vi.mock('./preview-pane', () => ({
  PreviewPane: ({ run, onClose, onTarget, request }: { run: { id: string }; onClose: () => void; onTarget?: (target: unknown) => void; request?: unknown }) => {
    state.requests.push(request)
    useEffect(() => void state.paneMounts.push(run.id), [])
    return (
      <>
        <button type="button" onClick={onClose}>pane</button>
        <button type="button" onClick={() => onTarget?.({ url: 'http://localhost:3000/docs' })}>show url</button>
      </>
    )
  },
}))

import { ReportCardSourcesContext } from '../report-selection'

vi.mock('../review-strip', () => ({
  ReviewStrip: ({ run }: { run: { id: string } }) => <section data-slot="review-strip">review strip for {run.id}</section>,
}))

vi.mock('../../task-git/task-changes', () => ({
  ChangesPane: ({ run, revealRef }: { run: { id: string }; revealRef?: { current: ((path: string) => boolean) | null } }) => {
    useEffect(() => {
      if (!revealRef) return
      revealRef.current = (path) => {
        state.reveals.push(path)
        return path === 'src/a.ts'
      }
      return () => { revealRef.current = null }
    }, [revealRef])
    return <p>changes pane for {run.id}</p>
  },
}))

vi.mock('../../task-git/report-reader', () => ({ ReportReader: ({ runId, onBack }: {runId: string; onBack: () => void}) => <button onClick={onBack}>report for {runId}</button> }))

import { TaskPreviewLayout } from './task-preview-layout'
import { usePreviewPane, useSplitWorkbench } from './preview-state'
import { PANE_WIDTH_STORAGE_KEY, PREVIEW_MEMORY_STORAGE_KEY, readPreviewMemory, readSplitWorkbench, rememberPreview, rememberSplitWorkbench } from './preview-memory'

afterEach(() => {
  cleanup()
  localStorage.clear()
  vi.unstubAllGlobals()
})

/** Below 1180 px the dock query fails: the pane takes the main area. */
function setDocked(docked: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('min-width: 1180px') ? docked : false,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }))
}

const mounts = vi.fn()

function Tab({ name }: { name: string }) {
  const pane = usePreviewPane()
  const workbench = useSplitWorkbench()
  const navigate = useNavigate()
  const sources = useContext(ReportCardSourcesContext)
  useLayoutEffect(() => sources?.register('11111111-1111-4111-8111-111111111111', 'worker'), [sources])
  useEffect(() => mounts(), [])
  return (
    <div>
      <span data-testid="tab">{name}</span>
      <button onClick={() => navigate('?report=11111111-1111-4111-8111-111111111111&card=message')}>Read report</button>
      {pane ? <button type="button" onClick={() => pane.openPane({})}>toggle</button> : <span>no pane</span>}
      {pane ? <button type="button" onClick={() => pane.openPane({ port: 5173 })}>open 5173</button> : null}
      {pane ? <span data-testid="removed">{String(pane.worktreeRemoved)}</span> : null}
      {pane ? <span data-testid="open">{String(pane.open)}</span> : null}
      {pane ? <span data-testid="agent">{String(pane.agentLive)}</span> : null}
      <button type="button" onClick={() => navigate('/tasks/r2')}>other task</button>
      <button type="button" onClick={() => navigate('/tasks/r1/report?artifact=a1')}>open report</button>
      <button type="button" onClick={() => navigate('/tasks/r1/files?artifact=a1', { replace: true })}>open files</button>
      <button type="button" onClick={() => navigate('/tasks/r1/changes')}>open changes</button>
      {workbench ? <span data-testid="split">{`${String(workbench.available)}:${String(workbench.showing)}`}</span> : null}
      {workbench ? <button type="button" onClick={() => workbench.setOn(!workbench.showing)}>split toggle</button> : null}
      {workbench ? <button type="button" onClick={(event) => { event.currentTarget.dataset.revealed = String(workbench.revealChange('/w/src/a.ts')) }}>reveal a</button> : null}
      {workbench ? <button type="button" onClick={(event) => { event.currentTarget.dataset.revealed = String(workbench.revealChange('docs/other.md')) }}>reveal other</button> : null}
    </div>
  )
}

function renderAt(path: string, setOwner?: (active: boolean) => void) {
  const routes = (
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/tasks/:id" element={<TaskPreviewLayout />}>
          <Route index element={<Tab name="session" />} />
          <Route path="changes" element={<Tab name="changes" />} />
          <Route path="files" element={<Tab name="files" />} />
          <Route path="commits" element={<Tab name="commits" />} />
          <Route path="report" element={<Tab name="report" />} />
        </Route>
        <Route path="/p/:projectId/tasks/:id" element={<TaskPreviewLayout />}>
          <Route index element={<Tab name="session" />} />
          <Route path="changes" element={<Tab name="changes" />} />
          <Route path="files" element={<Tab name="files" />} />
          <Route path="commits" element={<Tab name="commits" />} />
          <Route path="report" element={<Tab name="report" />} />
        </Route>
      </Routes>
    </MemoryRouter>
  )
  return render(setOwner ? <SessionLayoutOwnerContext.Provider value={setOwner}>{routes}</SessionLayoutOwnerContext.Provider> : routes)
}

describe('TaskPreviewLayout', () => {
  beforeEach(() => {
    state.runLoading = false
    state.runs = {}
    state.agentLive = false
    state.agentReads = []
    state.requests = []
    state.paneMounts = []
    mounts.mockClear()
  })

  it.each([
    ['no worktree path', { worktreePath: undefined }, true],
    ['a reclaimed worktree', { worktreeReclaimedAt: '2026-10-02T12:00:00.000Z' }, true],
    ['a destroyed worker whose worktree is gone', { delegation: { role: 'worker', destroy: { phase: 'complete', remaining: [] } } }, true],
    ['a worker mid-destroy', { delegation: { role: 'worker', destroy: { phase: 'cleaning', remaining: ['worktree', 'branch'] } } }, false],
    ['a live worktree', {}, false],
  ])('tells the cards the worktree is removed for %s', (_name, patch, removed) => {
    state.preview = true
    state.runs.r1 = { id: 'r1', worktreePath: '/w', previewServers: [], ...patch }
    renderAt('/tasks/r1')
    expect(screen.getByTestId('removed').textContent).toBe(String(removed))
  })

  it('keeps the task usable while run data loads and shows no preview before the run exists', () => {
    state.preview = true
    state.runLoading = true
    renderAt('/tasks/r1')
    expect(screen.getByTestId('tab').textContent).toBe('session')
    expect(screen.getByTestId('removed').textContent).toBe('false')
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }))
    expect(screen.getByTestId('open').textContent).toBe('true')
    expect(document.querySelector('[data-slot="preview-pane"]')).toBeNull()
    expect(screen.queryByRole('separator')).toBeNull()
  })

  it('updates the agent availability in the provider when the task rerenders', () => {
    state.preview = true
    renderAt('/tasks/r1')
    expect(screen.getByTestId('agent').textContent).toBe('false')
    state.agentLive = true
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }))
    expect(screen.getByTestId('agent').textContent).toBe('true')
    state.agentLive = false
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }))
    expect(screen.getByTestId('agent').textContent).toBe('false')
  })

  it('another task keeps the tab mounted and starts with the pane closed', async () => {
    state.preview = true
    renderAt('/tasks/r1')
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }))
    expect(screen.getByTestId('open').textContent).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'other task' }))
    expect(screen.getByTestId('open').textContent).toBe('false')
    expect(mounts).toHaveBeenCalledTimes(1)
  })

  it.each(['/tasks/r1', '/tasks/r1/changes', '/tasks/r1/files'])('offers the pane to %s', path => {
    state.preview = true
    renderAt(path)
    expect(screen.getByRole('button', { name: 'toggle' })).toBeTruthy()
  })

  it('docks the pane next to whichever tab opened it', async () => {
    state.preview = true
    renderAt('/tasks/r1/changes')
    expect(document.querySelector('[data-slot="preview-pane"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'toggle' }))
    fireEvent.click(await screen.findByRole('button', { name: 'pane' }))
    expect(screen.getByTestId('tab').textContent).toBe('changes')
    expect(document.querySelector('[data-slot="preview-pane"]')).toBeNull()
  })

  it('offers nothing with the feature off', () => {
    state.preview = false
    renderAt('/tasks/r1')
    expect(screen.getByText('no pane')).toBeTruthy()
    // Off, the task view never reads its events for the agent's page.
    expect(state.agentReads).toEqual([])
  })

  it("tells the toggle whether the agent's page is live (hearsay-tools/cezarion#784)", () => {
    state.preview = true
    state.agentLive = true
    renderAt('/tasks/r1/files')
    expect(screen.getByTestId('agent').textContent).toBe('true')
    expect(state.agentReads).toContain('r1')
  })

  it('keeps a closed split available for reports with live preview off', () => {
    state.preview = false
    renderAt('/tasks/r1')
    expect(screen.getByTestId('tab').textContent).toBe('session')
    expect(document.querySelector('[data-slot="task-split"]')?.getAttribute('data-pane')).toBe('closed')
    expect(document.querySelector('[data-slot="task-main"]')).toBeTruthy()
  })

  it('toggles data-session-layout directly on task-layout and task-split across route changes and releases shell ownership', () => {
    state.preview = false
    const setOwner = vi.fn()
    const view = renderAt('/tasks/r1', setOwner)
    const layout = document.querySelector('[data-slot="task-layout"]')!
    const split = document.querySelector('[data-slot="task-split"]')!
    expect(layout.hasAttribute('data-session-layout')).toBe(true)
    expect(split.hasAttribute('data-session-layout')).toBe(true)
    expect(setOwner).toHaveBeenLastCalledWith(true)

    fireEvent.click(screen.getByRole('button', { name: 'open report' }))
    expect(screen.getByTestId('tab').textContent).toBe('report')
    expect(layout.hasAttribute('data-session-layout')).toBe(false)
    expect(split.hasAttribute('data-session-layout')).toBe(false)
    expect(setOwner).toHaveBeenLastCalledWith(false)

    fireEvent.click(screen.getByRole('button', { name: 'open files' }))
    expect(screen.getByTestId('tab').textContent).toBe('files')
    expect(layout.hasAttribute('data-session-layout')).toBe(false)
    expect(split.hasAttribute('data-session-layout')).toBe(false)

    fireEvent.click(screen.getByRole('button', { name: 'open changes' }))
    expect(screen.getByTestId('tab').textContent).toBe('changes')
    expect(layout.hasAttribute('data-session-layout')).toBe(false)
    expect(split.hasAttribute('data-session-layout')).toBe(false)

    view.unmount()
    expect(setOwner).toHaveBeenLastCalledWith(false)
  })

  it.each(['/p/demo/TASKS/r1', '/p/demo/tasks/r1//'])('sets data-session-layout on %s to match React Router', (path) => {
    state.preview = false
    const setOwner = vi.fn()
    renderAt(path, setOwner)
    expect(screen.getByTestId('tab').textContent).toBe('session')
    expect(document.querySelector('[data-slot="task-layout"]')?.hasAttribute('data-session-layout')).toBe(true)
    expect(document.querySelector('[data-slot="task-split"]')?.hasAttribute('data-session-layout')).toBe(true)
    expect(setOwner).toHaveBeenLastCalledWith(true)
  })

  it('avoids :has([data-route="task-thread"]) in session and preview stylesheets so WebKit cannot stall scroll invalidation', () => {
    const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '')
    const previewCss = stripComments(readFileSync(resolve(import.meta.dirname, 'preview.css'), 'utf8'))
    const sessionCss = stripComments(readFileSync(resolve(import.meta.dirname, '../session-layout.css'), 'utf8'))
    expect(previewCss).not.toMatch(/:has\([^)]*task-thread/)
    expect(sessionCss).not.toMatch(/:has\([^)]*task-thread/)
  })

  it('opens reports at shipped defaults without reading live-preview events', async () => {
    state.preview = false
    renderAt('/tasks/r1')
    fireEvent.click(screen.getByText('Read report'))
    expect(await screen.findByText('report for worker')).toBeTruthy()
    expect(state.agentReads).toEqual([])
    expect(document.querySelector('[data-slot="task-split"]')?.getAttribute('data-pane')).toBe('open')
    fireEvent.click(screen.getByText('report for worker'))
    expect(document.querySelector('[data-slot="task-split"]')?.getAttribute('data-pane')).toBe('closed')
    expect(mounts).toHaveBeenCalledTimes(1)
  })

  it('returns to the same live preview mount after closing a report', async () => {
    state.preview = true
    renderAt('/tasks/r1')
    fireEvent.click(screen.getByText('open 5173'))
    await screen.findByRole('button', { name: 'pane' })
    const mountsBefore = [...state.paneMounts]
    fireEvent.click(screen.getByText('Read report'))
    await screen.findByText('report for worker')
    expect(screen.queryByRole('button', { name: 'pane' })).toBeNull()
    fireEvent.click(screen.getByText('report for worker'))
    expect(await screen.findByRole('button', { name: 'pane' })).toBeTruthy()
    expect(state.paneMounts).toEqual(mountsBefore)
    expect(mounts).toHaveBeenCalledTimes(1)
  })

  describe('remembers the pane per task (hearsay-tools/cezarion#2077)', () => {
    const server = { port: 5173, command: 'npm run dev', label: 'web', registeredAt: '2026-10-28T10:00:00.000Z', answeredAtRegistration: true }
    const divider = () => document.querySelector('[data-slot="preview-divider"]')
    const pane = () => document.querySelector<HTMLElement>('[data-slot="preview-pane"]')

    beforeEach(() => {
      state.preview = true
      state.runs.r1 = { id: 'r1', worktreePath: '/w', previewServers: [server] }
    })

    it('reopens the pane on the server it showed, after a reload, without asking to run it', async () => {
      const first = renderAt('/tasks/r1')
      fireEvent.click(screen.getByRole('button', { name: 'open 5173' }))
      await screen.findByRole('button', { name: 'pane' })
      first.unmount()
      state.requests = []
      renderAt('/tasks/r1')
      expect(screen.getByTestId('open').textContent).toBe('true')
      await screen.findByRole('button', { name: 'pane' })
      expect(state.requests.at(-1)).toEqual({ port: 5173, restored: true })
    })

    it('reopens a typed URL the pane reported', async () => {
      const first = renderAt('/tasks/r1')
      fireEvent.click(screen.getByRole('button', { name: 'toggle' }))
      fireEvent.click(await screen.findByRole('button', { name: 'show url' }))
      first.unmount()
      renderAt('/tasks/r1')
      await screen.findByRole('button', { name: 'pane' })
      expect(state.requests.at(-1)).toEqual({ url: 'http://localhost:3000/docs', restored: true })
    })

    it('reopened on the chooser after a close, a reload comes back to the chooser, not the old server', async () => {
      rememberPreview('r1', { open: false, target: { port: 5173 } }, 1)
      const first = renderAt('/tasks/r1')
      fireEvent.click(screen.getByRole('button', { name: 'toggle' }))
      await screen.findByRole('button', { name: 'pane' })
      first.unmount()
      state.requests = []
      renderAt('/tasks/r1')
      await screen.findByRole('button', { name: 'pane' })
      expect(state.requests.at(-1)).toEqual({ restored: true })
    })

    it('asked for the chooser while it shows a server, it keeps that server saved', async () => {
      renderAt('/tasks/r1')
      fireEvent.click(screen.getByRole('button', { name: 'open 5173' }))
      await screen.findByRole('button', { name: 'pane' })
      fireEvent.click(screen.getByRole('button', { name: 'toggle' }))
      expect(readPreviewMemory('r1')).toEqual({ open: true, target: { port: 5173 } })
    })

    it("moving between two tasks with open panes gives the second its own pane, never the first one's target", async () => {
      state.runs.r2 = { id: 'r2', worktreePath: '/w', previewServers: [server] }
      rememberPreview('r2', { open: true }, 1)
      renderAt('/tasks/r1')
      fireEvent.click(screen.getByRole('button', { name: 'open 5173' }))
      await screen.findByRole('button', { name: 'pane' })
      fireEvent.click(screen.getByRole('button', { name: 'other task' }))
      await screen.findByRole('button', { name: 'pane' })
      expect(state.paneMounts).toEqual(['r1', 'r2'])
      expect(state.requests.at(-1)).toEqual({ restored: true })
      expect(readPreviewMemory('r2')).toEqual({ open: true })
    })

    it('stays closed after a reload when the owner closed it', async () => {
      const first = renderAt('/tasks/r1')
      fireEvent.click(screen.getByRole('button', { name: 'open 5173' }))
      fireEvent.click(await screen.findByRole('button', { name: 'pane' }))
      first.unmount()
      renderAt('/tasks/r1')
      expect(screen.getByTestId('open').textContent).toBe('false')
      expect(pane()).toBeNull()
    })

    it("keeps each task's pane apart", async () => {
      rememberPreview('r2', { open: false, target: { agent: true }, percent: 40 }, 1)
      renderAt('/tasks/r1')
      fireEvent.click(screen.getByRole('button', { name: 'open 5173' }))
      await screen.findByRole('button', { name: 'pane' })
      fireEvent.keyDown(divider()!, { key: 'ArrowLeft' })
      fireEvent.click(screen.getByRole('button', { name: 'other task' }))
      expect(screen.getByTestId('open').textContent).toBe('false')
      expect(readPreviewMemory('r2')).toEqual({ open: false, target: { agent: true }, percent: 40 })
      expect(readPreviewMemory('r1')).toEqual({ open: true, target: { port: 5173 }, percent: 60 })
    })

    it('opens a task on its own width, and a task with none on the last width set', async () => {
      localStorage.setItem(PANE_WIDTH_STORAGE_KEY, '44')
      rememberPreview('r1', { open: true, target: { port: 5173 }, percent: 66 }, 1)
      const first = renderAt('/tasks/r1')
      await screen.findByRole('button', { name: 'pane' })
      expect(divider()?.getAttribute('aria-valuenow')).toBe('66')
      first.unmount()
      state.runs.r3 = { id: 'r3', worktreePath: '/w', previewServers: [server] }
      renderAt('/tasks/r3')
      fireEvent.click(screen.getByRole('button', { name: 'toggle' }))
      await screen.findByRole('button', { name: 'pane' })
      expect(divider()?.getAttribute('aria-valuenow')).toBe('44')
    })

    it('clamps a saved width outside the limits', async () => {
      localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify({ r1: { open: true, target: { port: 5173 }, percent: 99, at: 1 } }))
      renderAt('/tasks/r1')
      await screen.findByRole('button', { name: 'pane' })
      expect(divider()?.getAttribute('aria-valuenow')).toBe('75')
    })

    it('on a smaller screen brings the task back first, with the pane one toggle away', async () => {
      setDocked(false)
      rememberPreview('r1', { open: true, target: { port: 5173 } }, 1)
      renderAt('/tasks/r1')
      await screen.findByRole('button', { name: 'pane', hidden: true })
      expect(pane()?.hidden).toBe(true)
      expect(document.querySelector<HTMLElement>('[data-slot="task-main"]')?.hidden).toBe(false)
      fireEvent.click(screen.getByRole('button', { name: 'toggle' }))
      expect(pane()?.hidden).toBe(false)
    })

    it('a chooser opened while the worktree is gone forgets the old server once the worktree is back', async () => {
      state.runs.r1 = { id: 'r1', worktreePath: undefined, previewServers: [server] }
      rememberPreview('r1', { open: true, target: { port: 5173 } }, 1)
      const first = renderAt('/tasks/r1')
      fireEvent.click(screen.getByRole('button', { name: 'toggle' }))
      await screen.findByRole('button', { name: 'pane' })
      first.unmount()
      state.runs.r1 = { id: 'r1', worktreePath: '/w', previewServers: [server] }
      state.requests = []
      renderAt('/tasks/r1')
      await screen.findByRole('button', { name: 'pane' })
      expect(state.requests.at(-1)).toEqual({ restored: true })
    })

    it('does not bring the pane back on a task whose worktree is gone, and keeps what was saved', () => {
      state.runs.r1 = { id: 'r1', worktreePath: undefined, previewServers: [server] }
      rememberPreview('r1', { open: true, target: { port: 5173 } }, 1)
      renderAt('/tasks/r1')
      expect(screen.getByTestId('open').textContent).toBe('false')
      expect(pane()).toBeNull()
      expect(readPreviewMemory('r1')).toEqual({ open: true, target: { port: 5173 } })
    })
  })
})

describe('the review strip (hearsay-tools/squawk#4375)', () => {
  const REVIEW = { id: 'r1', status: RUN_STATUS.review, worktreePath: '/w', previewServers: [], steps: [] }

  beforeEach(() => {
    state.runLoading = false
    state.runs = { r1: { ...REVIEW } }
  })

  it.each(['/tasks/r1', '/tasks/r1/changes', '/tasks/r1/commits', '/tasks/r1/files'])('pins one strip below the tab at %s', async (path) => {
    renderAt(path)
    expect((await screen.findByText('review strip for r1')).closest('[data-slot="task-layout"]')).not.toBeNull()
    expect(document.querySelectorAll('[data-slot="review-strip"]')).toHaveLength(1)
  })

  it('leaves the full-screen report reader alone', async () => {
    renderAt('/tasks/r1/report')
    await screen.findByText('report')
    await act(async () => {})
    expect(document.querySelector('[data-slot="review-strip"]')).toBeNull()
  })

  it('hides while a question waits, even at review', async () => {
    state.runs = { r1: { ...REVIEW, waits: [makeHumanWait()] } }
    renderAt('/tasks/r1/changes')
    await screen.findByText('changes')
    await act(async () => {})
    expect(document.querySelector('[data-slot="review-strip"]')).toBeNull()
  })

  it('unmounts when the run leaves review, and the accept celebration still plays on any tab', async () => {
    const view = renderAt('/tasks/r1/files')
    await screen.findByText('review strip for r1')
    // The celebration loads lazily; it must be mounted while the run still rests at review.
    await act(async () => { await import('../review-panel') })
    state.runs = { r1: { ...REVIEW, status: RUN_STATUS.done } }
    view.rerender(<MemoryRouter initialEntries={['/tasks/r1/files']}>
      <Routes>
        <Route path="/tasks/:id" element={<TaskPreviewLayout />}>
          <Route path="files" element={<Tab name="files" />} />
        </Route>
      </Routes>
    </MemoryRouter>)
    expect(await screen.findByText('✓ Changes accepted')).toBeTruthy()
    expect(document.querySelector('[data-slot="review-strip"]')).toBeNull()
  })

  it('shows nothing while the run is not at review', async () => {
    state.runs = { r1: { ...REVIEW, status: RUN_STATUS.running } }
    renderAt('/tasks/r1')
    await screen.findByText('session')
    await act(async () => {})
    expect(document.querySelector('[data-slot="review-strip"]')).toBeNull()
  })
})

describe('the split workbench (hearsay-tools/squawk#4375)', () => {
  let width = 1440
  const listeners = new Set<() => void>()
  /** A live viewport: `resize` fires every media query's change listeners, as a browser would. */
  function viewport(px: number) {
    width = px
    vi.stubGlobal('matchMedia', (query: string) => {
      const min = /min-width:\s*(\d+)px/.exec(query)
      const max = /max-width:\s*(\d+)px/.exec(query)
      return {
        get matches() { return (!min || width >= Number(min[1])) && (!max || width <= Number(max[1])) },
        addEventListener: (_: string, listener: () => void) => listeners.add(listener),
        removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
      }
    })
  }
  function resize(px: number) {
    width = px
    act(() => { for (const listener of [...listeners]) listener() })
  }

  beforeEach(() => {
    state.runLoading = false
    state.preview = true
    state.runs = {}
    state.reveals = []
    listeners.clear()
    viewport(1440)
  })

  it('opens Session beside the Changes pane from the saved choice', async () => {
    rememberSplitWorkbench(true)
    renderAt('/tasks/r1')
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    expect(document.querySelector('[data-slot="preview-pane"]')?.getAttribute('data-kind')).toBe('changes')
    expect(screen.getByTestId('split').textContent).toBe('true:true')
  })

  it('on the Changes tab, turning it on moves to Session with the pane open', async () => {
    renderAt('/tasks/r1/changes')
    expect(screen.getByTestId('split').textContent).toBe('true:false')
    fireEvent.click(screen.getByText('split toggle'))
    expect(screen.getByTestId('tab').textContent).toBe('session')
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    expect(readSplitWorkbench()).toBe(true)
  })

  it('shows no pane on the other tabs, and the saved choice stays on', async () => {
    rememberSplitWorkbench(true)
    renderAt('/tasks/r1/files')
    await act(async () => {})
    expect(screen.queryByText(/changes pane/)).toBeNull()
    expect(readSplitWorkbench()).toBe(true)
  })

  it('below 1280 px gives the tabs back and keeps the choice; at 1280 px the pane returns', async () => {
    rememberSplitWorkbench(true)
    viewport(1279)
    renderAt('/tasks/r1')
    await act(async () => {})
    expect(screen.queryByText('changes pane for r1')).toBeNull()
    expect(screen.getByTestId('split').textContent).toBe('false:false')
    expect(readSplitWorkbench()).toBe(true)
    resize(1280)
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
  })

  it('live preview and the Changes pane each close the other', async () => {
    rememberSplitWorkbench(true)
    renderAt('/tasks/r1')
    await screen.findByText('changes pane for r1')
    fireEvent.click(screen.getByText('open 5173'))
    expect(await screen.findByText('pane')).toBeTruthy()
    expect(screen.queryByText('changes pane for r1')).toBeNull()
    expect(readSplitWorkbench()).toBe(false)

    fireEvent.click(screen.getByText('split toggle'))
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    expect(screen.getByTestId('open').textContent).toBe('false')
    expect(screen.queryByText('pane')).toBeNull()
  })

  it('a report replaces the pane until it closes', async () => {
    rememberSplitWorkbench(true)
    renderAt('/tasks/r1')
    await screen.findByText('changes pane for r1')
    fireEvent.click(screen.getByText('Read report'))
    expect(await screen.findByText('report for worker')).toBeTruthy()
    expect(screen.queryByText('changes pane for r1')).toBeNull()
    expect(screen.getByTestId('split').textContent).toBe('true:false')
    fireEvent.click(screen.getByText('report for worker'))
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
  })

  it('reveals a changed file in the pane by its worktree path, and refuses other paths or a closed pane', async () => {
    renderAt('/tasks/r1')
    fireEvent.click(screen.getByText('reveal a'))
    expect(screen.getByText('reveal a').dataset.revealed).toBe('false')
    expect(state.reveals).toEqual([])

    fireEvent.click(screen.getByText('split toggle'))
    await screen.findByText('changes pane for r1')
    fireEvent.click(screen.getByText('reveal a'))
    expect(screen.getByText('reveal a').dataset.revealed).toBe('true')
    fireEvent.click(screen.getByText('reveal other'))
    expect(screen.getByText('reveal other').dataset.revealed).toBe('false')
    expect(state.reveals).toEqual(['src/a.ts', 'docs/other.md'])
  })
})

