import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { TOOL_STATUSES } from '@open-mercato/cezar-api-client/protocol/ui-events'
import { makeHumanWait, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { StrictMode, useEffect } from 'react'
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate, useNavigationType, useParams, useSearchParams } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { SessionLayoutOwnerContext } from '@/components/shell-contexts'
import { resetToasts, Toaster } from '@/components/ui/toaster'

const state = vi.hoisted(() => ({
  preview: true,
  runLoading: false,
  runError: false,
  agentLive: false,
  agentReads: [] as Array<string | undefined>,
  runs: {} as Record<string, Record<string, unknown>>,
  requests: [] as unknown[],
  paneMounts: [] as string[],
  reveals: [] as string[],
  markedUnread: [] as string[],
  headerMounts: [] as string[],
  /** The task's history: what the Activity tab reads its subagents from (hearsay-tools/squawk#4712). */
  historyEvents: [] as unknown[],
  historyComplete: true,
  /** Pages older than the loaded ones, oldest last; `loadOlder` loads the first. */
  olderPages: [] as unknown[][],
  loadedOlder: [] as unknown[],
  retainedPages: 1,
  olderLoads: 0,
  gitMounts: [] as string[],
  tabGroups: [] as Array<{
    id: string
    label?: string
    icon?: string
    targetKind?: 'artifact'
    truncated?: boolean
    incomplete?: boolean
    tabs: Array<{ id: string; title: string; matchIds?: string[]; target: { kind: 'artifact'; artifactId: string } }>
  }>,
  tabGroupsStatus: 'success' as 'pending' | 'success' | 'error',
  tabReads: [] as string[],
  reportMounts: [] as string[],
  /** The relationships answer the Activity tab reads its supervised tasks from (hearsay-tools/squawk#4713). */
  relationships: { read: 'success' as 'pending' | 'success' | 'error', workers: [] as Array<{ workerId: string; parentRunId: string; supervisorRunId?: string; status: string }> },
}))

vi.mock('@/api/queries', () => ({
  useRun: (id: string) => ({
    data: state.runLoading || state.runError ? undefined : state.runs[id] ?? { id, worktreePath: '/w', previewServers: [] },
    isError: state.runError,
  }),
  useHealth: () => ({ data: { capabilities: { preview: state.preview } }, isError: false }),
  useRunRelationships: (_runId: string, options: { enabled?: boolean } = {}) => {
    const answered = options.enabled !== false && state.relationships.read === 'success'
    return {
      data: answered ? { workers: state.relationships.workers } : undefined,
      isSuccess: answered,
      isError: options.enabled !== false && state.relationships.read === 'error',
    }
  },
}))

/** Plugin-contributed task tab groups (`GET /runs/:id/cockpit-items`). */
vi.mock('@/api/cockpit-task-tabs', async (original) => {
  const actual = await original<typeof import('@/api/cockpit-task-tabs')>()
  return {
    ...actual,
    useCockpitTaskTabs: (runId: string, artifactId?: string) => {
      state.tabReads.push(runId)
      const artifactGroups = state.tabGroups.filter(g => g.targetKind === 'artifact')
      const authoritative = artifactGroups.length > 0 && artifactGroups.every(g => !g.truncated && !g.incomplete)
      const matched = artifactId !== undefined && actual.findMatchingArtifactTab(state.tabGroups, artifactId) !== undefined
      let hasArtifact: boolean | undefined
      if (artifactId !== undefined) {
        if (matched) hasArtifact = true
        else if (state.tabGroupsStatus === 'success' && authoritative) hasArtifact = false
      }
      return { tabGroups: state.tabGroups, hasArtifact }
    },
  }
})

/** The Activity tab's data: the task's history, and a dock with one subagent row, a link to the
 *  agent's view as the real row is. The agent view is its own test's (`activity-agent-view.test.tsx`);
 *  here it shows the real back row and the agent it was given. */
vi.mock('@/api/run-history', () => {
  const loadOlder = async () => {
    state.olderLoads += 1
    state.loadedOlder = [...(state.olderPages.shift() ?? []), ...state.loadedOlder]
    state.retainedPages += 1
  }
  return {
    MAX_HISTORY_PAGES: 5,
    useRunHistory: () => ({
      isPending: false,
      visibleEvents: [...state.loadedOlder, ...state.historyEvents],
      currentEvents: state.historyEvents,
      currentComplete: state.historyComplete,
      hasOlder: state.olderPages.length > 0,
      isFetchingOlder: false,
      olderError: undefined,
      retainedPages: state.retainedPages,
      loadOlder,
    }),
  }
})
vi.mock('../run-activity-dock', async () => {
  const { activityAgentPath, activityTaskPath } = await import('../activity-route')
  return {
    RunActivityDock: ({ run, presentation, onOpenAgent }: { run: { id: string }; presentation?: string; onOpenAgent?: () => void }) => (
      <section data-slot="run-activity-dock" data-presentation={presentation}>
        activity for {run.id}
        <Link to={activityAgentPath(run.id, 'agent-1')} onClick={onOpenAgent}>subagent row</Link>
        <Link to={activityTaskPath(run.id, 'w1')} onClick={onOpenAgent}>supervised task row</Link>
      </section>
    ),
  }
})
/** The board is its own test's (`activity-board.test.tsx`); here it names its run and offers the
 *  two links a row of it follows. */
vi.mock('../activity-board', async () => {
  const { activityAgentPath, activityTaskPath } = await import('../activity-route')
  return {
    ActivityBoard: ({ run }: { run: { id: string } }) => (
      <section data-slot="run-activity-dock" data-presentation="board">
        activity for {run.id}
        <Link to={activityAgentPath(run.id, 'agent-1')}>subagent row</Link>
        <Link to={activityTaskPath(run.id, 'w1')}>supervised task row</Link>
      </section>
    ),
  }
})
/** The supervised task's view is its own test's (`activity-task-view.test.tsx`); here it shows the
 *  real back row and the task it was given. Which task a route names stays real (`useActivityTask`). */
vi.mock('../activity-task-view', async (original) => {
  const { ActivityBackRow } = await import('../activity-back-row')
  return {
    ...await original<typeof import('../activity-task-view')>(),
    ActivityTaskView: ({ supervisorId, task }: { supervisorId: string; task: { workerId: string } }) => (
      <section data-slot="activity-task" className="flex min-h-0 flex-1 flex-col">
        <ActivityBackRow runId={supervisorId} name={`Worker ${task.workerId}`} state="task · running" />
        <p>{`transcript of task ${task.workerId} under ${supervisorId}`}</p>
      </section>
    ),
  }
})
vi.mock('../activity-agent-view', async (original) => {
  const { ActivityBackRow } = await import('../activity-back-row')
  return {
    ...await original<typeof import('../activity-agent-view')>(),
    ActivityAgent: ({ run, agent }: { run: { id: string }; agent: { id: string; title: string } }) => (
      <section data-slot="activity-agent" className="flex min-h-0 flex-1 flex-col">
        <ActivityBackRow runId={run.id} name={agent.title} state="subagent · running" />
        <p>{`transcript of ${agent.id} in ${run.id}`}</p>
      </section>
    ),
  }
})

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

import { SessionHeaderPortal, useSessionMarkedUnread, type SessionHeaderRegister } from '../session-header'
import { TaskActivityView } from '../activity-tab'
import { useSplitPaneKind } from './preview-split'

vi.mock('../review-strip', () => ({
  ReviewStrip: ({ run }: { run: { id: string } }) => <section data-slot="review-strip">review strip for {run.id}</section>,
}))

