import { XIcon } from '@/components/design-icons'
import { lazy, Suspense, useMemo, useRef, type ReactNode } from 'react'
import { Outlet, useLocation, useNavigate, useParams } from 'react-router'

import type { ApiRun } from '@open-mercato/cezar-api-client'

import { useHealth, useRun } from '@/api/queries'
import { useSessionLayoutOwner } from '@/components/shell-contexts'
import { Button } from '@/components/ui/button'
import { isTaskSessionPathname } from '@/lib/app-shell-route'
import { previewAvailable } from '@/lib/capabilities'

import { worktreeRelative } from '../file-links'

import { showsReviewGate } from '../review-gate'
import { useReportSource } from '../report-source'
import { ReportCardSourcesContext, useConversationReport } from '../report-selection'

import { PreviewSplit } from './preview-split'
import { PreviewPaneContext, splitPaneKind, SplitWorkbenchContext, usePreviewPaneState, worktreeRemoved, type PreviewPaneState, type SplitWorkbench } from './preview-state'
import { useAgentPageLive } from './use-agent-page-live'
import { SPLIT_WORKBENCH_QUERY, useMediaQuery } from './use-media-query'

const ReportReader = lazy(() => import('../../task-git/report-reader').then(module => { return { default: module.ReportReader } }))
/** Lazy like the thread chunk they share: the gate's mutations and notes box load with the first task view. */
const ReviewStrip = lazy(() => import('../review-strip').then(module => ({ default: module.ReviewStrip })))
const AcceptCelebration = lazy(() => import('../review-panel').then(module => ({ default: module.AcceptCelebration })))
/** The Changes tab's own chunk: only the split workbench loads it beside Session. */
const ChangesPane = lazy(() => import('../../task-git/task-changes').then(module => ({ default: module.ChangesPane })))

/** A stable split keeps the conversation mounted while reports and live preview share the pane.
 * Reports work at shipped defaults; only live preview reads the opt-in event stream. Below every
 * tab but the report reader, the review strip holds the review gate's actions while
 * `showsReviewGate` holds (hearsay-tools/squawk#4375); the accept celebration plays on every tab. */
export function TaskPreviewLayout() {
  const { id } = useParams<{ id: string }>()
  const run = useRun(id)
  const location = useLocation()
  const sessionTab = isTaskSessionPathname(location.pathname)
  useSessionLayoutOwner(sessionTab)
  const enabled = previewAvailable(useHealth().data)
  // One pane per task: another task starts from its own saved pane (hearsay-tools/cezarion#2077),
  // else closed. Only the pane state resets, so moving between tasks never remounts the tab (the
  // run header keeps its per-run state across it).
  const removed = run.data ? worktreeRemoved(run.data) : false
  const pane = usePreviewPaneState(id, removed)
  const report = useConversationReport(id)
  const source = useReportSource(id, report.selection?.artifactId, report.sourceRunId)
  const reader = report.selection ? <Suspense fallback={<p role="status">Loading report…</p>}>
    <ReportReader key={`${id}:${report.selection.artifactId}`} runId={source.data ?? id ?? ''}
      selection={{ artifactId: report.selection.artifactId }} fragment={location.hash} onBack={report.close} variant="pane" sourceLookup={source} />
  </Suspense> : undefined
  const { workbench, changes } = useSplitWorkbenchPane(run.data, pane, report, { previewOpen: enabled && pane.open, reportOpen: reader !== undefined, sessionTab })
  const content = enabled ? <PreviewProvider id={id} run={run.data} pane={pane} removed={removed} report={reader} changes={changes} sessionLayout={sessionTab}><Outlet /></PreviewProvider>
    : <PreviewSplit run={run.data} state={{ ...pane, open: false }} report={reader} changes={changes} sessionLayout={sessionTab}><Outlet /></PreviewSplit>
  // The full-screen report reader has its own Back bar and no task tabs.
  const reviewRun = run.data && showsReviewGate(run.data) && !REPORT_ROUTE.test(location.pathname) ? run.data : undefined
  return <ReportCardSourcesContext.Provider value={report.registry}>
    <SplitWorkbenchContext.Provider value={workbench}>
      <div data-slot="task-layout" data-session-layout={sessionTab ? '' : undefined}>
        {content}
        {reviewRun ? <Suspense fallback={null}><ReviewStrip key={reviewRun.id} run={reviewRun} /></Suspense> : null}
      </div>
    </SplitWorkbenchContext.Provider>
    {run.data ? <Suspense fallback={null}><AcceptCelebration key={run.data.id} status={run.data.status} /></Suspense> : null}
  </ReportCardSourcesContext.Provider>
}

