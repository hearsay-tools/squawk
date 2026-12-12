import { lazy, startTransition, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Outlet, useLocation, useParams } from 'react-router'

import type { ApiRun, HealthResponse } from '@open-mercato/cezar-api-client'
import { findReportById, type Report } from '@open-mercato/cezar-api-client/contract/reports'
import { questionWaits } from '@open-mercato/cezar-api-client/contract/waits'

import { useHealth, useRun } from '@/api/queries'
import { useTaskReports } from '@/api/reports'
import { useSessionLayoutOwner } from '@/components/shell-contexts'
import { previewAvailable, useReportsAvailability } from '@/lib/capabilities'
import { useNavigate } from '@/lib/project-router'

import { activityView } from '../activity-route'
import { worktreeRelative } from '../file-links'
import { showsReviewGate } from '../review-gate'
import type { ItemTab, ReportItemTab, RunTab } from '../run-header'
import { SessionHeaderContext, useSessionHeaderSlots, type SessionHeaderRegister } from '../session-header'
import { ThreadLoading } from '../thread-loading'
import { GitTabLoading } from '../../task-git/git-tab-loading'
import { QuestionPaneContext, QuestionPaneSlot } from '../question-pane'
import { useReportMissingNotice } from '../report-notice'
import { TaskHistoryProvider } from '../task-history'

import { PreviewErrorBoundary } from './preview-error-boundary'
import { PreviewSplit } from './preview-split'
import { PreviewPaneContext, SplitWorkbenchContext, usePreviewPaneState, useTabPaneWidth, worktreeRemoved, type PreviewOpenRequest, type PreviewPaneState, type SplitWorkbench } from './preview-state'
import { deriveTaskPage, readSidePane, reportMissing, readSideTab, rememberSidePane, rememberSideTab, taskRouteSegments, taskRouteTab, type SideTab, type TaskPage } from './task-page'
import { useAgentPageLive } from './use-agent-page-live'
import { SIDE_PANE_QUERY, useMediaQuery } from './use-media-query'

/** Session, lazy like the thread chunk it is. The layout renders it itself, at one place in the
 *  tree, so it never remounts when the side tab changes or the side pane turns on from Session. */
const TaskThreadRoute = lazy(() => import('../task-thread').then(module => ({ default: module.TaskThreadRoute })))
/** The header renders Markdown (its notes panel), so it rides the thread chunk, not the main bundle. */
/** The header's component once its chunk has loaded, which the first task page starts. The header
 *  reads it as an external store, so React re-renders the header when the chunk loads. A plain
 *  variable read could leave the header empty for good: in a transition React can render the
 *  header, wait on the gate, and replay only the gate once the chunk loads
 *  (hearsay-tools/squawk#4755). */
type RunHeaderModule = {
  RunHeader: typeof import('../run-header').RunHeader
  TaskHeaderActivity: typeof import('../run-header').TaskHeaderActivity | undefined
}
let loadedRunHeader: RunHeaderModule | undefined
let runHeaderChunk: Promise<void> | undefined
const runHeaderListeners = new Set<() => void>()
function loadRunHeader(): Promise<void> {
  runHeaderChunk ??= import('../run-header').then(module => {
    loadedRunHeader = {
      RunHeader: module.RunHeader,
      TaskHeaderActivity: Object.hasOwn(module, 'TaskHeaderActivity') ? module.TaskHeaderActivity : undefined,
    }
    for (const listener of runHeaderListeners) listener()
  })
  return runHeaderChunk
}
function subscribeRunHeader(listener: () => void): () => void {
  runHeaderListeners.add(listener)
  return () => { runHeaderListeners.delete(listener) }
}
const readRunHeader = () => loadedRunHeader
/** Holds the task page's Suspense boundary until the header's chunk has loaded. It renders after
 *  the tabs, so their chunks load at the same time; it shows nothing. */