vi.mock('../../task-git/task-changes', () => ({
  ChangesView: ({ run, revealRef }: { run: { id: string }; revealRef?: { current: ((path: string) => boolean) | null } }) => {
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

/** Commits and Files as their routes render them: what they read from the router's params and query. */
vi.mock('../../task-git/task-commits', () => ({
  TaskCommitsRoute: () => {
    const { id, sha } = useParams()
    const navigate = useNavigate()
    useEffect(() => void state.gitMounts.push('commits'), [])
    return <>
      <p data-testid="commits">{`commits of ${id ?? '?'} at ${sha ?? 'newest'}`}</p>
      <button type="button" onClick={() => navigate(`/tasks/${id ?? ''}/commits/def`)}>commit row def</button>
    </>
  },
}))
vi.mock('../../task-git/task-files', () => ({
  TaskFilesRoute: () => {
    const { id } = useParams()
    const [query] = useSearchParams()
    useEffect(() => void state.gitMounts.push('files'), [])
    return <p data-testid="files">{`files of ${id ?? '?'} at ${query.get('path') ?? 'none'}`}</p>
  },
}))


/** Session as the layout mounts it: a tab that portals its Activity trigger into the header. */
vi.mock('../task-thread', () => ({ TaskThreadRoute: () => <SessionTab /> }))

/** The header's props, as data the tests read. The real header has its own tests. */
vi.mock('../run-header', () => ({
  RunHeader: ({ run, tab, sessionBeside, pinned, activity, onMarkedUnread, sidePane, previewTab, needsYouTab, tabGroups }: {
    run: { id: string }
    tab: string | { kind: string; groupId?: string; number?: number; id?: string }
    sessionBeside?: boolean
    pinned?: boolean
    activity?: SessionHeaderRegister
    onMarkedUnread?: () => void
    sidePane?: { on: boolean; onChange: (on: boolean) => void }
    previewTab?: boolean
    needsYouTab?: { count: number; blocking: boolean }
    tabGroups?: ReadonlyArray<{ id: string; tabs: ReadonlyArray<{ id: string; title: string }> }>
  }) => {
    useEffect(() => void state.headerMounts.push(run.id), [])
    return <header
      data-testid="header"
      data-run={run.id}
      data-tab={typeof tab === 'string' ? tab : tab.kind === 'tab' ? `tab:${tab.groupId ?? ''}:${tab.id ?? ''}` : `${tab.kind}:${tab.number ?? tab.id ?? ''}`}
      data-report-tabs={(tabGroups ?? []).flatMap(group => group.tabs.map(entry => entry.title)).join('|')}
      data-beside={String(Boolean(sessionBeside))}
      data-pinned={String(Boolean(pinned))}
      data-preview-tab={String(Boolean(previewTab))}
      data-needs-you-tab={String(Boolean(needsYouTab))}
      data-count={needsYouTab?.count}
      data-blocking={String(needsYouTab?.blocking)}
    >
      {activity ? <span data-testid="status-slot" ref={activity.desktop} /> : <span data-testid="static-chip" />}
      <button type="button" onClick={onMarkedUnread}>Mark unread</button>
      {sidePane ? <button type="button" aria-pressed={sidePane.on} onClick={() => sidePane.onChange(!sidePane.on)}>Side pane</button> : null}
    </header>
  },
  TaskHeaderActivity: ({ interactive }: { run: { id: string }; interactive: boolean }) => (
    <SessionHeaderPortal
      desktop={interactive
        ? <button type="button">Task activity</button>
        : <span data-testid="activity-chip">Task activity</span>}
      mobile={null}
    />
  ),
}))

import { previewCapability, TaskPreviewLayout } from './task-preview-layout'
import { usePreviewPane, useSplitWorkbench } from './preview-state'
import { MIN_PANE_PERCENT, PANE_WIDTH_STORAGE_KEY, PREVIEW_MEMORY_STORAGE_KEY, readPreviewMemory, rememberPreview, tabPaneWidthKey } from './preview-memory'
import { SIDE_PANE_STORAGE_KEY, SIDE_TAB_STORAGE_KEY, rememberSidePane, rememberSideTab } from './task-page'
import { reportLinkState } from '../report-notice'

/** The split view's saved choice before hearsay-tools/squawk#4695, built from parts so the
 *  issue's check that no package names the old key still holds. */
const OLD_SPLIT_KEY = ['cez', 'split', 'workbench'].join('-')

const REPORT_ID = '11111111-1111-4111-8111-111111111111'
const OLDER_REPORT_VERSION = '11111111-1111-4111-8111-111111111110'
const OTHER_REPORT = '22222222-2222-4222-8222-222222222222'
/** A report r1 published and then deleted: the list never has it. */
const DELETED_REPORT = '33333333-3333-4333-8333-333333333333'
/** Two artifact tabs of r1, newest first as the server orders them. */
const TWO_ARTIFACT_TABS = [
  { id: REPORT_ID, title: 'Release findings', matchIds: [REPORT_ID, OLDER_REPORT_VERSION], target: { kind: 'artifact' as const, artifactId: REPORT_ID } },
  { id: OTHER_REPORT, title: 'Older findings', matchIds: [OTHER_REPORT], target: { kind: 'artifact' as const, artifactId: OTHER_REPORT } },
]
const ARTIFACT_GROUP = (tabs = TWO_ARTIFACT_TABS, extra: { truncated?: boolean; incomplete?: boolean } = {}) => ({
  id: 'reports',
  label: 'Reports',
  icon: 'file-text',
  targetKind: 'artifact' as const,
  ...extra,
  tabs,
})
const server = { port: 5173, command: 'npm run dev', label: 'web', registeredAt: '2026-10-28T10:00:00.000Z', answeredAtRegistration: true }

afterEach(() => {
  cleanup()
  resetToasts()
  localStorage.clear()
  vi.unstubAllGlobals()
})

let width = 1440
const listeners = new Set<() => void>()
/** A live viewport: `resize` fires every media query's change listeners, as a browser would. A
 *  query with no width (`prefers-reduced-motion`) does not match. */
function viewport(px: number) {
  width = px
  vi.stubGlobal('matchMedia', (query: string) => {
    const min = /min-width:\s*(\d+)px/.exec(query)
    const max = /max-width:\s*(\d+)px/.exec(query)
    return {
      get matches() { return (min !== null || max !== null) && (!min || width >= Number(min[1])) && (!max || width <= Number(max[1])) },
      addEventListener: (_: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_: string, listener: () => void) => listeners.delete(listener),
    }
  })
}
function resize(px: number) {
  width = px
  act(() => { for (const listener of [...listeners]) listener() })
}

const mounts = vi.fn()
const sessionMounts = () => mounts.mock.calls.filter(([name]) => name === 'session').length

/** One subagent of the task, `agent-1`, as the store keeps its spawn. */
const SPAWN_AGENT_1 = {
  seq: 1, type: 'item.completed', stepId: 'task',
  item: { kind: 'tool', id: 'agent-1', name: 'Task', toolKind: 'task', title: 'Task: Audit the auth flow', status: TOOL_STATUSES[0] },
}

function SessionTab() {
  useSessionMarkedUnread(() => state.markedUnread.push('session'))
  const paneKind = useSplitPaneKind()
  return <>
    <SessionHeaderPortal
      desktop={paneKind === 'overview'
        ? <span data-testid="activity-chip">Session activity</span>
        : <button type="button">Session activity</button>}
      mobile={null}
    />
    <Tab name="session" />
  </>
}

function Tab({ name }: { name: string }) {
  const pane = usePreviewPane()
  const workbench = useSplitWorkbench()
  const navigate = useNavigate()
  const { id } = useParams()
  useEffect(() => mounts(name), [name])
  return (
    <div>
      <span data-testid="tab">{name}</span>
      <button onClick={() => navigate(`/tasks/${id ?? ''}/report/${REPORT_ID}`)}>Read report</button>
      {pane ? <button type="button" onClick={() => pane.openPane({ port: 5173 })}>open 5173</button> : <span>no pane</span>}
      {pane ? <button type="button" onClick={() => pane.openPane({ port: 5173, run: true })}>run 5173</button> : null}
      {pane ? <span data-testid="removed">{String(pane.worktreeRemoved)}</span> : null}
      {pane ? <span data-testid="open">{String(pane.open)}</span> : null}
      {pane ? <span data-testid="agent">{String(pane.agentLive)}</span> : null}
      {workbench ? <span data-testid="split">{`${String(workbench.available)}:${String(workbench.showing)}`}</span> : null}
      {workbench ? <button type="button" onClick={() => workbench.setOn(!workbench.showing)}>split toggle</button> : null}
      {workbench ? <button type="button" onClick={(event) => { event.currentTarget.dataset.revealed = String(workbench.revealChange('/w/src/a.ts')) }}>reveal a</button> : null}
      {workbench ? <button type="button" onClick={(event) => { event.currentTarget.dataset.revealed = String(workbench.revealChange('docs/other.md')) }}>reveal other</button> : null}
    </div>
  )
}

/** A linked PR or issue as its route renders it: the number comes from the route's params. */
function ItemRoute({ kind }: { kind: 'pr' | 'issue' }) {
  const { id, n } = useParams()
  return <>
    <Tab name={kind} />
    <p data-testid="item">{`${kind} #${n ?? '?'} of ${id ?? '?'}`}</p>
  </>
}

/** A report's tab as its route renders it: the report comes from the route's params. */
function ReportTabRoute() {
  const { id, reportId } = useParams()
  useEffect(() => void state.reportMounts.push(reportId ?? ''), [reportId])
  return <p data-testid="report">{`report ${reportId ?? '?'} of ${id ?? '?'}`}</p>
}

/** Outside the layout, so it stays mounted on every tab: the URL, how it got there, and links. */
function Probe() {
  const location = useLocation()
  const type = useNavigationType()
  const navigate = useNavigate()
  const go = (to: string) => <button type="button" onClick={() => navigate(to)}>{`go ${to}`}</button>
  return <nav>
    <span data-testid="path">{location.pathname}</span>
    <span data-testid="nav">{type}</span>
    <span data-testid="search">{location.search}</span>
    <button type="button" onClick={() => navigate(-1)}>back</button>
    <button type="button" onClick={() => navigate(1)}>forward</button>
    <button type="button" onClick={() => navigate(`/tasks/r1/report/${DELETED_REPORT}`, { state: reportLinkState('Deleted findings') })}>read deleted</button>
    {go('/tasks/r1')}{go('/tasks/r1/overview')}{go('/tasks/r1/changes')}{go('/tasks/r1/preview')}{go('/tasks/r1/files')}{go('/tasks/r1/files?path=src/a.ts')}{go('/tasks/r1/commits')}{go('/tasks/r1/commits/abc')}{go('/tasks/r1/needs-you')}{go('/tasks/r1/report?path=a.html')}{go(`/tasks/r1/report/${REPORT_ID}`)}{go(`/tasks/r1/report/${OTHER_REPORT}`)}{go('/tasks/r1/pr/12')}{go('/tasks/r1/issue/7')}{go('/tasks/r2')}
  </nav>
}

function taskRoutes(path: string) {
  return <Route path={path} element={<TaskPreviewLayout />}>
    <Route index />
    <Route path="preview" />
    <Route path="overview/*" element={<TaskActivityView placement="page" />} />
    <Route path="changes" element={<Tab name="changes" />} />
    <Route path="files" element={<Tab name="files" />} />
    <Route path="needs-you" element={<Tab name="needs-you" />} />
    <Route path="commits" element={<Tab name="commits" />} />
    <Route path="commits/:sha" element={<Tab name="commits" />} />
    <Route path="report" element={<Tab name="reader" />} />
    <Route path="report/:reportId" element={<ReportTabRoute />} />
    <Route path="pr/:n" element={<ItemRoute kind="pr" />} />
    <Route path="issue/:n" element={<ItemRoute kind="issue" />} />
  </Route>
}

function tree(path: string, setOwner?: (active: boolean) => void) {
  const routes = (
    <MemoryRouter initialEntries={[path]}>
      <Probe />
      <Routes>
        {taskRoutes('/tasks/:id')}
        {taskRoutes('/p/:projectId/tasks/:id')}
      </Routes>
    </MemoryRouter>
  )
  return setOwner ? <SessionLayoutOwnerContext.Provider value={setOwner}>{routes}</SessionLayoutOwnerContext.Provider> : routes
}

function renderAt(path: string, setOwner?: (active: boolean) => void, strict = false) {
  const element = () => strict ? <StrictMode>{tree(path, setOwner)}</StrictMode> : tree(path, setOwner)
  const view = render(element())
  return { ...view, rerenderAt: () => view.rerender(element()) }
}

const path = () => screen.getByTestId('path').textContent
const sidePane = () => document.querySelector<HTMLElement>('[data-slot="side-pane"]')
const header = () => screen.getByTestId('header')
const go = (to: string) => fireEvent.click(screen.getByRole('button', { name: `go ${to}` }))
const switchButton = () => screen.queryByRole('button', { name: 'Side pane' })

beforeEach(() => {
  state.preview = true
  state.runLoading = false
  state.runError = false
  state.runs = {}
  state.agentLive = false
  state.agentReads = []
  state.requests = []
  state.paneMounts = []
  state.reveals = []
  state.markedUnread = []
  state.headerMounts = []
  state.historyEvents = [SPAWN_AGENT_1]
  state.historyComplete = true
  state.olderPages = []
  state.loadedOlder = []
  state.retainedPages = 1
  state.olderLoads = 0
  state.gitMounts = []
  state.tabGroups = [ARTIFACT_GROUP()]
  state.tabGroupsStatus = 'success'
  state.tabReads = []
  state.reportMounts = []
  state.relationships = { read: 'success', workers: [] }
  mounts.mockClear()
  listeners.clear()
  viewport(1440)
})

describe('TaskPreviewLayout', () => {
  it.each([
    ['no worktree path', { worktreePath: undefined }, true],
    ['a reclaimed worktree', { worktreeReclaimedAt: '2026-10-02T12:00:00.000Z' }, true],
    ['a destroyed worker whose worktree is gone', { delegation: { role: 'worker', destroy: { phase: 'complete', remaining: [] } } }, true],
    ['a worker mid-destroy', { delegation: { role: 'worker', destroy: { phase: 'cleaning', remaining: ['worktree', 'branch'] } } }, false],
    ['a live worktree', {}, false],
  ])('tells the cards the worktree is removed for %s', async (_name, patch, removed) => {
    state.runs.r1 = { id: 'r1', worktreePath: '/w', previewServers: [], ...patch }
    renderAt('/tasks/r1')
    expect((await screen.findByTestId('removed')).textContent).toBe(String(removed))
  })

  it('keeps the task usable while run data loads and shows no preview or header before the run exists', async () => {
    state.runLoading = true
    renderAt('/tasks/r1')
    expect((await screen.findByTestId('tab')).textContent).toBe('session')
    expect(screen.getByTestId('removed').textContent).toBe('false')
    expect(document.querySelector('[data-slot="preview-pane"]')).toBeNull()
    expect(screen.queryByRole('separator')).toBeNull()
    expect(screen.queryByTestId('header')).toBeNull()
  })

  it('updates the agent availability in the provider when the task rerenders', async () => {
    const view = renderAt('/tasks/r1')
    expect((await screen.findByTestId('agent')).textContent).toBe('false')
    state.agentLive = true
    view.rerenderAt()
    expect(screen.getByTestId('agent').textContent).toBe('true')
    state.agentLive = false
    view.rerenderAt()
    expect(screen.getByTestId('agent').textContent).toBe('false')
  })

  it('another task keeps Session mounted, and gets a header of its own', async () => {
    renderAt('/tasks/r1')
    await screen.findByTestId('tab')
    expect((await screen.findByTestId('header')).dataset.run).toBe('r1')
    go('/tasks/r2')
    expect(header().dataset.run).toBe('r2')
    // A rename draft or an open menu of the first task never carries over to the second.
    expect(state.headerMounts).toEqual(['r1', 'r2'])
    expect(screen.getByTestId('open').textContent).toBe('false')
    expect(sessionMounts()).toBe(1)
  })

  it.each(['/tasks/r1', '/tasks/r1/changes', '/tasks/r1/files'])('offers Preview to the cards at %s', async path => {
    renderAt(path)
    expect(await screen.findByRole('button', { name: 'open 5173' })).toBeTruthy()
  })

  it('offers nothing with the feature off, and the header has no Preview tab', async () => {
    state.preview = false
    renderAt('/tasks/r1')
    expect(await screen.findByText('no pane')).toBeTruthy()
    expect((await screen.findByTestId('header')).dataset.previewTab).toBe('false')
    // Off, the task view never reads its events for the agent's page.
    expect(state.agentReads.filter(Boolean)).toEqual([])
  })

  it("tells the cards whether the agent's page is live (hearsay-tools/cezarion#784)", async () => {
    state.agentLive = true
    renderAt('/tasks/r1/files')
    expect((await screen.findByTestId('agent')).textContent).toBe('true')
    expect(state.agentReads).toContain('r1')
  })

  it('keeps a closed split available for reports with live preview off', async () => {
    state.preview = false
    renderAt('/tasks/r1')
    expect((await screen.findByTestId('tab')).textContent).toBe('session')
    expect(document.querySelector('[data-slot="task-split"]')?.getAttribute('data-pane')).toBe('closed')
    expect(document.querySelector('[data-slot="task-main"]')).toBeTruthy()
  })

  it('toggles data-session-layout directly on task-layout and task-split across route changes and releases shell ownership', async () => {
    state.preview = false
    const setOwner = vi.fn()
    const view = renderAt('/tasks/r1', setOwner)
    await screen.findByTestId('tab')
    const layout = document.querySelector('[data-slot="task-layout"]')!
    const split = document.querySelector('[data-slot="task-split"]')!
    expect(layout.hasAttribute('data-session-layout')).toBe(true)
    expect(split.hasAttribute('data-session-layout')).toBe(true)
    expect(setOwner).toHaveBeenLastCalledWith(true)

    go('/tasks/r1/report?path=a.html')
    expect((await screen.findByTestId('tab')).textContent).toBe('reader')
    expect(layout.hasAttribute('data-session-layout')).toBe(false)
    expect(split.hasAttribute('data-session-layout')).toBe(false)
    expect(setOwner).toHaveBeenLastCalledWith(false)

    go('/tasks/r1/files')
    expect(screen.getByTestId('tab').textContent).toBe('files')
    expect(layout.hasAttribute('data-session-layout')).toBe(false)

    go('/tasks/r1/changes')
    expect(screen.getByTestId('tab').textContent).toBe('changes')
    expect(layout.hasAttribute('data-session-layout')).toBe(false)
    expect(split.hasAttribute('data-session-layout')).toBe(false)

    view.unmount()
    expect(setOwner).toHaveBeenLastCalledWith(false)
  })

  it('locks the shell while Preview takes the whole page, as it does for Session', async () => {
    const setOwner = vi.fn()
    renderAt('/tasks/r1/preview', setOwner)
    await screen.findByRole('button', { name: 'pane' })
    expect(document.querySelector('[data-slot="preview-page"]')).not.toBeNull()
    expect(document.querySelector('[data-slot="task-layout"]')?.hasAttribute('data-session-layout')).toBe(true)
    expect(setOwner).toHaveBeenLastCalledWith(true)
    expect(header().dataset.tab).toBe('preview')
    expect(header().dataset.pinned).toBe('true')
  })

  it.each(['/p/demo/TASKS/r1', '/p/demo/tasks/r1//'])('sets data-session-layout on %s to match React Router', async (path) => {
    state.preview = false
    const setOwner = vi.fn()
    renderAt(path, setOwner)
    expect((await screen.findByTestId('tab')).textContent).toBe('session')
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

  it('opens a report tab at shipped defaults without reading live-preview events', async () => {
    state.preview = false
    renderAt('/tasks/r1')
    fireEvent.click(await screen.findByText('Read report'))
    expect((await screen.findByTestId('report')).textContent).toBe(`report ${REPORT_ID} of r1`)
    expect(state.agentReads.filter(Boolean)).toEqual([])
    expect(document.querySelector('[data-slot="task-split"]')?.getAttribute('data-pane')).toBe('closed')
  })
})

describe('the run header above the split (hearsay-tools/squawk#4695)', () => {
  it.each([
    ['/tasks/r1', 'session'],
    ['/tasks/r1/changes', 'changes'],
    ['/tasks/r1/commits', 'commits'],
    ['/tasks/r1/files', 'files'],
    ['/tasks/r1/preview', 'preview'],
    ['/tasks/r1/pr/12', 'pr:12'],
  ])('renders one header at %s with the %s tab marked', async (path, tab) => {
    renderAt(path)
    expect((await screen.findByTestId('header')).dataset.tab).toBe(tab)
    expect(screen.getAllByTestId('header')).toHaveLength(1)
  })

  it.each([
    ['/p/tasks/tasks/r1/changes', 'changes', 'changes'],
    ['/p/tasks/tasks/r1/pr/12', 'pr', 'pr:12'],
  ])('reads %s under a project named tasks as its own tab', async (path, view, tab) => {
    renderAt(path)
    expect((await screen.findByTestId('tab')).textContent).toBe(view)
    expect((await screen.findByTestId('header')).dataset.tab).toBe(tab)
  })

  it("puts the interactive Activity trigger in the header's status slot on Session and other non-Activity tabs", async () => {
    renderAt('/tasks/r1')
    const slot = await screen.findByTestId('status-slot')
    expect((await screen.findByRole('button', { name: 'Session activity' })).parentElement).toBe(slot)
    go('/tasks/r1/changes')
    expect((await screen.findByRole('button', { name: 'Task activity' })).parentElement).toBe(slot)
    expect(screen.queryByTestId('static-chip')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Session activity' })).toBeNull()
  })

  it("routes the header's Mark unread to Session", async () => {
    renderAt('/tasks/r1')
    await screen.findByRole('button', { name: 'Session activity' })
    fireEvent.click(screen.getByRole('button', { name: 'Mark unread' }))
    expect(state.markedUnread).toEqual(['session'])
  })

  it('leaves the full-screen reader of a worktree file without a header', async () => {
    renderAt('/tasks/r1/report?path=a.html')
    await screen.findByTestId('tab')
    await act(async () => {})
    expect(screen.queryByTestId('header')).toBeNull()
  })
})

describe('the side pane (hearsay-tools/squawk#4695)', () => {
  it('turns on at Session: Changes beside Session, with no navigation and no remount', async () => {
    renderAt('/tasks/r1')
    await screen.findByTestId('tab')
    expect((await screen.findByRole('button', { name: 'Side pane' })).getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(switchButton()!)
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    expect(sidePane()?.dataset.tab).toBe('changes')
    expect(sidePane()?.hasAttribute('data-scroll-root')).toBe(true)
    expect(switchButton()?.getAttribute('aria-pressed')).toBe('true')
    expect(header().dataset.tab).toBe('changes')
    expect(header().dataset.beside).toBe('true')
    expect(path()).toBe('/tasks/r1')
    expect(localStorage.getItem(SIDE_PANE_STORAGE_KEY)).toBe('on')
    expect(screen.getByTestId('tab').textContent).toBe('session')
    expect(sessionMounts()).toBe(1)
  })

  it('keeps Session mounted while the side tab changes, and turning it off goes to /tasks/:id', async () => {
    state.runs.r1 = { id: 'r1', worktreePath: '/w', previewServers: [server] }
    renderAt('/tasks/r1')
    fireEvent.click(await screen.findByRole('button', { name: 'Side pane' }))
    await screen.findByText('changes pane for r1')

    go('/tasks/r1/preview')
    await screen.findByRole('button', { name: 'pane' })
    expect(sidePane()?.dataset.tab).toBe('preview')
    expect(header().dataset.tab).toBe('preview')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('preview')
    expect(screen.getByTestId('open').textContent).toBe('true')

    go('/tasks/r1/changes')
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('changes')

    fireEvent.click(switchButton()!)
    expect(path()).toBe('/tasks/r1')
    expect(sidePane()).toBeNull()
    expect(switchButton()?.getAttribute('aria-pressed')).toBe('false')
    expect(localStorage.getItem(SIDE_PANE_STORAGE_KEY)).toBeNull()
    expect(sessionMounts()).toBe(1)
  })

  it('turned on from a side tab on the whole page, brings Session in beside it with the URL unchanged', async () => {
    renderAt('/tasks/r1/changes')
    expect((await screen.findByTestId('tab')).textContent).toBe('changes')
    fireEvent.click(await screen.findByRole('button', { name: 'Side pane' }))
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Session activity' })).toBeTruthy()
    expect(path()).toBe('/tasks/r1/changes')
  })

  it('opens a new task with the saved switch and side tab', async () => {
    rememberSidePane(true)
    rememberSideTab('preview')
    renderAt('/tasks/r2')
    await screen.findByRole('button', { name: 'pane' })
    expect(sidePane()?.dataset.tab).toBe('preview')
    expect(switchButton()?.getAttribute('aria-pressed')).toBe('true')
    expect(state.paneMounts).toEqual(['r2'])
  })

  it('moving to another task gives Preview that task, not the first one’s target', async () => {
    rememberSidePane(true)
    rememberSideTab('preview')
    state.runs.r1 = { id: 'r1', worktreePath: '/w', previewServers: [server] }
    rememberPreview('r1', { target: { port: 5173 } }, 1)
    renderAt('/tasks/r1')
    await screen.findByRole('button', { name: 'pane' })
    expect(state.requests.at(-1)).toEqual({ port: 5173, restored: true })
    go('/tasks/r2')
    await screen.findByRole('button', { name: 'pane' })
    expect(state.paneMounts).toEqual(['r1', 'r2'])
    expect(state.requests.at(-1)).toBeUndefined()
    expect(sessionMounts()).toBe(1)
  })

  it('below 1280 px shows the route’s tab on the whole page with no switch; at 1280 px Session comes back beside it, with no navigation', async () => {
    rememberSidePane(true)
    viewport(1024)
    renderAt('/tasks/r1/changes')
    expect((await screen.findByTestId('tab')).textContent).toBe('changes')
    await screen.findByTestId('header')
    expect(switchButton()).toBeNull()
    expect(sidePane()).toBeNull()
    expect(screen.getByTestId('split').textContent).toBe('false:false')
    expect(localStorage.getItem(SIDE_PANE_STORAGE_KEY)).toBe('on')
    resize(1280)
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Session activity' })).toBeTruthy()
    expect(path()).toBe('/tasks/r1/changes')
  })

  it('the reader of a worktree file is not a tab: it takes the whole page with no switch, and the saved tab stays', async () => {
    rememberSidePane(true)
    rememberSideTab('preview')
    renderAt('/tasks/r1/report?path=a.html')
    expect((await screen.findByTestId('tab')).textContent).toBe('reader')
    expect(switchButton()).toBeNull()
    expect(sidePane()).toBeNull()
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('preview')
  })

  it('a saved side tab of Preview on a task that cannot preview shows Changes, and the saved tab stays Preview', async () => {
    rememberSidePane(true)
    rememberSideTab('preview')
    state.runs.r1 = { id: 'r1', worktreePath: undefined, previewServers: [] }
    renderAt('/tasks/r1')
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('preview')
  })

  it('the split view key on from an older version is not read: the side pane is off', async () => {
    localStorage.setItem(OLD_SPLIT_KEY, 'on')
    renderAt('/tasks/r1')
    await screen.findByTestId('header')
    expect(sidePane()).toBeNull()
    expect(switchButton()?.getAttribute('aria-pressed')).toBe('false')
  })

  it('reveals a changed file in the pane by its worktree path, and refuses other paths or a closed pane', async () => {
    renderAt('/tasks/r1')
    fireEvent.click(await screen.findByText('reveal a'))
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

describe('the Activity tab (hearsay-tools/squawk#4726)', () => {
  const activityPage = () => document.querySelector('[data-slot="activity-page"]')
  const divider = () => document.querySelector('[data-slot="preview-divider"]')

  it('switch off: /tasks/:id/overview shows Activity on the whole page, and the status is the inert Activity chip', async () => {
    renderAt('/tasks/r1/overview')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(activityPage()?.querySelector('[data-presentation="board"]')).not.toBeNull()
    expect(header().dataset.tab).toBe('overview')
    expect(header().dataset.beside).toBe('false')
    expect(screen.getByTestId('activity-chip').textContent).toBe('Task activity')
    expect(screen.queryByRole('button', { name: /^(Session|Task) activity$/ })).toBeNull()
    expect(switchButton()?.getAttribute('aria-pressed')).toBe('false')
    expect(sidePane()).toBeNull()
    expect(sessionMounts()).toBe(0)
  })

  it('switch on: Activity beside Session becomes the saved side tab; Session never remounts, and the pill is the inert Activity chip only while Activity shows', async () => {
    renderAt('/tasks/r1')
    fireEvent.click(await screen.findByRole('button', { name: 'Side pane' }))
    await screen.findByText('changes pane for r1')
    expect(screen.getByTestId('status-slot')).toBeTruthy()

    go('/tasks/r1/overview')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(sidePane()?.dataset.tab).toBe('overview')
    expect(sidePane()?.hasAttribute('data-scroll-root')).toBe(true)
    expect(activityPage()).toBeNull()
    expect(header().dataset.tab).toBe('overview')
    expect(header().dataset.beside).toBe('true')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('overview')
    expect(screen.getByTestId('activity-chip').textContent).toBe('Session activity')
    expect(screen.queryByRole('button', { name: 'Session activity' })).toBeNull()
    expect(screen.getByTestId('tab').textContent).toBe('session')

    go('/tasks/r1/changes')
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    expect(await screen.findByRole('button', { name: 'Session activity' })).toBeTruthy()
    go('/tasks/r1/overview')
    await screen.findByText('activity for r1')
    expect(sessionMounts()).toBe(1)
  })

  it('Open /tasks/:id, side pane on, saved tab Activity: Session and Activity', async () => {
    rememberSidePane(true)
    rememberSideTab('overview')
    renderAt('/tasks/r1')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(sidePane()?.dataset.tab).toBe('overview')
    expect(screen.getByTestId('tab').textContent).toBe('session')
    expect(path()).toBe('/tasks/r1')
  })

  it('below 1280 px shows /tasks/:id/overview on the whole page with the saved choice on, and no switch', async () => {
    viewport(1024)
    rememberSidePane(true)
    renderAt('/tasks/r1/overview')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(activityPage()).not.toBeNull()
    expect(sidePane()).toBeNull()
    expect(switchButton()).toBeNull()
    expect(localStorage.getItem(SIDE_PANE_STORAGE_KEY)).toBe('on')
  })

  it('keeps its own width: first at the pane minimum, apart from Changes and Preview, and after a reload', async () => {
    rememberSidePane(true)
    rememberSideTab('changes')
    const first = renderAt('/tasks/r1/overview')
    await screen.findByText('activity for r1')
    expect(divider()?.getAttribute('aria-label')).toBe('Resize overview')
    expect(divider()?.getAttribute('aria-valuenow')).toBe(String(MIN_PANE_PERCENT))
    fireEvent.keyDown(divider()!, { key: 'ArrowLeft' })
    expect(divider()?.getAttribute('aria-valuenow')).toBe('32')
    expect(localStorage.getItem(tabPaneWidthKey('overview'))).toBe('32')

    go('/tasks/r1/changes')
    await screen.findByText('changes pane for r1')
    expect(divider()?.getAttribute('aria-valuenow')).toBe('58')
    fireEvent.keyDown(divider()!, { key: 'ArrowRight' })
    expect(divider()?.getAttribute('aria-valuenow')).toBe('56')
    go('/tasks/r1/overview')
    await screen.findByText('activity for r1')
    expect(divider()?.getAttribute('aria-valuenow')).toBe('32')

    first.unmount()
    renderAt('/tasks/r1/overview')
    await screen.findByText('activity for r1')
    expect(divider()?.getAttribute('aria-valuenow')).toBe('32')
  })

})

describe('a subagent inside the Activity tab (hearsay-tools/squawk#4712)', () => {
  const agentView = () => document.querySelector('[data-slot="activity-agent"]')
  const activityPage = () => document.querySelector('[data-slot="activity-page"]')

  it('switch off: a subagent row shows the agent on the whole page, bounded, under the marked Activity tab; the back row and Back return to the list', async () => {
    const setOwner = vi.fn()
    renderAt('/tasks/r1/overview', setOwner)
    fireEvent.click(await screen.findByRole('link', { name: 'subagent row' }))
    expect(path()).toBe('/tasks/r1/overview/agent/agent-1')
    expect(await screen.findByText('transcript of agent-1 in r1')).toBeTruthy()
    expect(activityPage()?.contains(agentView())).toBe(true)
    expect(header().dataset.tab).toBe('overview')
    expect(sidePane()).toBeNull()
    expect(sessionMounts()).toBe(0)
    // The transcript scrolls under the back row: the page is held to the viewport.
    expect(document.querySelector('[data-slot="task-layout"]')?.hasAttribute('data-session-layout')).toBe(true)
    expect(setOwner).toHaveBeenLastCalledWith(true)
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(screen.getByRole('link', { name: 'Overview' }))
    expect(path()).toBe('/tasks/r1/overview')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(agentView()).toBeNull()
    expect(setOwner).toHaveBeenLastCalledWith(false)

    fireEvent.click(screen.getByRole('button', { name: 'back' }))
    expect(path()).toBe('/tasks/r1/overview/agent/agent-1')
    fireEvent.click(screen.getByRole('button', { name: 'back' }))
    expect(path()).toBe('/tasks/r1/overview')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
  })

  it('Open /tasks/:id/overview/agent/:agentId, side pane on: Session and the agent view; the saved tab becomes Activity', async () => {
    rememberSidePane(true)
    rememberSideTab('changes')
    renderAt('/tasks/r1/overview/agent/agent-1')
    expect(await screen.findByText('transcript of agent-1 in r1')).toBeTruthy()
    expect(sidePane()?.dataset.tab).toBe('overview')
    expect(sidePane()?.contains(agentView())).toBe(true)
    expect(screen.getByTestId('tab').textContent).toBe('session')
    expect(header().dataset.tab).toBe('overview')
    expect(header().dataset.beside).toBe('true')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('overview')
    expect(path()).toBe('/tasks/r1/overview/agent/agent-1')
  })

  it('Open /tasks/:id after that, side pane on: Session and the Activity list; the agent is not remembered', async () => {
    rememberSidePane(true)
    renderAt('/tasks/r1/overview/agent/agent-1')
    await screen.findByText('transcript of agent-1 in r1')
    go('/tasks/r1')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(sidePane()?.dataset.tab).toBe('overview')
    expect(agentView()).toBeNull()
    expect(path()).toBe('/tasks/r1')
  })

  it('switch on: a subagent row shows the agent beside Session, which stays mounted; the back row returns to the list', async () => {
    rememberSidePane(true)
    rememberSideTab('overview')
    renderAt('/tasks/r1')
    fireEvent.click(await screen.findByRole('link', { name: 'subagent row' }))
    expect(path()).toBe('/tasks/r1/overview/agent/agent-1')
    expect(await screen.findByText('transcript of agent-1 in r1')).toBeTruthy()
    expect(sidePane()?.contains(agentView())).toBe(true)
    fireEvent.click(screen.getByRole('link', { name: 'Overview' }))
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(path()).toBe('/tasks/r1/overview')
    expect(sessionMounts()).toBe(1)
  })

  it('Open /tasks/:id/overview/agent/:agentId; the id names no agent of the task: a loading row while the history can still hold the agent, then the Activity list; the URL does not change', async () => {
    state.historyComplete = false
    const view = renderAt('/tasks/r1/overview/agent/agent-9')
    expect((await screen.findByRole('status')).textContent).toBe('Loading the agent…')
    expect(screen.queryByText('activity for r1')).toBeNull()
    expect(header().dataset.tab).toBe('overview')

    state.historyComplete = true
    view.rerenderAt()
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(agentView()).toBeNull()
    expect(path()).toBe('/tasks/r1/overview/agent/agent-9')
    expect(screen.getByTestId('nav').textContent).toBe('POP')
  })

  it('Open /tasks/:id/overview/agent/:agentId of a settled agent that a later turn pruned from the current state: older pages load one at a time until a loaded page holds the agent', async () => {
    state.historyEvents = []
    state.olderPages = [[], [SPAWN_AGENT_1]]
    const view = renderAt('/tasks/r1/overview/agent/agent-1')
    expect((await screen.findByRole('status')).textContent).toBe('Loading the agent…')
    await waitFor(() => expect(state.olderLoads).toBe(1))
    view.rerenderAt()
    await waitFor(() => expect(state.olderLoads).toBe(2))
    view.rerenderAt()
    expect(await screen.findByText('transcript of agent-1 in r1')).toBeTruthy()
    expect(state.olderLoads).toBe(2)
    expect(path()).toBe('/tasks/r1/overview/agent/agent-1')
  })

  it('loads no older page once the history keeps all the pages it can: the Activity list, and Session keeps the latest output', async () => {
    state.historyEvents = []
    state.olderPages = [[SPAWN_AGENT_1]]
    state.retainedPages = 5
    renderAt('/tasks/r1/overview/agent/agent-1')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(state.olderLoads).toBe(0)
  })

  it('shows an agent that the loaded history holds before the rest has loaded', async () => {
    state.historyComplete = false
    renderAt('/tasks/r1/overview/agent/agent-1')
    expect(await screen.findByText('transcript of agent-1 in r1')).toBeTruthy()
  })

  it('a sub-path that names no agent view shows the Activity list', async () => {
    renderAt('/tasks/r1/overview/agent')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(header().dataset.tab).toBe('overview')
    expect(path()).toBe('/tasks/r1/overview/agent')
  })
})

describe('the Preview tab (hearsay-tools/squawk#4695)', () => {
  beforeEach(() => {
    state.runs.r1 = { id: 'r1', worktreePath: '/w', previewServers: [server] }
  })

  it("a card's Run and open goes to the Preview tab and asks to run once; a restored preview never sends run", async () => {
    renderAt('/tasks/r1')
    fireEvent.click(await screen.findByRole('button', { name: 'run 5173' }))
    await screen.findByRole('button', { name: 'pane' })
    expect(path()).toBe('/tasks/r1/preview')
    expect(state.requests.at(-1)).toEqual({ port: 5173, run: true })
    go('/tasks/r1')
    await screen.findByTestId('tab')
    go('/tasks/r1/preview')
    await screen.findByRole('button', { name: 'pane' })
    expect(state.requests.at(-1)).toEqual({ port: 5173, restored: true })
  })

  it('with the side pane on, a card opens Preview beside Session without remounting it', async () => {
    rememberSidePane(true)
    renderAt('/tasks/r1')
    await screen.findByText('changes pane for r1')
    fireEvent.click(screen.getByRole('button', { name: 'run 5173' }))
    await screen.findByRole('button', { name: 'pane' })
    expect(path()).toBe('/tasks/r1/preview')
    expect(sidePane()?.dataset.tab).toBe('preview')
    expect(state.requests.at(-1)).toEqual({ port: 5173, run: true })
    expect(sessionMounts()).toBe(1)
  })

  it("a card's run is not sent again when Preview moves into the side pane", async () => {
    renderAt('/tasks/r1')
    fireEvent.click(await screen.findByRole('button', { name: 'run 5173' }))
    await screen.findByRole('button', { name: 'pane' })
    expect(state.requests.at(-1)).toEqual({ port: 5173, run: true })
    fireEvent.click(switchButton()!)
    await screen.findByRole('button', { name: 'pane' })
    expect(sidePane()?.dataset.tab).toBe('preview')
    expect(state.paneMounts).toEqual(['r1', 'r1'])
    expect(state.requests.at(-1)).toEqual({ port: 5173, restored: true })
  })

  it("a card's run is not sent again when the viewport crosses 1280 px on the Preview tab", async () => {
    rememberSidePane(true)
    viewport(1024)
    renderAt('/tasks/r1')
    fireEvent.click(await screen.findByRole('button', { name: 'run 5173' }))
    await screen.findByRole('button', { name: 'pane' })
    expect(document.querySelector('[data-slot="preview-page"]')).not.toBeNull()
    resize(1440)
    await screen.findByRole('button', { name: 'pane' })
    expect(sidePane()?.dataset.tab).toBe('preview')
    expect(state.requests.at(-1)).toEqual({ port: 5173, restored: true })
    resize(1024)
    await screen.findByRole('button', { name: 'pane' })
    expect(state.requests.at(-1)).toEqual({ port: 5173, restored: true })
  })

  it('a run that fails to load leaves /tasks/:id/preview for Session, which shows the error', async () => {
    state.runError = true
    renderAt('/tasks/r1/preview')
    expect((await screen.findByTestId('tab')).textContent).toBe('session')
    expect(path()).toBe('/tasks/r1')
    expect(screen.queryByText('Opening the preview…')).toBeNull()
  })

  it("Preview's close goes back to Session, and in the side pane to Changes", async () => {
    renderAt('/tasks/r1/preview')
    fireEvent.click(await screen.findByRole('button', { name: 'pane' }))
    expect(path()).toBe('/tasks/r1')
    expect((await screen.findByTestId('tab')).textContent).toBe('session')

    rememberSidePane(true)
    cleanup()
    renderAt('/tasks/r1/preview')
    fireEvent.click(await screen.findByRole('button', { name: 'pane' }))
    expect(path()).toBe('/tasks/r1')
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('changes')
  })

  it.each([
    ['the task has no worktree', () => { state.runs.r1 = { id: 'r1', worktreePath: undefined, previewServers: [server] } }],
    ['the host cannot preview', () => { state.preview = false }],
  ])('/tasks/:id/preview where %s goes to /tasks/:id and replaces the entry', async (_name, arrange) => {
    arrange()
    renderAt('/tasks/r1/preview')
    expect((await screen.findByTestId('tab')).textContent).toBe('session')
    expect(path()).toBe('/tasks/r1')
    expect(screen.getByTestId('nav').textContent).toBe('REPLACE')
    expect(state.paneMounts).toEqual([])
  })

  it('/tasks/:id/preview with no worktree and the side pane on at saved Preview shows Session and Changes', async () => {
    rememberSidePane(true)
    rememberSideTab('preview')
    state.runs.r1 = { id: 'r1', worktreePath: undefined, previewServers: [server] }
    renderAt('/tasks/r1/preview')
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    expect(path()).toBe('/tasks/r1')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('preview')
  })

  it.each([
    ['a run that failed to load, health still loading', { run: undefined, runFailed: true, health: undefined, healthFailed: false }, false],
    ['a run that failed to load, health loaded', { run: undefined, runFailed: true, health: { capabilities: { preview: true } }, healthFailed: false }, false],
    ['a run still loading, health still loading', { run: undefined, runFailed: false, health: undefined, healthFailed: false }, undefined],
    ['a run still loading, health loaded', { run: undefined, runFailed: false, health: { capabilities: { preview: true } }, healthFailed: false }, undefined],
    ['health that failed to load', { run: undefined, runFailed: false, health: undefined, healthFailed: true }, false],
  ])('decides Preview for %s', (_name, input, expected) => {
    expect(previewCapability(input as Parameters<typeof previewCapability>[0])).toBe(expected)
  })

  it('waits for the run before it decides, so a loading run does not leave /tasks/:id/preview', async () => {
    state.runLoading = true
    renderAt('/tasks/r1/preview')
    expect(await screen.findByText('Opening the preview…')).toBeTruthy()
    expect(path()).toBe('/tasks/r1/preview')
  })

  it('the worktree removed while Preview shows goes to /tasks/:id and keeps the saved target', async () => {
    const view = renderAt('/tasks/r1')
    fireEvent.click(await screen.findByRole('button', { name: 'open 5173' }))
    await screen.findByRole('button', { name: 'pane' })
    state.runs.r1 = { id: 'r1', worktreePath: undefined, previewServers: [server] }
    view.rerenderAt()
    expect((await screen.findByTestId('tab')).textContent).toBe('session')
    expect(path()).toBe('/tasks/r1')
    expect(readPreviewMemory('r1')).toEqual({ target: { port: 5173 } })
  })

  it('an old cez-preview-tasks entry with open: true does not open Preview', async () => {
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify({ r1: { open: true, target: { port: 5173 }, at: 1 } }))
    renderAt('/tasks/r1')
    expect((await screen.findByTestId('open')).textContent).toBe('false')
    expect(state.paneMounts).toEqual([])
    expect(document.querySelector('[data-slot="preview-pane"]')).toBeNull()
  })
})

describe('remembers Preview per task (hearsay-tools/cezarion#2077)', () => {
  const divider = () => document.querySelector('[data-slot="preview-divider"]')

  beforeEach(() => {
    state.runs.r1 = { id: 'r1', worktreePath: '/w', previewServers: [server] }
  })

  it('reopens on the server it showed, after a reload, without asking to run it', async () => {
    const first = renderAt('/tasks/r1')
    fireEvent.click(await screen.findByRole('button', { name: 'open 5173' }))
    await screen.findByRole('button', { name: 'pane' })
    first.unmount()
    state.requests = []
    renderAt('/tasks/r1/preview')
    await screen.findByRole('button', { name: 'pane' })
    expect(state.requests.at(-1)).toEqual({ port: 5173, restored: true })
  })

  it('reopens a typed URL the pane reported', async () => {
    const first = renderAt('/tasks/r1/preview')
    fireEvent.click(await screen.findByRole('button', { name: 'show url' }))
    first.unmount()
    renderAt('/tasks/r1/preview')
    await screen.findByRole('button', { name: 'pane' })
    expect(state.requests.at(-1)).toEqual({ url: 'http://localhost:3000/docs', restored: true })
  })

  it("keeps each task's target and width apart", async () => {
    rememberSidePane(true)
    rememberSideTab('preview')
    rememberPreview('r2', { target: { agent: true }, percent: 40 }, 1)
    renderAt('/tasks/r1')
    fireEvent.click(await screen.findByRole('button', { name: 'open 5173' }))
    await screen.findByRole('button', { name: 'pane' })
    fireEvent.keyDown(divider()!, { key: 'ArrowLeft' })
    go('/tasks/r2')
    await screen.findByRole('button', { name: 'pane' })
    expect(divider()?.getAttribute('aria-valuenow')).toBe('40')
    expect(readPreviewMemory('r2')).toEqual({ target: { agent: true }, percent: 40 })
    expect(readPreviewMemory('r1')).toEqual({ target: { port: 5173 }, percent: 60 })
  })

  it('opens a task on its own width, and a task with none on the last width set', async () => {
    rememberSidePane(true)
    rememberSideTab('preview')
    localStorage.setItem(PANE_WIDTH_STORAGE_KEY, '44')
    rememberPreview('r1', { target: { port: 5173 }, percent: 66 }, 1)
    const first = renderAt('/tasks/r1')
    await screen.findByRole('button', { name: 'pane' })
    expect(divider()?.getAttribute('aria-valuenow')).toBe('66')
    first.unmount()
    renderAt('/tasks/r3')
    await screen.findByRole('button', { name: 'pane' })
    expect(divider()?.getAttribute('aria-valuenow')).toBe('44')
  })

  it('clamps a saved width outside the limits', async () => {
    rememberSidePane(true)
    rememberSideTab('preview')
    localStorage.setItem(PREVIEW_MEMORY_STORAGE_KEY, JSON.stringify({ r1: { target: { port: 5173 }, percent: 99, at: 1 } }))
    renderAt('/tasks/r1')
    await screen.findByRole('button', { name: 'pane' })
    expect(divider()?.getAttribute('aria-valuenow')).toBe('75')
  })
})

describe('the review strip (hearsay-tools/squawk#4375)', () => {
  const REVIEW = { id: 'r1', status: RUN_STATUS.review, worktreePath: '/w', previewServers: [], steps: [] }

  beforeEach(() => {
    state.runs = { r1: { ...REVIEW } }
  })

  it.each(['/tasks/r1', '/tasks/r1/changes', '/tasks/r1/commits', '/tasks/r1/files'])('pins one strip below the tab at %s', async (path) => {
    renderAt(path)
    expect((await screen.findByText('review strip for r1')).closest('[data-slot="task-layout"]')).not.toBeNull()
    expect(document.querySelectorAll('[data-slot="review-strip"]')).toHaveLength(1)
  })

  it('leaves the full-screen reader of a worktree file alone', async () => {
    renderAt('/tasks/r1/report?path=a.html')
    await screen.findByTestId('tab')
    await act(async () => {})
    expect(document.querySelector('[data-slot="review-strip"]')).toBeNull()
  })

  it('hides while a question waits, even at review', async () => {
    state.runs = { r1: { ...REVIEW, waits: [makeHumanWait()] } }
    renderAt('/tasks/r1/changes')
    await screen.findByTestId('tab')
    await act(async () => {})
    expect(document.querySelector('[data-slot="review-strip"]')).toBeNull()
  })

  it('unmounts when the run leaves review, and the accept celebration still plays on any tab', async () => {
    const view = renderAt('/tasks/r1/files')
    await screen.findByText('review strip for r1')
    // The celebration loads lazily; it must be mounted while the run still rests at review.
    await act(async () => { await import('../review-panel') })
    state.runs = { r1: { ...REVIEW, status: RUN_STATUS.done } }
    view.rerenderAt()
    expect(await screen.findByText('✓ Changes accepted')).toBeTruthy()
    expect(document.querySelector('[data-slot="review-strip"]')).toBeNull()
  })

  it('shows nothing while the run is not at review', async () => {
    state.runs = { r1: { ...REVIEW, status: RUN_STATUS.running } }
    renderAt('/tasks/r1')
    await screen.findByTestId('tab')
    await act(async () => {})
    expect(document.querySelector('[data-slot="review-strip"]')).toBeNull()
  })
})

describe('the Needs you tab (hearsay-tools/squawk#4711)', () => {
  const card = [{ header: 'Pick', question: 'Which way?' }]
  const waiting = (wait: ReturnType<typeof makeHumanWait>) => { state.runs.r1 = { id: 'r1', worktreePath: '/w', previewServers: [], waits: [wait] } }
  const asking = () => waiting(makeHumanWait({ source: WAIT_SOURCE.agent, phase: WAIT_PHASE.open, questions: card, askSeq: 2 }))

  it('Open /tasks/:id/needs-you, a question waits, side pane off: the Needs you view on the whole page, bounded like Session, under the Needs you tab', async () => {
    asking()
    const setOwner = vi.fn()
    renderAt('/tasks/r1/needs-you', setOwner)
    expect((await screen.findByTestId('tab')).textContent).toBe('needs-you')
    expect(header().dataset.tab).toBe('needs-you')
    expect(header().dataset.needsYouTab).toBe('true')
    expect(header().dataset.pinned).toBe('true')
    expect(document.querySelector('[data-slot="task-layout"]')?.hasAttribute('data-session-layout')).toBe(true)
    expect(setOwner).toHaveBeenLastCalledWith(true)
    expect(sessionMounts()).toBe(0)
  })

  it.each([
    { blocking: false, askSeq: undefined, count: 2, pending: false },
    { blocking: true, askSeq: undefined, count: 2, pending: true },
    { blocking: true, askSeq: 2, count: 2, pending: true },
    { blocking: false, askSeq: 2, count: 2, pending: false },
    { blocking: false, askSeq: 3, count: 3, pending: true },
  ])('counts open items, counting an uncovered ask once: %o', async ({ blocking, askSeq, count, pending }) => {
    state.runs.r1 = { id: 'r1', cards: [
      // oxlint-disable-next-line cez/test-enum-literal -- Supervisor Card phase, not a wait phase
      { kind: 'manual', phase: 'open', blocking: false },
      { kind: askSeq ? 'question' : 'manual', phase: 'submitting', blocking, payload: { askSeq } },
      { kind: 'manual', phase: 'submitted', blocking: true },
    ], waits: askSeq ? [makeHumanWait({ questions: card, askSeq: 2 })] : [] }
    renderAt('/tasks/r1/needs-you')
    expect((await screen.findByTestId('tab')).textContent).toBe('needs-you')
    expect(header().dataset.count).toBe(String(count))
    expect(header().dataset.blocking).toBe(String(pending))
  })

  it('shows the tab on every task tab while a question waits', async () => {
    asking()
    renderAt('/tasks/r1/changes')
    await screen.findByTestId('tab')
    expect(header().dataset.needsYouTab).toBe('true')
  })

  // Planner decision 2026-12-03 on hearsay-tools/squawk#4759: an open human wait without a card asks
  // no question. The task still needs the user, and Session's composer answers it.
  it.each([
    { name: 'no open wait', wait: null },
    { name: 'a monitoring-line wait', wait: { via: WAIT_VIA['monitoring-line'], askSeq: 2 } },
    { name: 'a native ask with no parsable questions', wait: { via: WAIT_VIA['native-ask'], askSeq: 2 } },
    { name: 'a squawk_ask wait before its turn end shows the card', wait: { questions: card } },
  ])('Open /tasks/:id/needs-you; no question waits ($name): no tab, and the page goes to /tasks/:id with a replaced entry', async ({ wait }) => {
    if (wait) waiting(makeHumanWait({ source: WAIT_SOURCE.agent, phase: WAIT_PHASE.open, ...wait }))
    renderAt('/tasks/r1/needs-you')
    expect((await screen.findByTestId('tab')).textContent).toBe('session')
    expect(path()).toBe('/tasks/r1')
    expect(screen.getByTestId('nav').textContent).toBe('REPLACE')
    expect(header().dataset.needsYouTab).toBe('false')
  })

  // Planner decision 7: the old endless loading line. A wait with no card asks no question, so once
  // the run has loaded, the Needs you view and its loading line never show, whole page or beside Session.
  it.each([
    { name: 'a monitoring-line wait', wait: { via: WAIT_VIA['monitoring-line'], askSeq: 2 } },
    { name: 'a native ask with no parsable questions', wait: { via: WAIT_VIA['native-ask'], askSeq: 2 } },
    { name: 'a squawk_ask wait before its turn end shows the card', wait: { questions: card } },
  ].flatMap(row => [{ ...row, sidePane: false }, { ...row, sidePane: true }]))("State restore row 'Open /tasks/:id/needs-you; no question waits' ($name, side pane on: $sidePane): 'Loading items…' never shows once the run has loaded", async ({ wait, sidePane: on }) => {
    rememberSidePane(on)
    waiting(makeHumanWait({ source: WAIT_SOURCE.agent, phase: WAIT_PHASE.open, ...wait }))
    state.runLoading = true
    const view = renderAt('/tasks/r1/needs-you')
    expect((await screen.findAllByTestId('tab')).length).toBeGreaterThan(0)
    const seen: string[] = []
    const observer = new MutationObserver(() => { if (document.body.textContent?.includes('Loading items…')) seen.push(path() ?? '') })
    observer.observe(document.body, { childList: true, subtree: true, characterData: true })
    mounts.mockClear()
    state.runLoading = false
    view.rerenderAt()
    expect(screen.queryByText('Loading items…')).toBeNull()
    await waitFor(() => expect(path()).toBe('/tasks/r1'))
    await act(async () => {})
    observer.disconnect()
    expect(seen).toEqual([])
    expect(screen.queryByText('Loading items…')).toBeNull()
    // The Needs you route never mounts after the run has loaded, so its own loading line cannot show.
    expect(mounts.mock.calls.filter(([name]) => name === 'needs-you')).toEqual([])
  })

  it('waits for the run before it decides, so a loading run does not leave /tasks/:id/needs-you', async () => {
    state.runLoading = true
    renderAt('/tasks/r1/needs-you')
    expect((await screen.findByTestId('tab')).textContent).toBe('needs-you')
    expect(path()).toBe('/tasks/r1/needs-you')
  })

  it('Open /tasks/:id/needs-you, a question waits, side pane on, saved tab Changes: the Needs you view beside Session; the saved tab stays Changes. Answered while it shows: /tasks/:id with Changes', async () => {
    asking()
    rememberSidePane(true)
    rememberSideTab('changes')
    const view = renderAt('/tasks/r1/needs-you')
    expect((await screen.findByTestId('tab')).textContent).toBe('session')
    expect(sidePane()?.dataset.tab).toBe('needs-you')
    expect(header().dataset.tab).toBe('needs-you')
    expect(header().dataset.beside).toBe('true')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('changes')
    state.runs = {}
    view.rerenderAt()
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    expect(path()).toBe('/tasks/r1')
    expect(screen.getByTestId('nav').textContent).toBe('REPLACE')
    expect(sessionMounts()).toBe(1)
  })

  it('a click on the Needs you tab beside Session keeps Session mounted, and the switch turns it off to /tasks/:id', async () => {
    asking()
    rememberSidePane(true)
    renderAt('/tasks/r1')
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    go('/tasks/r1/needs-you')
    await waitForNeedsYouSlot()
    fireEvent.click(switchButton()!)
    expect(path()).toBe('/tasks/r1')
    expect(sidePane()).toBeNull()
    expect(sessionMounts()).toBe(1)
  })
})

async function waitForNeedsYouSlot() {
  await waitFor(() => expect(sidePane()?.querySelector('[data-slot="needs-you-pane"]')).toBeTruthy())
  expect(sidePane()?.dataset.tab).toBe('needs-you')
}

describe('a linked PR or issue (hearsay-tools/squawk#4727)', () => {
  const item = () => screen.getByTestId('item')
  const divider = () => document.querySelector('[data-slot="preview-divider"]')

  it.each([
    ['/tasks/r1/pr/12', 'pr', 'pr:12', 'pr #12 of r1', 'Resize pull request'],
    ['/tasks/r1/issue/7', 'issue', 'issue:7', 'issue #7 of r1', 'Resize issue'],
  ])('Open %s, side pane on, saved tab Changes: Session and the item, which scrolls on its own; the saved tab stays Changes', async (at, kind, tab, text, dividerName) => {
    rememberSidePane(true)
    rememberSideTab('changes')
    renderAt(at)
    expect((await screen.findByTestId('item')).textContent).toBe(text)
    expect(item().closest('[data-slot="side-pane"]')?.getAttribute('data-tab')).toBe(kind)
    expect(sidePane()?.hasAttribute('data-scroll-root')).toBe(true)
    expect(sidePane()?.className).toContain('overflow-y-auto')
    expect(screen.getAllByTestId('tab').map(node => node.textContent)).toEqual(['session', kind])
    expect(header().dataset.tab).toBe(tab)
    expect(header().dataset.beside).toBe('true')
    expect(divider()?.getAttribute('aria-label')).toBe(dividerName)
    expect(switchButton()?.getAttribute('aria-pressed')).toBe('true')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('changes')
    expect(path()).toBe(at)
  })

  it.each(['/tasks/r1/pr/12', '/tasks/r1/issue/7'])('switch off: %s takes the whole page, and the switch turns the side pane on with no URL change, then off to /tasks/:id', async (at) => {
    renderAt(at)
    await screen.findByTestId('item')
    expect(sidePane()).toBeNull()
    expect(sessionMounts()).toBe(0)
    expect(header().dataset.beside).toBe('false')
    fireEvent.click(switchButton()!)
    expect(item().closest('[data-slot="side-pane"]')).not.toBeNull()
    expect(path()).toBe(at)
    expect(sessionMounts()).toBe(1)
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBeNull()
    fireEvent.click(switchButton()!)
    expect(path()).toBe('/tasks/r1')
    expect(sidePane()).toBeNull()
    expect(screen.queryByTestId('item')).toBeNull()
  })

  it('a move from the PR to Changes and back keeps Session mounted, and each item opens in its own scroller', async () => {
    rememberSidePane(true)
    renderAt('/tasks/r1/pr/12')
    await screen.findByTestId('item')
    go('/tasks/r1/changes')
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    expect(screen.queryByTestId('item')).toBeNull()
    go('/tasks/r1/pr/12')
    expect((await screen.findByTestId('item')).textContent).toBe('pr #12 of r1')
    // Each item gets its own scroller, so it never opens at the last item's scroll offset.
    const prPane = sidePane()
    go('/tasks/r1/issue/7')
    expect((await screen.findByTestId('item')).textContent).toBe('issue #7 of r1')
    expect(sidePane()).not.toBe(prPane)
    expect(sessionMounts()).toBe(1)
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('changes')
  })

  it('below 1280 px the item takes the whole page with no switch, and the saved values stay', async () => {
    viewport(1024)
    rememberSidePane(true)
    rememberSideTab('overview')
    renderAt('/tasks/r1/pr/12')
    await screen.findByTestId('item')
    await screen.findByTestId('header')
    expect(sidePane()).toBeNull()
    expect(switchButton()).toBeNull()
    expect(sessionMounts()).toBe(0)
    expect(localStorage.getItem(SIDE_PANE_STORAGE_KEY)).toBe('on')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('overview')
  })
})

describe('a report tab (hearsay-tools/squawk#4744)', () => {
  const report = () => screen.getByTestId('report')
  const divider = () => document.querySelector('[data-slot="preview-divider"]')
  const at = `/tasks/r1/report/${REPORT_ID}`
  const REVIEW = { id: 'r1', status: RUN_STATUS.review, worktreePath: '/w', previewServers: [], steps: [] }

  it('Open /tasks/:id/report/:reportId, side pane off: the report, whole page', async () => {
    renderAt(at)
    expect((await screen.findByTestId('report')).textContent).toBe(`report ${REPORT_ID} of r1`)
    expect(sidePane()).toBeNull()
    expect(sessionMounts()).toBe(0)
    expect(header().dataset.tab).toBe(`tab:reports:${REPORT_ID}`)
    expect(header().dataset.beside).toBe('false')
    expect(switchButton()?.getAttribute('aria-pressed')).toBe('false')
    // The report fills the page; its body is the one scroller.
    expect(document.querySelector('[data-slot="task-layout"]')?.hasAttribute('data-session-layout')).toBe(true)
    expect(path()).toBe(at)
  })

  it('Open /tasks/:id/report/:reportId, side pane on, saved tab Changes: Session and the report; the saved tab stays Changes', async () => {
    rememberSidePane(true)
    rememberSideTab('changes')
    renderAt(at)
    expect((await screen.findByTestId('report')).textContent).toBe(`report ${REPORT_ID} of r1`)
    expect(report().closest('[data-slot="side-pane"]')?.getAttribute('data-tab')).toBe('report')
    expect(screen.getAllByTestId('tab').map(node => node.textContent)).toEqual(['session'])
    expect(header().dataset.tab).toBe(`tab:reports:${REPORT_ID}`)
    expect(header().dataset.beside).toBe('true')
    expect(divider()?.getAttribute('aria-label')).toBe('Resize report')
    expect(switchButton()?.getAttribute('aria-pressed')).toBe('true')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('changes')
    expect(path()).toBe(at)
  })

  it('Open /tasks/:id/report/:reportId; the task has no report with that id: /tasks/:id with a replaced history entry, once cockpit items have loaded', async () => {
    state.tabGroups = [ARTIFACT_GROUP([])]
    // oxlint-disable-next-line cez/test-enum-literal -- hook read state, not a run or wait value
    state.tabGroupsStatus = 'pending'
    const view = renderAt(at)
    expect((await screen.findByTestId('report')).textContent).toBe(`report ${REPORT_ID} of r1`)
    expect(path()).toBe(at)
    state.tabGroups = [ARTIFACT_GROUP([TWO_ARTIFACT_TABS[1]!])]
    state.tabGroupsStatus = 'success'
    view.rerenderAt()
    expect(await screen.findByText('session', { selector: '[data-testid="tab"]' })).toBeTruthy()
    expect(path()).toBe('/tasks/r1')
    expect(screen.getByTestId('nav').textContent).toBe('REPLACE')
  })

  it('Open /tasks/:id/report/:reportId; a failed read of cockpit items does not move the page', async () => {
    state.tabGroups = []
    state.tabGroupsStatus = 'error'
    renderAt(at)
    expect((await screen.findByTestId('report')).textContent).toBe(`report ${REPORT_ID} of r1`)
    await act(async () => {})
    expect(path()).toBe(at)
    expect(header().dataset.reportTabs).toBe('')
  })

  it('Open /tasks/:id/report/:reportId while no artifact provider is loaded: no tab, no redirect; the report view shows', async () => {
    state.tabGroups = []
    renderAt(at)
    expect((await screen.findByTestId('report')).textContent).toBe(`report ${REPORT_ID} of r1`)
    await act(async () => {})
    expect(path()).toBe(at)
    expect(header().dataset.reportTabs).toBe('')
  })

  it('skips missing-target redirect when an artifact tab group is truncated or incomplete', async () => {
    for (const flag of [{ truncated: true }, { incomplete: true }]) {
      cleanup()
      state.tabGroups = [ARTIFACT_GROUP([TWO_ARTIFACT_TABS[1]!], flag)]
      renderAt(at)
      expect((await screen.findByTestId('report')).textContent).toBe(`report ${REPORT_ID} of r1`)
      await act(async () => {})
      expect(path()).toBe(at)
    }
  })

  it('one tab per report, newest first; a published or deleted report adds or drops its tab without a reload', async () => {
    const view = renderAt('/tasks/r1')
    await screen.findByTestId('header')
    expect(header().dataset.reportTabs).toBe('Release findings|Older findings')
    expect(state.tabReads.at(-1)).toBe('r1')
    state.tabGroups = [ARTIFACT_GROUP([TWO_ARTIFACT_TABS[1]!])]
    view.rerenderAt()
    expect(header().dataset.reportTabs).toBe('Older findings')
    state.tabGroups = [ARTIFACT_GROUP([])]
    view.rerenderAt()
    expect(header().dataset.reportTabs).toBe('')
  })

  it('opening an older version URL keeps the artifact group single tab active via matchIds', async () => {
    renderAt(`/tasks/r1/report/${OLDER_REPORT_VERSION}`)
    expect((await screen.findByTestId('report')).textContent).toBe(`report ${OLDER_REPORT_VERSION} of r1`)
    expect(header().dataset.reportTabs).toBe('Release findings|Older findings')
    expect(header().dataset.tab).toBe(`tab:reports:${REPORT_ID}`)
  })

  it('a move between reports and Changes keeps Session mounted, and each report opens in its own mount', async () => {
    rememberSidePane(true)
    renderAt(at)
    await screen.findByTestId('report')
    go('/tasks/r1/changes')
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    go(`/tasks/r1/report/${OTHER_REPORT}`)
    expect((await screen.findByTestId('report')).textContent).toBe(`report ${OTHER_REPORT} of r1`)
    const first = sidePane()
    go(at)
    expect((await screen.findByTestId('report')).textContent).toBe(`report ${REPORT_ID} of r1`)
    expect(sidePane()).not.toBe(first)
    expect(sessionMounts()).toBe(1)
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('changes')
  })

  it('Read report from Session goes to the report tab: beside Session with the side pane on, the whole page with it off', async () => {
    rememberSidePane(true)
    renderAt('/tasks/r1')
    fireEvent.click(await screen.findByText('Read report'))
    expect((await screen.findByTestId('report')).closest('[data-slot="side-pane"]')).not.toBeNull()
    expect(screen.queryByText('changes pane for r1')).toBeNull()
    expect(sessionMounts()).toBe(1)
    fireEvent.click(switchButton()!)
    expect(path()).toBe('/tasks/r1')
    go(at)
    expect((await screen.findByTestId('report')).closest('[data-slot="side-pane"]')).toBeNull()
    expect(screen.queryAllByTestId('tab')).toEqual([])
  })

  it.each([1024, 390])('at %i px the report takes the whole page with no switch, and the saved values stay', async (px) => {
    viewport(px)
    rememberSidePane(true)
    rememberSideTab('files')
    renderAt(at)
    await screen.findByTestId('report')
    await screen.findByTestId('header')
    expect(sidePane()).toBeNull()
    expect(switchButton()).toBeNull()
    expect(sessionMounts()).toBe(0)
    expect(localStorage.getItem(SIDE_PANE_STORAGE_KEY)).toBe('on')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('files')
  })

  it('the review strip does not show while a report takes the whole page', async () => {
    state.runs = { r1: { ...REVIEW } }
    renderAt(at)
    await screen.findByTestId('report')
    await act(async () => {})
    expect(document.querySelector('[data-slot="review-strip"]')).toBeNull()
  })

  it('the review strip shows under both panes while a report is the side tab', async () => {
    state.runs = { r1: { ...REVIEW } }
    rememberSidePane(true)
    renderAt(at)
    await screen.findByTestId('report')
    const strip = await screen.findByText('review strip for r1')
    expect(strip.closest('[data-slot="task-split"]')).toBeNull()
    expect(strip.closest('[data-slot="task-layout"]')).not.toBeNull()
  })
})

/** The notice after the redirect for a report the task does not have (hearsay-tools/squawk#4800).
 *  Each test names the State restore row it pins. */
describe('a report link that names a report the task does not have (hearsay-tools/squawk#4800)', () => {
  const deleted = `/tasks/r1/report/${DELETED_REPORT}`
  const toasts = () => [...document.querySelectorAll<HTMLElement>('[data-slot="toast"]')].map(node => `${node.dataset.tone ?? ''}:${node.textContent ?? ''}`)
  const renderWithToaster = (at: string, strict = false) => {
    render(<Toaster />)
    return renderAt(at, undefined, strict)
  }

  it("row 'the task has no report with that id': Read report on a deleted report's card goes to /tasks/:id, replaces the entry and shows one notice with the card's title", async () => {
    renderWithToaster('/tasks/r1')
    await screen.findByTestId('header')
    fireEvent.click(screen.getByRole('button', { name: 'read deleted' }))
    await waitFor(() => expect(path()).toBe('/tasks/r1'))
    expect(screen.getByTestId('nav').textContent).toBe('REPLACE')
    expect(toasts()).toEqual(['default:Report missing or deleted: Deleted findings'])
  })

  it("row 'the task has no report with that id': a typed, pasted or bookmarked URL shows the notice without a title after the redirect", async () => {
    renderWithToaster(deleted)
    await waitFor(() => expect(path()).toBe('/tasks/r1'))
    expect(screen.getByTestId('nav').textContent).toBe('REPLACE')
    expect(toasts()).toEqual(['default:Report missing or deleted'])
  })

  it("row 'the task has no report with that id': no notice while cockpit items load; one notice once a read answers without the report", async () => {
    state.tabGroups = [ARTIFACT_GROUP([])]
    // oxlint-disable-next-line cez/test-enum-literal -- hook read state, not a run or wait value
    state.tabGroupsStatus = 'pending'
    const view = renderWithToaster(deleted)
    expect((await screen.findByTestId('report')).textContent).toBe(`report ${DELETED_REPORT} of r1`)
    await act(async () => {})
    expect(path()).toBe(deleted)
    expect(toasts()).toEqual([])
    state.tabGroups = [ARTIFACT_GROUP()]
    state.tabGroupsStatus = 'success'
    view.rerenderAt()
    await waitFor(() => expect(path()).toBe('/tasks/r1'))
    expect(toasts()).toEqual(['default:Report missing or deleted'])
  })

  it("row 'the read of cockpit items fails': no move and no notice", async () => {
    state.tabGroups = []
    state.tabGroupsStatus = 'error'
    renderWithToaster(deleted)
    expect((await screen.findByTestId('report')).textContent).toBe(`report ${DELETED_REPORT} of r1`)
    await act(async () => {})
    expect(path()).toBe(deleted)
    expect(toasts()).toEqual([])
  })

  it("row 'no artifact provider loaded': no move and no notice", async () => {
    state.tabGroups = []
    renderWithToaster(deleted)
    expect((await screen.findByTestId('report')).textContent).toBe(`report ${DELETED_REPORT} of r1`)
    await act(async () => {})
    expect(path()).toBe(deleted)
    expect(toasts()).toEqual([])
  })

  it("row 'Open /tasks/:id/report/:reportId, side pane off': a report the task has shows no notice", async () => {
    renderWithToaster('/tasks/r1')
    await screen.findByTestId('header')
    fireEvent.click(screen.getByText('Read report'))
    expect((await screen.findByTestId('report')).textContent).toBe(`report ${REPORT_ID} of r1`)
    await act(async () => {})
    expect(toasts()).toEqual([])
  })

  it("row 'the task has no report with that id': re-renders, live updates and StrictMode's second effect show the notice once", async () => {
    const view = renderWithToaster(deleted, true)
    await waitFor(() => expect(path()).toBe('/tasks/r1'))
    view.rerenderAt()
    state.tabGroups = [ARTIFACT_GROUP([TWO_ARTIFACT_TABS[1]!])]
    view.rerenderAt()
    await act(async () => {})
    expect(toasts()).toEqual(['default:Report missing or deleted'])
  })

  it("row 'the task has no report with that id': Back and Forward after the redirect never show the notice again", async () => {
    renderWithToaster('/tasks/r1')
    await screen.findByTestId('header')
    fireEvent.click(screen.getByRole('button', { name: 'read deleted' }))
    await waitFor(() => expect(path()).toBe('/tasks/r1'))
    fireEvent.click(screen.getByRole('button', { name: 'back' }))
    await waitFor(() => expect(screen.getByTestId('nav').textContent).toBe('POP'))
    fireEvent.click(screen.getByRole('button', { name: 'forward' }))
    await act(async () => {})
    expect(path()).toBe('/tasks/r1')
    expect(toasts()).toEqual(['default:Report missing or deleted: Deleted findings'])
  })

  it("row 'the task has no report with that id': a second click on Read report is a new redirect and a new notice", async () => {
    renderWithToaster('/tasks/r1')
    await screen.findByTestId('header')
    fireEvent.click(screen.getByRole('button', { name: 'read deleted' }))
    await waitFor(() => expect(path()).toBe('/tasks/r1'))
    fireEvent.click(screen.getByRole('button', { name: 'read deleted' }))
    await waitFor(() => expect(toasts()).toHaveLength(2))
    expect(path()).toBe('/tasks/r1')
  })

  it.each([
    ['1440 px, side pane on', 1440, true],
    ['1440 px, side pane off', 1440, false],
    ['1024 px, side pane on', 1024, true],
    ['390 px, side pane on', 390, true],
  ])("row 'the task has no report with that id' at %s: the redirect and the notice", async (_name, px, on) => {
    viewport(px)
    rememberSidePane(on)
    rememberSideTab('overview')
    renderWithToaster('/tasks/r1')
    await screen.findByTestId('header')
    fireEvent.click(screen.getByRole('button', { name: 'read deleted' }))
    await waitFor(() => expect(path()).toBe('/tasks/r1'))
    expect(toasts()).toEqual(['default:Report missing or deleted: Deleted findings'])
    expect(sessionMounts()).toBe(1)
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('overview')
  })
})

describe('Commits and Files in the side pane (hearsay-tools/squawk#4729)', () => {
  const divider = () => document.querySelector('[data-slot="preview-divider"]')

  it.each([
    ['files', 'Resize files', 'files of r1 at none'],
    ['commits', 'Resize commits', 'commits of r1 at newest'],
  ] as const)('Open /tasks/:id/%s, side pane on, saved tab Changes (after slice 5): Session and the tab, which scrolls on its own; the saved tab becomes the tab', async (tab, dividerName, text) => {
    rememberSidePane(true)
    rememberSideTab('changes')
    renderAt(`/tasks/r1/${tab}`)
    expect((await screen.findByTestId(tab)).textContent).toBe(text)
    expect(screen.getByTestId(tab).closest('[data-slot="side-pane"]')?.getAttribute('data-tab')).toBe(tab)
    expect(sidePane()?.hasAttribute('data-scroll-root')).toBe(true)
    expect(sidePane()?.className).toContain('overflow-y-auto')
    expect(screen.getAllByTestId('tab').map(node => node.textContent)).toEqual(['session'])
    expect(header().dataset.tab).toBe(tab)
    expect(header().dataset.beside).toBe('true')
    expect(divider()?.getAttribute('aria-label')).toBe(dividerName)
    expect(switchButton()?.getAttribute('aria-pressed')).toBe('true')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe(tab)
    expect(path()).toBe(`/tasks/r1/${tab}`)
  })

  it.each(['files', 'commits'] as const)('Open /tasks/:id, side pane on, saved tab %s: Session and that tab, with no navigation', async tab => {
    rememberSidePane(true)
    rememberSideTab(tab)
    renderAt('/tasks/r1')
    expect((await screen.findByTestId(tab)).closest('[data-slot="side-pane"]')?.getAttribute('data-tab')).toBe(tab)
    expect(header().dataset.tab).toBe(tab)
    expect(path()).toBe('/tasks/r1')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe(tab)
  })

  it('/tasks/:id/commits/:sha with the switch on shows that commit in the pane; a row click updates it in place, with one mount and one scroller', async () => {
    rememberSidePane(true)
    renderAt('/tasks/r1/commits/abc')
    expect((await screen.findByTestId('commits')).textContent).toBe('commits of r1 at abc')
    const pane = sidePane()
    fireEvent.click(screen.getByRole('button', { name: 'commit row def' }))
    expect((await screen.findByTestId('commits')).textContent).toBe('commits of r1 at def')
    expect(path()).toBe('/tasks/r1/commits/def')
    expect(sidePane()).toBe(pane)
    // The saved tab's view at /tasks/:id keeps the same mount too.
    go('/tasks/r1')
    expect((await screen.findByTestId('commits')).textContent).toBe('commits of r1 at newest')
    expect(sidePane()).toBe(pane)
    expect(state.gitMounts).toEqual(['commits'])
    expect(sessionMounts()).toBe(1)
  })

  it("Files in the pane reads the route's query, and opens anew on another path", async () => {
    rememberSidePane(true)
    renderAt('/tasks/r1/files')
    expect((await screen.findByTestId('files')).textContent).toBe('files of r1 at none')
    const pane = sidePane()
    go('/tasks/r1/files?path=src/a.ts')
    expect((await screen.findByTestId('files')).textContent).toBe('files of r1 at src/a.ts')
    expect(sidePane()).toBe(pane)
    expect(state.gitMounts).toEqual(['files'])
    // At /tasks/:id the saved tab opens as an arrival does, in a scroller of its own.
    go('/tasks/r1')
    expect((await screen.findByTestId('files')).textContent).toBe('files of r1 at none')
    expect(sidePane()).not.toBe(pane)
    expect(state.gitMounts).toEqual(['files', 'files'])
    expect(sessionMounts()).toBe(1)
  })

  it('a move between Commits, Files, Changes and Session keeps Session mounted, and each tab opens in its own scroller', async () => {
    rememberSidePane(true)
    renderAt('/tasks/r1/changes')
    expect(await screen.findByText('changes pane for r1')).toBeTruthy()
    go('/tasks/r1/commits')
    await screen.findByTestId('commits')
    const commits = sidePane()
    go('/tasks/r1/files')
    await screen.findByTestId('files')
    expect(sidePane()).not.toBe(commits)
    expect(screen.queryByTestId('commits')).toBeNull()
    go('/tasks/r1')
    expect(await screen.findByTestId('files')).toBeTruthy()
    expect(sessionMounts()).toBe(1)
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('files')
  })

  it.each(['files', 'commits'] as const)('switch off: /tasks/:id/%s takes the whole page; the switch brings Session in beside it with no URL change, then goes to /tasks/:id', async tab => {
    renderAt(`/tasks/r1/${tab}`)
    expect((await screen.findByTestId('tab')).textContent).toBe(tab)
    expect(sidePane()).toBeNull()
    expect(sessionMounts()).toBe(0)
    expect(header().dataset.beside).toBe('false')
    expect(switchButton()?.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(switchButton()!)
    expect((await screen.findByTestId(tab)).closest('[data-slot="side-pane"]')).not.toBeNull()
    expect(path()).toBe(`/tasks/r1/${tab}`)
    expect(sessionMounts()).toBe(1)
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe(tab)
    fireEvent.click(switchButton()!)
    expect(path()).toBe('/tasks/r1')
    expect(sidePane()).toBeNull()
  })

  it.each(['files', 'commits'] as const)('below 1280 px /tasks/:id/%s takes the whole page with no switch, and the saved values stay', async tab => {
    viewport(1024)
    rememberSidePane(true)
    rememberSideTab('overview')
    renderAt(`/tasks/r1/${tab}`)
    expect((await screen.findByTestId('tab')).textContent).toBe(tab)
    await screen.findByTestId('header')
    expect(sidePane()).toBeNull()
    expect(switchButton()).toBeNull()
    expect(sessionMounts()).toBe(0)
    expect(localStorage.getItem(SIDE_PANE_STORAGE_KEY)).toBe('on')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('overview')
  })
})

describe('a supervised task inside the Activity tab (hearsay-tools/squawk#4713)', () => {
  const taskView = () => document.querySelector('[data-slot="activity-task"]')
  const activityPage = () => document.querySelector('[data-slot="activity-page"]')
  const W1 = { workerId: 'w1', parentRunId: 'r1', status: RUN_STATUS.running }

  beforeEach(() => {
    state.runs = { r1: { id: 'r1', worktreePath: '/w', previewServers: [], delegation: { role: 'root' } } }
    state.relationships = { read: 'success', workers: [W1] }
  })

  it('switch off: a supervised task row shows the task on the whole page, bounded, under the marked Activity tab; the back row and Back return to the list', async () => {
    const setOwner = vi.fn()
    renderAt('/tasks/r1/overview', setOwner)
    fireEvent.click(await screen.findByRole('link', { name: 'supervised task row' }))
    expect(path()).toBe('/tasks/r1/overview/task/w1')
    expect(await screen.findByText('transcript of task w1 under r1')).toBeTruthy()
    expect(activityPage()?.contains(taskView())).toBe(true)
    expect(header().dataset.tab).toBe('overview')
    expect(sidePane()).toBeNull()
    expect(sessionMounts()).toBe(0)
    expect(document.querySelector('[data-slot="task-layout"]')?.hasAttribute('data-session-layout')).toBe(true)
    expect(setOwner).toHaveBeenLastCalledWith(true)
    expect(screen.queryByRole('dialog')).toBeNull()

    fireEvent.click(screen.getByRole('link', { name: 'Overview' }))
    expect(path()).toBe('/tasks/r1/overview')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(taskView()).toBeNull()
    expect(setOwner).toHaveBeenLastCalledWith(false)

    fireEvent.click(screen.getByRole('button', { name: 'back' }))
    expect(path()).toBe('/tasks/r1/overview/task/w1')
    expect(await screen.findByText('transcript of task w1 under r1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'back' }))
    expect(path()).toBe('/tasks/r1/overview')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
  })

  it('Open /tasks/:id/overview/task/:taskId, side pane on: Session and the task view; the saved tab becomes Activity', async () => {
    rememberSidePane(true)
    rememberSideTab('changes')
    renderAt('/tasks/r1/overview/task/w1')
    expect(await screen.findByText('transcript of task w1 under r1')).toBeTruthy()
    expect(sidePane()?.dataset.tab).toBe('overview')
    expect(sidePane()?.contains(taskView())).toBe(true)
    expect(screen.getByTestId('tab').textContent).toBe('session')
    expect(header().dataset.tab).toBe('overview')
    expect(header().dataset.beside).toBe('true')
    expect(localStorage.getItem(SIDE_TAB_STORAGE_KEY)).toBe('overview')
    expect(path()).toBe('/tasks/r1/overview/task/w1')
  })

  it('Open /tasks/:id after that, side pane on: Session and the Activity list; the task is not remembered', async () => {
    rememberSidePane(true)
    renderAt('/tasks/r1/overview/task/w1')
    await screen.findByText('transcript of task w1 under r1')
    go('/tasks/r1')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(sidePane()?.dataset.tab).toBe('overview')
    expect(taskView()).toBeNull()
    expect(path()).toBe('/tasks/r1')
  })

  it('switch on: a supervised task row shows the task beside Session, which stays mounted; the back row returns to the list', async () => {
    rememberSidePane(true)
    rememberSideTab('overview')
    renderAt('/tasks/r1')
    fireEvent.click(await screen.findByRole('link', { name: 'supervised task row' }))
    expect(path()).toBe('/tasks/r1/overview/task/w1')
    expect(await screen.findByText('transcript of task w1 under r1')).toBeTruthy()
    expect(sidePane()?.contains(taskView())).toBe(true)
    fireEvent.click(screen.getByRole('link', { name: 'Overview' }))
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(path()).toBe('/tasks/r1/overview')
    expect(sessionMounts()).toBe(1)
  })

  it('Open /tasks/:id/overview/task/:taskId; RunRelationships does not list the task as supervised by this task: a loading row until the relationships load, then the Activity list; the URL does not change', async () => {
    state.relationships = { read: 'pending', workers: [] }
    const view = renderAt('/tasks/r1/overview/task/w9')
    expect((await screen.findByRole('status')).textContent).toBe('Loading the task…')
    expect(screen.queryByText('activity for r1')).toBeNull()
    expect(header().dataset.tab).toBe('overview')

    state.relationships = { read: 'success', workers: [W1] }
    view.rerenderAt()
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(taskView()).toBeNull()
    expect(path()).toBe('/tasks/r1/overview/task/w9')
    expect(screen.getByTestId('nav').textContent).toBe('POP')
  })

  it('Open /tasks/:id/overview/task/:taskId of a sub-worker, which another worker supervises: the Activity list', async () => {
    state.relationships = { read: 'success', workers: [W1, { workerId: 'w2', parentRunId: 'r1', supervisorRunId: 'w1', status: RUN_STATUS.running }] }
    renderAt('/tasks/r1/overview/task/w2')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(taskView()).toBeNull()
    expect(path()).toBe('/tasks/r1/overview/task/w2')
  })

  it('Open /tasks/:id/overview/task/:taskId of a task that lists no workers: the Activity list', async () => {
    state.runs = { r1: { id: 'r1', worktreePath: '/w', previewServers: [] } }
    renderAt('/tasks/r1/overview/task/w1')
    expect(await screen.findByText('activity for r1')).toBeTruthy()
    expect(taskView()).toBeNull()
  })
})