const REPORT_ROUTE = /\/report\/?$/
const CHANGES_ROUTE = /\/tasks\/[^/]+\/changes\/?$/

/**
 * The split workbench (hearsay-tools/squawk#4375): from 1280 px, with the workbench on, Session
 * shows the task's Changes pane on the right. Below 1280 px, on another tab or while live preview
 * or a report holds the pane, the pane does not show and the saved choice stays as it is.
 */
function useSplitWorkbenchPane(run: ApiRun | undefined, pane: PreviewPaneState, report: ReturnType<typeof useConversationReport>, open: { previewOpen: boolean; reportOpen: boolean; sessionTab: boolean }) {
  const location = useLocation()
  const navigate = useNavigate()
  const wide = useMediaQuery(SPLIT_WORKBENCH_QUERY, false)
  const revealRef = useRef<((path: string) => boolean) | null>(null)
  const paneRun = wide && open.sessionTab && pane.changes ? run : undefined
  const showing = paneRun !== undefined && splitPaneKind({ report: open.reportOpen, preview: open.previewOpen, changes: true }) === 'changes'
  const { setChanges } = pane
  const close = report.close
  const workbench = useMemo<SplitWorkbench>(() => ({
    available: wide,
    showing,
    setOn: (on) => {
      setChanges(on)
      if (!on) return
      // The pane sits beside Session: the Changes tab hands over to it; a report there closes.
      if (CHANGES_ROUTE.test(location.pathname)) void navigate(location.pathname.replace(/\/changes\/?$/, ''))
      else if (open.reportOpen) close()
    },
    revealChange: (path) => showing && (revealRef.current?.(worktreeRelative(path, run?.worktreePath)) ?? false),
  }), [wide, showing, setChanges, location.pathname, navigate, open.reportOpen, close, run?.worktreePath])
  const changes = paneRun ? <div data-slot="changes-split-pane" data-scroll-root className="h-full overflow-y-auto overscroll-contain">
    <div className="flex items-center justify-between gap-2 border-b border-border bg-background ps-4 pe-1 md:ps-9">
      <h2 className="text-xs font-semibold">Changes</h2>
      <Button variant="ghost" size="icon" aria-label="Close split view" onClick={() => workbench.setOn(false)}>
        <XIcon aria-hidden="true" />
      </Button>
    </div>
    <div className="pt-4">
      <Suspense fallback={<p role="status" className="p-6 text-sm text-muted-foreground">Loading changes…</p>}>
        <ChangesPane key={paneRun.id} run={paneRun} revealRef={revealRef} />
      </Suspense>
    </div>
  </div> : undefined
  return { workbench, changes }
}


/** Only with the feature on does the task view read its events for the agent's page. */
function PreviewProvider({ id, run, pane, removed, children, report, changes, sessionLayout }: {
  id: string | undefined
  run: ApiRun | undefined
  pane: PreviewPaneState
  removed: boolean
  children: ReactNode
  report: ReactNode
  changes: ReactNode
  sessionLayout: boolean
}) {
  const agentLive = useAgentPageLive(id)
  const value = useMemo(() => ({ ...pane, worktreeRemoved: removed, agentLive }), [pane, removed, agentLive])
  return (
    <PreviewPaneContext.Provider value={value}>
      <PreviewSplit run={run} state={pane} report={report} changes={changes} sessionLayout={sessionLayout}>
        {children}
      </PreviewSplit>
    </PreviewPaneContext.Provider>
  )
}