const RunHeaderGate = lazy(() => loadRunHeader().then(() => ({ default: () => null })))
/** Lazy like the thread chunk they share: the gate's mutations and notes box load with the first task view. */
const ReviewStrip = lazy(() => import('../review-strip').then(module => ({ default: module.ReviewStrip })))
const AcceptCelebration = lazy(() => import('../review-panel').then(module => ({ default: module.AcceptCelebration })))
/** The Changes tab's own chunk, with its git toolbar and commit dialog: the side pane loads it beside Session. */
const ChangesView = lazy(() => import('../../task-git/task-changes').then(module => ({ default: module.ChangesView })))
/** The Commits and Files tabs' own chunks: their route views, which the side pane shows beside Session. */
const CommitsView = lazy(() => import('../../task-git/task-commits').then(module => ({ default: module.TaskCommitsRoute })))
const FilesView = lazy(() => import('../../task-git/task-files').then(module => ({ default: module.TaskFilesRoute })))
/** The Activity tab's view, from the thread chunk: the side pane shows it beside Session. */
const ActivityPane = lazy(() => import('../activity-tab').then(module => ({ default: () => <module.TaskActivityView placement="side" /> })))
/** Lazy ON PURPOSE: live preview is experimental and off by default, so the pane (toolbar, states,
 *  menus) is a chunk only an owner who opens it pays for. */
const PreviewPane = lazy(() => import('./preview-pane-connected').then(module => ({ default: module.ConnectedPreviewPane })))

type RevealRef = { current: ((path: string) => boolean) | null }

/**
 * Every `/tasks/:id` tab shares this layout (hearsay-tools/squawk#4695). It renders the run header
 * above the split, so the tab row controls both panes. `deriveTaskPage` decides what shows: the
 * route's view on the whole page, or Session on the left and the side tab on the right. Each
 * report the task published is a tab (hearsay-tools/squawk#4744); only live preview reads the
 * opt-in event stream. The layout holds the task's one history (`TaskHistoryProvider`), which
 * Session, the tabs, the header's Activity control and the preview hooks read, so a side-tab switch
 * opens no new run-event subscription (hearsay-tools/squawk#4794). The review strip holds the review gate's actions while `showsReviewGate`
 * holds (hearsay-tools/squawk#4375), on every tab but a report on the whole page and the reader of
 * a worktree file; the accept celebration plays on every tab.
 */
export function TaskPreviewLayout() {
  const { id } = useParams<{ id: string }>()
  const run = useRun(id)
  const health = useHealth()
  const location = useLocation()
  const wide = useMediaQuery(SIDE_PANE_QUERY, false)
  const prefs = useSidePanePrefs()
  const reportId = reportRouteId(location.pathname)
  const reports = useTaskReports(id ?? '', reportId)
  const reportsAbsent = useReportsAvailability() === 'absent'
  const preview = previewCapability({ run: run.data, runFailed: run.isError, health: health.data, healthFailed: health.isError })
  const question = questionCapability(run.data, run.isError)
  const route = taskRouteTab(location.pathname)
  // Only a whole-list read that started after the route named the report answers; unknown while
  // the list loads, after a failed read, and with Reports absent, where the report's own read
  // decides (hearsay-tools/squawk#4744).
  const report = reportsAbsent ? undefined : reports.has
  const page = deriveTaskPage({ route, sidePane: prefs.sidePane, savedSideTab: prefs.sideTab, wide, preview, report, question })
  // The redirect for a report the task does not have says why (hearsay-tools/squawk#4800).
  useReportMissingNotice(reportMissing({ route, report }), location)
  const pane = usePreviewPaneState(id, page.preview)
  // Overview keeps its own width (hearsay-tools/squawk#4726); the other panes share the task's.
  const activityWidth = useTabPaneWidth('overview')
  const width = page.side === 'overview' ? activityWidth : pane
  const sessionPath = `/tasks/${id ?? ''}`
  const navigation = useTaskNavigation(page, prefs, sessionPath, pane)
  const locked = boundedPage(page, location.pathname)
  useSessionLayoutOwner(locked)
  const revealRef = useRef<((path: string) => boolean) | null>(null)
  const workbench = useWorkbench(page, wide, prefs, navigation.goSession, revealRef, run.data?.worktreePath)
  const enabled = previewAvailable(health.data)

  const livePreview = run.data && preview === true
    ? <LivePreview run={run.data} state={pane} onClose={navigation.closePreview} />
    : <p role="status" className="p-6 text-sm text-muted-foreground">Opening the preview…</p>
  const [questionSlot, setQuestionSlot] = useState<HTMLElement | null>(null)
  const side = sidePaneContent(page, run.data, livePreview, revealRef, setQuestionSlot, location.pathname)
  const main = page.main === 'session' ? <SessionView /> : page.preview === 'main' ? <div data-slot="preview-page" className="h-full min-h-0">{livePreview}</div> : <Outlet />
  const reviewRun = run.data && showsReviewGate(run.data) && stripShows(page) ? run.data : undefined
  return <QuestionPaneContext.Provider value={page.side === 'question' ? questionSlot : null}>
    <TaskHistoryProvider runId={page.route === 'reader' ? undefined : id}>
      <SplitWorkbenchContext.Provider value={workbench}>
        <PreviewProvider id={id} enabled={enabled} pane={pane} removed={run.data ? worktreeRemoved(run.data) : false} shown={page.preview !== null} openPane={navigation.openPreview}>
          <div data-slot="task-layout" data-task-route={page.route} data-session-layout={locked ? '' : undefined}>
            <TaskHeaderFrame run={run.data} page={page} item={itemTab(location.pathname, reports.reports)} reportTabs={reportTabs(reports.reports)} preview={preview === true} question={question === true} onSwitch={workbench.setOn}>
              <PreviewSplit kind={page.side} pane={side} percent={width.percent} setPercent={width.setPercent} sessionLayout={locked}>
                {main}
              </PreviewSplit>
            </TaskHeaderFrame>
            {reviewRun ? <Suspense fallback={null}><ReviewStrip key={reviewRun.id} run={reviewRun} /></Suspense> : null}
          </div>
        </PreviewProvider>
      </SplitWorkbenchContext.Provider>
    </TaskHistoryProvider>
    {run.data ? <Suspense fallback={null}><AcceptCelebration key={run.data.id} status={run.data.status} /></Suspense> : null}
    </QuestionPaneContext.Provider>
}

/** The page is bounded to the main's height with its own scroller: Session, a whole-page
 *  Preview, the whole-page Question view (it pins its card under the scrolling context, as Session
 *  does), a report, whose body is the one scroller, and an agent or a supervised task inside
 *  Activity, whose transcript scrolls under its back row (hearsay-tools/squawk#4712,
 *  hearsay-tools/squawk#4713). */
function boundedPage(page: TaskPage, pathname: string): boolean {
  return page.main === 'session' || page.preview === 'main' || page.route === 'question' || page.route === 'report'
    || (page.route === 'overview' && activityView(pathname).kind !== 'list')
}

/** The review strip shows on every tab but two: the reader of a worktree file, which has its own
 *  Back bar and no task tabs, and a report on the whole page. Beside Session a report keeps the
 *  strip under both panes (hearsay-tools/squawk#4744). */
export function stripShows(page: Pick<TaskPage, 'route' | 'main'>): boolean {
  return page.route !== 'reader' && !(page.route === 'report' && page.main === 'route')
}

/** Session, rendered by the layout at one place in the tree whether it takes the page or the left pane. */
function SessionView() {
  return <Suspense fallback={<ThreadLoading />}><TaskThreadRoute /></Suspense>
}

/** Preview can show: the run has a worktree and the host can preview. Unknown while either loads.
 *  A fetch that failed reads as no: `/tasks/:id/preview` then goes to Session, which shows the error. */
export function previewCapability({ run, runFailed, health, healthFailed }: {
  run: ApiRun | undefined
  runFailed: boolean
  health: HealthResponse | undefined
  healthFailed: boolean
}): boolean | undefined {
  if (run && worktreeRemoved(run)) return false
  if (run === undefined && runFailed) return false
  if (health === undefined) return healthFailed ? false : undefined
  if (!previewAvailable(health)) return false
  return run === undefined ? undefined : true
}

/** A question waits (`questionWaits`), for the Question tab and its route. Unknown while the
 *  run loads; a fetch that failed reads as no, so `/tasks/:id/question` goes to Session, which
 *  shows the error. */
export function questionCapability(run: ApiRun | undefined, runFailed: boolean): boolean | undefined {
  if (run) return questionWaits(run)
  return runFailed ? false : undefined
}

/** The two saved values, read once per mount and written through on each change. */
function useSidePanePrefs() {
  const [sidePane, setSidePaneState] = useState(readSidePane)
  const [sideTab, setSideTabState] = useState(readSideTab)
  const setSidePane = useCallback((on: boolean) => {
    setSidePaneState(on)
    rememberSidePane(on)
  }, [])
  const setSideTab = useCallback((tab: SideTab) => {
    setSideTabState(tab)
    rememberSideTab(tab)
  }, [])
  return useMemo(() => ({ sidePane, sideTab, setSidePane, setSideTab }), [sidePane, sideTab, setSidePane, setSideTab])
}

type SidePanePrefs = ReturnType<typeof useSidePanePrefs>

/**
 * The page's moves: a side tab the route names becomes the saved side tab; `/tasks/:id/preview`
 * where Preview cannot show goes to `/tasks/:id` and replaces the entry; a card opens the Preview
 * tab with its request; closing Preview goes back to Session. React Router navigates in a
 * transition, so a move that also changes state runs in one too: the page never renders the new
 * state on the old route, which would unmount Session for one frame.
 */
function useTaskNavigation(page: TaskPage, prefs: SidePanePrefs, sessionPath: string, pane: PreviewPaneState) {
  const navigate = useNavigate()
  const { remember, redirect, side, route } = page
  const { sideTab, setSideTab } = prefs
  useEffect(() => {
    if (remember !== null && remember !== sideTab) setSideTab(remember)
  }, [remember, sideTab, setSideTab])
  useEffect(() => {
    if (redirect) void navigate(sessionPath, { replace: true })
  }, [redirect, navigate, sessionPath])
  const goSession = useCallback(() => void navigate(sessionPath), [navigate, sessionPath])
  const { ask } = pane
  const openPreview = useCallback((request: PreviewOpenRequest) => startTransition(() => {
    ask(request)
    if (route !== 'preview') void navigate(`${sessionPath}/preview`)
  }), [ask, route, navigate, sessionPath])
  const closePreview = useCallback(() => startTransition(() => {
    // The side pane falls back to Changes; the whole page goes back to Session.
    if (side === 'preview') setSideTab('changes')
    goSession()
  }), [side, setSideTab, goSession])
  return { goSession, openPreview, closePreview }
}

/**
 * The side pane's seam for the switch and the transcript's file links. Switch on: the URL does not
 * change, and Session comes in on the left. Switch off: Session alone at `/tasks/:id`.
 */
function useWorkbench(page: TaskPage, wide: boolean, prefs: SidePanePrefs, goSession: () => void, revealRef: RevealRef, worktreePath: string | undefined): SplitWorkbench {
  const showing = page.side === 'changes'
  const { setSidePane } = prefs
  return useMemo<SplitWorkbench>(() => ({
    available: wide,
    showing,
    setOn: (on) => startTransition(() => {
      setSidePane(on)
      if (!on) goSession()
    }),
    revealChange: (path) => showing && (revealRef.current?.(worktreeRelative(path, worktreePath)) ?? false),
  }), [wide, showing, setSidePane, goSession, revealRef, worktreePath])
}

/** The side tab's view. Changes, Commits, Files, Activity and a linked PR or issue scroll on their
 *  own and mark themselves the scroll root (ADR 0034); the Question view's context does. Session
 *  portals the Question view into its slot. A linked PR or issue is the route's own view, through
 *  the outlet, so it reads the route's params as it does on the whole page (hearsay-tools/squawk#4727).
 *  Each item mounts its own scroller, keyed by its path, so a move to another item starts at its top.
 *  A report is a linked item too (hearsay-tools/squawk#4744): its route view reads `:reportId`, and
 *  its body is the pane's one scroller.
 *  Commits and Files can be the saved side tab, which `/tasks/:id` shows where the outlet renders
 *  nothing, so the pane renders their route views itself (hearsay-tools/squawk#4729). They read the
 *  route's params (`:sha`) and query (`?path=`) from the router, which hands a layout its child
 *  route's params too. Commits keeps one mount across its sub-paths, so a row click updates the
 *  diff in place with the list's scroll kept. Files remounts on a new path, so `/tasks/:id` opens
 *  the task's selected file as an arrival on the Files tab does; its file selection pushes history
 *  on the path it is on. */
function sidePaneContent(page: TaskPage, run: ApiRun | undefined, livePreview: ReactNode, revealRef: RevealRef, registerQuestion: (element: HTMLElement | null) => void, pathname: string): ReactNode {
  if (page.side === 'question') return <QuestionPaneSlot register={registerQuestion} />
  if (page.side === 'pr' || page.side === 'issue') return <div key={pathname} data-slot="side-pane" data-tab={page.side} data-scroll-root className={PANE_SCROLLER}><Outlet /></div>
  if (page.side === 'report') return <div key={pathname} data-slot="side-pane" data-tab="report" className="h-full min-h-0"><Outlet /></div>
  if (page.side === 'preview') return <div data-slot="side-pane" data-tab="preview" className="h-full">{livePreview}</div>
  if (page.side === 'overview') return <Suspense fallback={<p role="status" className="p-6 text-sm text-muted-foreground">Loading overview…</p>}><ActivityPane /></Suspense>
  if (page.side === 'commits') return <div key="commits" data-slot="side-pane" data-tab="commits" data-scroll-root className={PANE_SCROLLER}><Suspense fallback={<GitTabLoading tab="changes" />}><CommitsView /></Suspense></div>
  if (page.side === 'files') return <div key={`files:${pathname}`} data-slot="side-pane" data-tab="files" data-scroll-root className={PANE_SCROLLER}><Suspense fallback={<GitTabLoading tab="files" />}><FilesView /></Suspense></div>
  if (page.side !== 'changes') return null
  return <div data-slot="side-pane" data-tab="changes" data-scroll-root className={PANE_SCROLLER}>
    {run ? <Suspense fallback={<p role="status" className="p-6 text-sm text-muted-foreground">Loading changes…</p>}>
      <ChangesView key={run.id} run={run} revealRef={revealRef} />
    </Suspense> : null}
  </div>
}

/** A side pane that scrolls on its own. */
const PANE_SCROLLER = 'h-full overflow-y-auto overscroll-contain'

/** The report `/tasks/:id/report/:reportId` names, or undefined on another route. */
function reportRouteId(pathname: string): string | undefined {
  const [kind, reportId] = taskRouteSegments(pathname)
  return kind?.toLowerCase() === 'report' ? reportId : undefined
}

/** One tab per report, newest first, after the linked PRs and issues. */
function reportTabs(reports: readonly Report[]): ReportItemTab[] {
  return [...reports]
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    .map(report => ({ kind: 'report', id: report.id, title: report.title }))
}

/** The linked item a route names, for the tab row's underline. Any version in a report group
 *  activates that group's single report tab (keyed by its latest snapshot id). */
function itemTab(pathname: string, reports: readonly Report[]): Exclude<RunTab, string> | null {
  const [kind, key] = taskRouteSegments(pathname)
  const lower = kind?.toLowerCase()
  if (lower === 'report' && key !== undefined) {
    const group = findReportById(reports, key)
    return { kind: 'report', id: group?.id ?? key }
  }
  if ((lower !== 'pr' && lower !== 'issue') || key === undefined || !/^\d+$/.test(key)) return null
  return { kind: lower, number: Number(key) }
}

/** The header's tab: the side tab beside Session, else the route's. A linked item is the one the
 *  path names. */
function headerTab(page: TaskPage, item: Exclude<RunTab, string> | null): RunTab {
  const tab = page.side ?? page.route
  if (tab === 'pr' || tab === 'issue' || tab === 'report') return item ?? 'session'
  return tab === 'reader' ? 'session' : tab
}

/** The run header above the split, once the run has loaded (the routes show their own loading and
 *  error states below it). Session portals its Activity trigger into the header's status slot. */
function TaskHeaderFrame({ run, page, item, reportTabs, preview, question, onSwitch, children }: {
  run: ApiRun | undefined
  page: TaskPage
  item: Exclude<RunTab, string> | null
  reportTabs: ItemTab[]
  preview: boolean
  question: boolean
  onSwitch: (on: boolean) => void
  children: ReactNode
}) {
  const slots = useSessionHeaderSlots()
  // The reader of a worktree file has its own Back bar and no header, so it waits for no header.
  // The route decides, not the run: the gate mounts with the boundary's first render, before the
  // run loads, so no tab shows before its header.
  const header = page.route !== 'reader'
  // The header and the tab below it show together: no tab shows before its header, which would
  // push the tab down when the header arrives.
  return <SessionHeaderContext.Provider value={slots.value}>
    <Suspense fallback={page.main === 'session' ? <ThreadLoading /> : null}>
      {header && run ? <TaskHeader run={run} page={page} item={item} reportTabs={reportTabs} preview={preview} question={question} onSwitch={onSwitch} register={slots.register} onMarkedUnread={() => slots.value.markedUnread.current?.()} /> : null}
      {children}
      {header ? <RunHeaderGate /> : null}
    </Suspense>
  </SessionHeaderContext.Provider>
}

/** The run header, once its chunk has loaded; the gate holds the boundary until then. */
function TaskHeader({ run, page, item, reportTabs, preview, question, onSwitch, register, onMarkedUnread }: {
  run: ApiRun
  page: TaskPage
  item: Exclude<RunTab, string> | null
  reportTabs: ItemTab[]
  preview: boolean
  question: boolean
  onSwitch: (on: boolean) => void
  register: SessionHeaderRegister
  onMarkedUnread: () => void
}) {
  const headerModule = useSyncExternalStore(subscribeRunHeader, readRunHeader)
  if (!headerModule) return null
  const { RunHeader, TaskHeaderActivity } = headerModule
  const tab = headerTab(page, item)
  const interactive = tab !== 'overview'
  // One header per task: its rename draft and menus belong to that run, never to the next.
  // Every task tab fills the header's status slots with the unified Activity control: Session
  // portals it while mounted, and `TaskHeaderActivity` portals it on every other tab. While
  // Activity is already visible (whole page or side pane), it renders the same status and facts
  // as an inert chip without the chevron or popover.
  return <>
    <RunHeader
      key={run.id}
      run={run}
      tab={tab}
      sessionBeside={page.side !== null}
      pinned={page.main === 'session' || page.preview === 'main' || page.route === 'question'}
      activity={register}
      onMarkedUnread={onMarkedUnread}
      sidePane={page.switch === 'hidden' ? undefined : { on: page.switch === 'on', onChange: onSwitch }}
      previewTab={preview}
      questionTab={question}
      reportTabs={reportTabs}
    />
    {page.main !== 'session' && TaskHeaderActivity ? (
      <TaskHeaderActivity key={`activity:${run.id}`} run={run} interactive={interactive} />
    ) : null}
  </>
}

/** The live preview, one mount per task: a pane carried over from another task would reopen its target here. */
function LivePreview({ run, state, onClose }: { run: ApiRun; state: PreviewPaneState; onClose: () => void }) {
  return (
    <PreviewErrorBoundary onClose={onClose}>
      <Suspense fallback={<p role="status" className="p-6 text-sm text-muted-foreground">Opening the preview…</p>}>
        <PreviewPane
          key={run.id}
          run={run}
          servers={run.previewServers ?? []}
          request={state.request}
          onTarget={state.setTarget}
          onLive={state.setLive}
          onClose={onClose}
        />
      </Suspense>
    </PreviewErrorBoundary>
  )
}

/** Only with the feature on does the task view read its events for the agent's page, and only
 *  then do the server cards get a way to open Preview. One provider either way, so the feature's
 *  answer arriving never remounts the tab under it. */
function PreviewProvider({ id, enabled, pane, removed, shown, openPane, children }: {
  id: string | undefined
  enabled: boolean
  pane: PreviewPaneState
  removed: boolean
  shown: boolean
  openPane: (request: PreviewOpenRequest) => void
  children: ReactNode
}) {
  const agentLive = useAgentPageLive(enabled ? id : undefined)
  const value = useMemo(
    () => (enabled ? { open: shown, live: pane.live, port: pane.port, worktreeRemoved: removed, agentLive, openPane } : null),
    [enabled, shown, pane.live, pane.port, removed, agentLive, openPane],
  )
  return <PreviewPaneContext.Provider value={value}>{children}</PreviewPaneContext.Provider>
}
