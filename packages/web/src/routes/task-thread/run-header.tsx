import { SquawkCode } from '@/components/squawk-code'
import './run-header.css'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ArchiveRestoreIcon, ExternalLinkIcon, FileTextIcon, MailIcon, PanelRightIcon, PencilIcon, PinOffIcon } from 'lucide-react'
import { ArchiveIcon, CopyIcon, PinIcon, Trash2Icon, XIcon } from '@/components/design-icons'
import { useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { Link, useNavigate } from '@/lib/project-router'

import { deleteRun } from '@/api/client'
import { useHostOffline } from '@/api/host-connection'
import {
  queryKeys,
  useMarkRunUnseen,
  usePatchRun,
  usePinRun,
  useRunHandoff,
  useRuns,
} from '@/api/queries'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { TitleEditInput, useTitleEditor } from '@/components/editable-title'
import { Pill } from '@/components/pill'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { ReferenceInline } from '@/components/reference-chip'
import { ReferenceStatusProvider } from '@/components/reference-status'
import { TabLink } from '@/components/tab-link'
import { MobileRunBarPortal, useIsDesktopViewport, useMobileRunBarSlot } from '@/components/mobile-run-bar'
import { Count } from '@/components/data-primitives'
import { StatusDot } from '@/components/status-dot'
import type { NeedsYouTab } from './preview/needs-you'
import { usePreviewPane } from './preview/preview-state'
import { useStickyRunHeader } from './sticky-run-header'
import type { SessionHeaderRegister } from './session-header'
export { TaskHeaderActivity } from './run-activity-header'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { toast } from '@/components/ui/toaster'
import { deriveAttention } from '@/lib/attention'
import { ARCHIVED_STATUS } from '@/lib/status-semantics'
import { queuePositions, runTitle } from '@/lib/task-groups'
import { taskItemTabs, type TaskItemTab } from '@/lib/tasks-table'
import { cn } from '@/lib/utils'

import { ArchiveButton, ArchiveConfirmDialog, archiveActionLabel, useArchiveRun } from './archive-action'
import { CompletionStatus } from './completion-status'
import { DeleteWorkerFamilyNote } from './delete-worker-family'
import { WatchingPrPill } from './standing-pr-watch'
import { runStatusLine, statusLineText } from './run-status'
import { OpenInMenuForRun, copyToClipboard, useHasOpenInTargets, useResumeInTerminal, useRunReferenceRequests } from './run-workspace'
import { NotifyingStatus, handoffMenuItems, useHandoff } from './handoff-action'
import { TaskMenu, taskSettingsItem, type TaskMenuGroup, type TaskMenuItem } from './task-menu'
import { Markdown } from './markdown'
import { TaskFileScope } from './task-file-scope'
import { resumeHint, runActionFlags } from './run-actions'
import { CompactParentTaskLink, ParentTaskLink, ProposedByLink, useProposedByMenuItems } from './parent-task-link'
import { ownsDirectory } from '@open-mercato/cezar-api-client/contract/delegation'
import { itemKey, sameItemTab, useItemTabFit, visibleItemTabs } from './item-tab-fold'

/**
 * The run header (spec §"Task thread" → Header): editable title + status pill, the meta line,
 * the Session | Changes | Files tabs with the action bar — the header region above the thread.
 * Session activity controls live in the activity dock above the composer. The header stays on
 * screen on every tab: Session scrolls under it, and a tab that scrolls with the page sticks it to
 * the top (`useStickyRunHeader`), with the tab's own sticky chrome parked below it. Opaque
 * `bg-background` so thread text does not show through; `z-20` parks it below any shell top bar
 * and above the transcript.
 *
 * Two deliberate omissions, both seams rather than gaps:
 *  - **VS Code** (spec: `POST /api/runs/:id/open-in-editor`) — the endpoint does not exist yet;
 *    R5 adds it driver-detected. Faking the button against nothing would be dishonest.
 *  - **Hosted mode** (spec §"Deployment modes"): when R5's `capabilities.localHandoff` lands in
 *    `/api/health`, Terminal (and VS Code) must disappear entirely and the resume hint must drop
 *    its `cd`. Today's HealthResponse carries no such field, so Terminal renders per current
 *    (local-only) behavior — the gate goes in where the flags are read, `runActionFlags` callers.
 */
/** A report the task published (hearsay-tools/squawk#4744), by its id: a linked item like a PR. */
export type ReportTabRef = { kind: 'report'; id: string }
/** A report's tab in the row, with the report title as its label. */
export type ReportItemTab = ReportTabRef & { title: string }
/** A linked item's tab: a linked issue or PR (hearsay-tools/cezarion#692), or a report. */
export type ItemTab = TaskItemTab | ReportItemTab

/** Which run-detail tab this header instance sits above — drives the active underline.
 *  A prop rather than a route match so the header stays testable with a bare render. An object
 *  is one of the task's linked items: an issue, a PR (hearsay-tools/cezarion#692) or a report. */
export type RunTab = 'session' | 'overview' | 'changes' | 'commits' | 'files' | 'preview' | 'needs-you' | TaskItemTab | ReportTabRef

const itemTabPath = (runId: string, tab: ItemTab) => `/tasks/${runId}/${tab.kind}/${tab.kind === 'report' ? encodeURIComponent(tab.id) : tab.number}`

/** An item tab's content: the shared reference grammar (mark with its problem badge, `#n`) in the state
 *  colour. The kind word is screen-reader text, so the accessible name is "Pull request #801"
 *  while the row stays as short as the design draws.
 *  A report shows its title, cut to a short width so the row keeps its height. */
function ItemTabLabel({ tab }: { tab: ItemTab }) {
  if (tab.kind === 'report') return (
    <>
      <FileTextIcon aria-hidden="true" className="mr-1 size-3.5 shrink-0" />
      <span className="sr-only">Report</span>{' '}
      <span data-slot="report-tab-title" className="max-w-40 truncate" title={tab.title}>{tab.title}</span>
    </>
  )
  return (
    <ReferenceInline kind={tab.kind === 'pr' ? 'PR' : 'Issue'} number={tab.number}>
      {/* The space stays OUTSIDE the sr-only span: accname drops it from inside, and the visible
          run trims it at the line start, so it lands in the name alone. */}
      <span><span className="sr-only">{tab.kind === 'pr' ? 'Pull request' : 'Issue'}</span> #{tab.number}</span>
    </ReferenceInline>
  )
}

/**
 * The Preview tab's name (hearsay-tools/cezarion#781, hearsay-tools/squawk#4695): `Preview`,
 * `Preview :5173`, `Preview :5173 +1`. The entries are the registered servers and, while an agent
 * drives the task's browser, the agent's page (hearsay-tools/cezarion#784): alone it reads
 * `Preview · agent`, beside servers it counts in the `+N`. The tab only shows the preview, on the
 * saved target or on the chooser. It never asks to run a command; that approval lives on the card
 * and in the pane.
 */
export function previewTabLabel(servers: readonly { port: number }[], agentLive: boolean): string {
  const first = servers[0]
  const entries = servers.length + (agentLive ? 1 : 0)
  if (!first) return agentLive ? 'Preview · agent' : 'Preview'
  return `Preview :${first.port}${entries > 1 ? ` +${entries - 1}` : ''}`
}

/** The Preview tab: the word, the port in the quiet count slot, and the dot while frames flow. */
function PreviewTab({ run, active, replace }: { run: ApiRun; active: boolean; replace: boolean }) {
  const pane = usePreviewPane()
  const label = previewTabLabel(run.previewServers ?? [], pane?.agentLive === true)
  const detail = label.slice('Preview'.length).trim()
  return (
    <TabLink to={`/tasks/${run.id}/preview`} active={active} replace={replace} label={label} count={detail || undefined}>
      Preview
      {pane?.live ? <StatusDot tone="success" aria-hidden="true" data-slot="preview-live-dot" className="ml-1.5" /> : null}
    </TabLink>
  )
}

/**
 * The side-pane switch (hearsay-tools/squawk#4695): the one control at the end of the tab row,
 * from 1280 px, on every tab that can show in the side pane. Pressed while the side pane is on.
 */
function SidePaneSwitch({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      data-slot="side-pane-switch"
      className={cn(on && 'bg-muted text-accent-text')}
      aria-pressed={on}
      aria-label="Side pane"
      title={on ? 'Show Session alone' : 'Show Session beside this tab'}
      onClick={() => onChange(!on)}
    >
      <PanelRightIcon aria-hidden="true" />
    </Button>
  )
}

/** The word above the title naming the session kind (worker / parent / task). */
function sessionKindLabel(delegation: ApiRun['delegation']): string {
  return delegation?.role === 'worker' ? 'Worker session' : delegation?.role === 'root' ? 'Parent session' : 'Task session'
}

/** A worker session links back to the run that started it, its supervisor: the root task, or the
 *  worker that started it. Full-width under the title, compact inside the phone top bar
 *  (hearsay-tools/cezarion#621). */
function WorkerParentLink({ run, compact = false }: { run: ApiRun; compact?: boolean }) {
  if (run.delegation?.role !== 'worker') return null
  const id = run.delegation.supervisorRunId ?? run.delegation.parentRunId
  return compact ? <CompactParentTaskLink id={id} /> : <ParentTaskLink id={id} />
}

/** Provenance row under the title; the phone top bar moves it into the "⋯" menu instead. */
function HeaderProposedBy({ run, phoneBar }: { run: ApiRun; phoneBar: boolean }) {
  return run.proposedByRunId && !phoneBar ? <ProposedByLink id={run.proposedByRunId} /> : null
}

/** #281: Archive out of the kebab row, into one fixed header slot on all four tabs, so switching
 *  between Session, Changes, Commits and Files never moves it. A blocker shows the same manual
 *  Archive control beside its reason instead. Phones keep it in the kebab. */
/** Desktop header status slot: holds the portaled Activity control (`session-header.tsx`) when
 *  mounted inside `TaskPreviewLayout`, or a fallback static status pill for bare renders. Each
 *  is a `run-status-slot`, which takes the width the title leaves and puts its content beside
 *  the actions (`run-header.css`). */
function DesktopHeaderStatus({
  isDesktop,
  activitySlot,
  attention,
  statusLine,
  hostOffline,
}: {
  isDesktop: boolean
  activitySlot: SessionHeaderRegister['desktop'] | undefined
  attention: ReturnType<typeof deriveAttention>
  statusLine: ReturnType<typeof runStatusLine>
  hostOffline: boolean
}) {
  if (isDesktop && activitySlot) return <span ref={activitySlot} data-slot="run-status-slot" className="hidden" />
  return (
    <span data-slot="run-status-slot" className="hidden">
      <Pill
        dot={attention.tone}
        shape={attention.shape}
        pulse={attention.pulse && !hostOffline}
        className="min-h-9 gap-1.5 border border-border/60 bg-card px-3 py-1 text-[12px] text-foreground"
      >
        {statusLineText(statusLine)}
      </Pill>
    </span>
  )
}

function headerArchiveButton(run: ApiRun, flags: ReturnType<typeof runActionFlags>, isDesktop: boolean) {
  return isDesktop && !run.archiveBlocker && flags.archive ? <ArchiveButton run={run} /> : null
}

function NotLivePill({ offline, className }: { offline: boolean; className?: string | undefined }) {
  if (!offline) return null
  return (
    <Pill data-slot="host-not-live-pill" dot="neutral" shape="ring" className={className}>
      Not live
    </Pill>
  )
}

function ArchivedPill({ archived, className }: { archived?: boolean | undefined; className?: string | undefined }) {
  if (!archived) return null
  return (
    <Pill data-slot="run-archived-pill" dot={ARCHIVED_STATUS.tone} shape={ARCHIVED_STATUS.shape} className={className}>
      {ARCHIVED_STATUS.label}
    </Pill>
  )
}

/** The auto-archive provenance line: shown only when the run is archived right now by the
 *  PR-merge automation and the stamp still matches this archive event. */
function AutoArchiveNote({ run }: { run: ApiRun }) {
  return run.archived && run.autoArchive?.reason === 'pull-requests-merged' && run.autoArchive.archivedAt === run.archivedAt
    ? <p data-slot="auto-archive-reason" className="text-[13px] text-muted-foreground">Archived automatically after all associated PRs merged.</p>
    : null
}

/** The phone status line under the title (hearsay-tools/squawk#4581): holds the portaled
 *  Activity control on every task tab (or the fallback static status pill on bare renders), then
 *  the Archived pill and the notifying mark. One line that never wraps: the facts leave first.
 *  The room is the column's width, which the facts measure against (`MOBILE_STATUS_ROOM`). */
function MobileStatusLine({ run, statusLine, activitySlot, hostOffline }: {
  run: ApiRun
  statusLine: ReturnType<typeof runStatusLine>
  activitySlot: SessionHeaderRegister['mobile'] | undefined
  hostOffline: boolean
}) {
  const { attention } = statusLine
  return (
    <span data-slot="mobile-status-room" className="flex min-w-0">
      <span className="inline-flex max-w-full min-w-0 items-center gap-1.5">
        {activitySlot ? <span ref={activitySlot} data-slot="mobile-activity-slot" className="contents" /> : (
          <Pill data-slot="mobile-run-status" dot={attention.tone} shape={attention.shape} pulse={attention.pulse && !hostOffline} className="min-w-0 px-2 py-px text-xs leading-4"><span className="truncate">{statusLine.label}</span></Pill>
        )}
        <NotLivePill offline={hostOffline} className="shrink-0 px-2 py-px text-xs leading-4" />
        <ArchivedPill archived={run.archived} className="shrink-0 px-2 py-px text-xs leading-4" />
        <NotifyingStatus run={run} />
      </span>
    </span>
  )
}

/** The row scrolls sideways on one line (`data-scrolls`): always below md (hearsay-tools/cezarion#692),
 *  and on desktop when it does not fit even after the fold (hearsay-tools/squawk#4799, planner
 *  decision 2026-12-03). A scroll container clips the tabs' `-mb-px` overlap, so the divider moves
 *  into an inset shadow and the underline sits ON it, as on the row that does not scroll. The end
 *  fade is `[data-overflow-end]` (run-header.css); desktop hides the scrollbar. */
const ROW_SCROLL = 'data-[scrolls]:overflow-x-auto data-[scrolls]:border-b-0 data-[scrolls]:shadow-[inset_0_-1px_0_var(--border)] data-[scrolls]:[&>*]:mb-0 md:data-[scrolls]:[scrollbar-width:none]'

/** The "+N" menu of the linked items that fold. The measuring render (never painted) shows the
 *  trigger with the largest count it can hold, `count`, so the fold leaves room for it. */
function MoreItemTabs({ runId, overflow, measuring, count, replace }: { runId: string; overflow: ItemTab[]; measuring: boolean; count: number; replace: boolean }) {
  const shown = measuring ? count : overflow.length
  if (shown === 0) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        data-slot="run-tabs-more"
        aria-label={`${shown} more linked items`}
        className="-mb-px flex h-8 items-center rounded-t-md border-b-2 border-transparent px-3 text-[13px] font-medium text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground max-md:min-h-tap max-md:px-3.5 max-md:text-[13.5px]"
      >
        +{shown}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {overflow.map((item) => (
          <DropdownMenuItem key={itemKey(item)} asChild>
            <Link to={itemTabPath(runId, item)} replace={replace}>
              <ItemTabLabel tab={item} />
            </Link>
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const NO_REPORTS: ReportItemTab[] = []

/** The linked items that fold into "+N", and the reports the `Reports · N` tab groups: none
 *  below two reports, where a lone report stays a linked item. */
function useHeaderItemTabs(run: ApiRun, repoBase: string | undefined, reportTabs: ItemTab[] | undefined): { itemTabs: ItemTab[]; reports: ReportItemTab[] } {
  return useMemo(() => {
    const reports = (reportTabs ?? []).filter((item): item is ReportItemTab => item.kind === 'report')
    const grouped = reports.length >= 2
    return { itemTabs: [...taskItemTabs(run, repoBase), ...(grouped ? [] : reports)], reports: grouped ? reports : NO_REPORTS }
  }, [run, repoBase, reportTabs])
}

/** The published reports as one tab, `Reports · N`, from two reports on (hearsay-tools/squawk#5137):
 *  a tab per report pushed the row past eight tabs and cut every title short. The menu lists each
 *  report by its full title; the tab takes the underline while any report is open. */
function ReportsTab({ runId, reports, active, replace }: { runId: string; reports: ReportItemTab[]; active: ReportTabRef | null; replace: boolean }) {
  const open = active ? reports.find((report) => sameItemTab(report, active)) : undefined
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        data-slot="run-tabs-reports"
        aria-label={open ? `Reports, ${reports.length}, showing ${open.title}` : `Reports, ${reports.length}`}
        aria-current={open ? 'page' : undefined}
        className={cn(
          '-mb-px flex h-8 items-center rounded-t-md border-b-2 px-3 text-[13px] font-medium focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-link-foreground max-md:min-h-tap max-md:px-2 max-md:text-[13.5px]',
          open ? 'border-foreground font-semibold text-foreground' : 'border-transparent text-muted-foreground hover:bg-muted hover:text-foreground',
        )}
      >
        <FileTextIcon aria-hidden="true" className="mr-1 size-3.5 shrink-0" />
        Reports{' '}
        <span data-slot="tab-count" className="ml-0.5 text-xs font-normal text-soft-foreground">· {reports.length}</span>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="max-w-[min(28rem,calc(100vw-2rem))]">
        {reports.map((report) => {
          const current = report === open
          return (
            <DropdownMenuItem key={itemKey(report)} asChild className={cn('items-start', current && 'font-semibold')}>
              <Link to={itemTabPath(runId, report)} replace={replace} aria-current={current ? 'page' : undefined}>
                <FileTextIcon aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                <span data-slot="report-menu-title" className="min-w-0 whitespace-normal">{report.title}</span>
              </Link>
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function NeedsYouLink({ runId, active, replace, needsYouTab }: {
  runId: string
  active: boolean
  replace: boolean
  needsYouTab: NeedsYouTab
}) {
  return (
    <TabLink
      to={`/tasks/${runId}/needs-you`}
      active={active}
      replace={replace}
      label={`Needs you, ${needsYouTab.count} ${needsYouTab.count === 1 ? 'item' : 'items'}${needsYouTab.blocking ? ', blocking' : ''}`}
    >
      Needs you
      <Count value={needsYouTab.count} variant="badge" className="ml-1.5" />
      {needsYouTab.blocking ? <StatusDot tone="pending" aria-hidden="true" data-slot="needs-you-tab-dot" className="ml-1.5" /> : null}
    </TabLink>
  )
}

function badgeSignature(items: NeedsYouTab | undefined) {
  return items ? `${items.count}:${String(items.blocking)}` : ''
}

/** The Session | [Needs you] | Activity | Changes | Commits | Files | Preview tab row plus the
 *  linked item tabs (hearsay-tools/cezarion#692): the inline tabs and the "+N" overflow menu,
 *  with scroll-into-view for the active tab, which can sit past the right edge of the
 *  sideways-scrolling row. */
function RunTabs({ run, tab, sessionBeside, previewTab, needsYouTab, activeItem, itemTabs, reports, phoneBar, isDesktop, actions, sidePaneOn }: {
  run: ApiRun
  /** The side-pane switch at the row's end (hearsay-tools/squawk#4695): the only control there. */
  actions?: ReactNode
  tab: RunTab
  /** Session shows on the left beside the side tab: its tab keeps a neutral underline. */
  sessionBeside: boolean
  /** The Preview tab shows: the run has a worktree and the host can preview. */
  previewTab: boolean
  needsYouTab: NeedsYouTab | undefined
  activeItem: TaskItemTab | ReportTabRef | null
  /** The linked items in tab order: they fold into "+N" together. */
  itemTabs: ItemTab[]
  /** Two or more reports: one `Reports · N` tab after the linked items, which never folds. */
  reports: ReportItemTab[]
  phoneBar: boolean
  isDesktop: boolean
  /** The side-pane switch is on: its width can change with it. */
  sidePaneOn?: boolean | undefined
}) {
  // Below md the tab row scrolls sideways rather than wrapping, so a tab can sit past the right
  // edge. The one the reader is on is brought into view — it may have been in the "+N" menu.
  const tabRowRef = useRef<HTMLDivElement>(null)
  // From md the row stays on one line (hearsay-tools/squawk#4799): the linked items fold into
  // "+N" by the room the row has, up to the count rule; the parts before and after them never fold.
  const itemBadge = badgeSignature(needsYouTab)
  const layout = `${String(tab)}|${String(previewTab)}|${itemBadge}|${run.diffStat?.files ?? 0}|${actions ? String(sidePaneOn) : 'none'}|${reports.length}`
  const fit = useItemTabFit(tabRowRef, itemTabs, activeItem, layout, isDesktop)
  const { inline: inlineItemTabs, overflow: overflowItemTabs } = visibleItemTabs(itemTabs, activeItem, fit.max)
  // The row scrolls sideways below md, and on desktop when it does not fit even after the fold.
  const scrolls = !isDesktop || fit.scrolls
  const [overflowEnd, setOverflowEnd] = useState(false)
  useEffect(() => {
    const row = tabRowRef.current
    if (!row || !scrolls) { setOverflowEnd(false); return }
    const update = () => setOverflowEnd(row.scrollWidth - row.clientWidth - row.scrollLeft > 1)
    const observer = new ResizeObserver(update)
    observer.observe(row)
    for (const child of row.children) observer.observe(child)
    row.addEventListener('scroll', update, { passive: true })
    update()
    return () => { observer.disconnect(); row.removeEventListener('scroll', update) }
  }, [scrolls, inlineItemTabs, overflowItemTabs, run.diffStat?.files, previewTab, itemBadge])
  // The header stays mounted across a task's tabs, so the row keeps its scroll: whichever tab is
  // active comes into view, at either end (a linked item or Preview past the edge, Session back
  // from there). Keyed by the inline tab set and Preview's presence too: a URL-only reference
  // becomes a tab only once `repoBase` resolves, and Preview only once health loads, so the active
  // link can appear after mount (review g3 #2). Each active link scrolls into view once: a tab
  // that joins later leaves the row where the reader put it (hearsay-tools/squawk#4908).
  const activeKey = activeItem ? itemKey(activeItem) : String(tab)
  const tabSignature = `${inlineItemTabs.map(itemKey).join(',')}|${String(previewTab)}|${itemBadge}|${reports.length}`
  const scrolledTab = useRef<Element | null>(null)
  useEffect(() => {
    if (!scrolls) { scrolledTab.current = null; return }
    const current = tabRowRef.current?.querySelector('[aria-current="page"]') ?? null
    if (!current || current === scrolledTab.current) return
    scrolledTab.current = current
    current.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeKey, tabSignature, scrolls])
  return (
    <div
      ref={tabRowRef}
      data-slot="run-tabs"
      data-phone-bar={phoneBar || undefined}
      data-overflow-end={overflowEnd || undefined}
      data-scrolls={scrolls || undefined}
      className={cn(
        'relative flex flex-nowrap items-end gap-1 border-b border-border md:mt-5 [&>*]:shrink-0 max-md:gap-0 max-md:[&>a]:min-h-tap max-md:[&>a]:px-2 max-md:[&>a]:text-[13.5px]',
        ROW_SCROLL,
        phoneBar ? 'mt-0' : 'mt-3',
      )}
    >
      {/* Below md (hearsay-tools/cezarion#621): 13.5px labels and quiet counts, tabs spread across the row. The 44px
          floor stays — the touch-target sweep measures these links — so the design's 40px is the
          visual weight of the row, not a smaller hit area. The Changes count is phone-only (desktop tabs are unchanged). Counts come only from data the record
          already carries: the changed-file tally. A commit count is not on the record, and one
          more query for a badge is not worth it, so Commits shows none. */}
      {/* Below md the row scrolls sideways instead of wrapping (hearsay-tools/cezarion#692): item tabs can push it past
          the viewport, and a wrapped second row of tabs reads as a second tab bar (`ROW_SCROLL`). */}
      <TabLink to={`/tasks/${run.id}`} active={tab === 'session'} replace={phoneBar} className={sessionBeside ? 'border-soft-foreground text-foreground' : undefined}>
        Session
      </TabLink>
      {/* Directly after Session so it stays reachable without scrolling on narrow screens. */}
      {needsYouTab ? <NeedsYouLink runId={run.id} active={tab === 'needs-you'} replace={phoneBar} needsYouTab={needsYouTab} /> : null}
      <TabLink to={`/tasks/${run.id}/overview`} active={tab === 'overview'} replace={phoneBar}>
        Overview
      </TabLink>
      <TabLink to={`/tasks/${run.id}/changes`} active={tab === 'changes'} replace={phoneBar} count={run.diffStat && run.diffStat.files > 0 ? run.diffStat.files : undefined}>
        Changes
      </TabLink>
      <TabLink to={`/tasks/${run.id}/commits`} active={tab === 'commits'} replace={phoneBar}>
        Commits
      </TabLink>
      <TabLink to={`/tasks/${run.id}/files`} active={tab === 'files'} replace={phoneBar}>
        Files
      </TabLink>
      {previewTab ? <PreviewTab run={run} active={tab === 'preview'} replace={phoneBar} /> : null}
      {inlineItemTabs.map((item) => (
        <TabLink
          key={itemKey(item)}
          to={itemTabPath(run.id, item)}
          active={activeItem !== null && sameItemTab(item, activeItem)}
          replace={phoneBar}
        >
          <ItemTabLabel tab={item} />
        </TabLink>
      ))}
      <MoreItemTabs runId={run.id} overflow={overflowItemTabs} measuring={fit.measuring} count={itemTabs.length} replace={phoneBar} />
      {reports.length > 0 ? <ReportsTab runId={run.id} reports={reports} active={activeItem?.kind === 'report' ? activeItem : null} replace={phoneBar} /> : null}
      {actions ? (
        <span data-slot="run-tab-actions" className="ml-auto flex shrink-0 items-center gap-2.5 self-center">
          {actions}
        </span>
      ) : null}
    </div>
  )
}

export function RunHeader({
  run,
  tab = 'session',
  sessionBeside,
  pinned,
  onMarkedUnread,
  activity,
  sidePane,
  previewTab,
  needsYouTab,
  reportTabs,
}: {
  run: ApiRun
  tab?: RunTab
  /** The side pane shows: Session on the left, `tab` on the right. */
  sessionBeside?: boolean
  /** The page below is bounded to the main's height (Session, a whole-page Preview): the header
   *  closes it off with a border. */
  pinned?: boolean
  /** Fired the moment "Mark unread" is invoked, BEFORE the mutation — Session uses it to
   *  suppress its auto-mark-read effect for the rest of the visit (#775). */
  onMarkedUnread?: (() => void) | undefined
  /** Session is mounted: the status slots Session portals its Activity triggers into replace the
   *  static status pill (`session-header.tsx`). */
  activity?: SessionHeaderRegister | undefined
  /** The side-pane switch, where it renders (from 1280 px, on a tab with a side-pane layout). */
  sidePane?: { on: boolean; onChange: (on: boolean) => void } | undefined
  /** The Preview tab shows: the run has a worktree and the host can preview. */
  previewTab?: boolean
  needsYouTab?: NeedsYouTab | undefined
  /** One tab per report the task published, newest first (hearsay-tools/squawk#4744). */
  reportTabs?: ItemTab[] | undefined
}) {
  const attention = deriveAttention(run)
  const flags = runActionFlags(run)
  const [notesOpen, setNotesOpen] = useState(false)
  const [openChooser, setOpenChooser] = useState(false)
  const actions = useRunActions(run, onMarkedUnread)
  // The phone renames from the run actions menu (hearsay-tools/squawk#4581): the menu starts the
  // editor that the top bar's title anchors, and focus returns to the menu's button.
  const titleEditor = useRunTitleEditor(run)
  const kebabRef = useRef<HTMLButtonElement>(null)
  const headerRef = useRef<HTMLElement>(null)
  useStickyRunHeader(headerRef, !pinned)

  // The queue position a parked run shows in its pill ("queued #2"). Reads the shared runs-list
  // query — already warm from the sidebar quick-list — because position is a property of the
  // whole queue, not of this record.
  const runs = useRuns()
  const queuePosition =
    run.status === 'queued' ? queuePositions(runs.data ?? []).get(run.id) : undefined
  // One status line for the pill and the Session activity card (hearsay-tools/cezarion#1333).
  const statusLine = runStatusLine(run, { queuePosition })

  // Below md, on a pushed task route, the shell's top bar carries the title, state line and run
  // actions (#621), so this header drops its own copy. Both halves are required: the slot exists
  // only inside the shell, and only phone width shows the bar — a bare render or a desktop
  // viewport keeps the header exactly as it was.
  const mobileSlot = useMobileRunBarSlot()
  const isDesktop = useIsDesktopViewport()
  const barSlot = mobileSlot !== null && !isDesktop ? mobileSlot : null
  // Below md the facets swap in place, so Back from the pushed screen returns to the list the
  // user came from rather than stepping through every tab they visited; desktop keeps its history.
  const phoneBar = barSlot !== null
  // One status batch for the whole header: the item tabs' glyphs read it (#692), and the Session
  // activity card's chips share the same registry entry.
  const { referenceProjectId, repoBase, requests: referenceRequests } = useRunReferenceRequests(run)
  // The linked own-repo issues and PRs, one tab each after Files (hearsay-tools/cezarion#692), then the reports
  // (hearsay-tools/squawk#4744). They fold into "+N" together; the fixed tabs never move. Two or more
  // reports leave the fold for one `Reports · N` tab (hearsay-tools/squawk#5137).
  const { itemTabs, reports } = useHeaderItemTabs(run, repoBase, reportTabs)
  const activeItem = typeof tab === 'object' ? tab : null
  const hostOffline = useHostOffline()
  const actionsKebab = (
    <ActionsKebab
      run={run}
      actions={actions}
      triggerRef={kebabRef}
      onRename={phoneBar ? titleEditor.editor.begin : undefined}
      onOpenChooser={() => setOpenChooser(true)}
      proposedByInMenu={phoneBar}
      onToggleNotes={() => setNotesOpen((open) => !open)}
    />
  )

  const archiveButton = headerArchiveButton(run, flags, isDesktop)

  return (
    <ReferenceStatusProvider projectId={referenceProjectId} repoBase={repoBase} requests={referenceRequests}>
    <header
      ref={headerRef}
      data-slot="run-header"
      data-sticky={pinned || undefined}
      className={cn(
        // Pushed phone screen: the facet tabs sit directly under the shell's top bar (#621), so
        // the header has no top padding of its own there.
        'z-20 shrink-0 border-b border-border bg-background px-4 md:px-9 md:pt-7',
        // A page that scrolls with the shell's main keeps the header, and its tabs, at the top.
        pinned ? 'relative' : 'sticky top-0',
        phoneBar ? 'pt-0' : 'pt-[18px]',
      )}
    >
      <AutoArchiveNote run={run} />
      <CompletionStatus run={run} />
      <div className="w-full">
        <WorkerParentLink run={run} />
        <HeaderProposedBy run={run} phoneBar={phoneBar} />
        {/* Pushed phone screen (#621): the shell's top bar carries back, the title with the
            status line under it and the run actions. The header below is the tab row
            alone (hearsay-tools/squawk#4581). The full status line, with its next check, stays
            in Session activity (hearsay-tools/cezarion#1333). */}
        {barSlot ? (
          <MobileRunBarPortal slot={barSlot}>
            <SquawkCode heading code={run.squawkCode} />
            <MobileRunTitle
              run={run}
              title={titleEditor}
              returnFocus={kebabRef}
              status={<MobileStatusLine run={run} statusLine={statusLine} activitySlot={activity?.mobile} hostOffline={hostOffline} />}
            />
            <WorkerParentLink run={run} compact />
            {actionsKebab}
          </MobileRunBarPortal>
        ) : (
          <div data-slot="run-title-row" className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 md:flex-nowrap">
            <p data-slot="session-kind" className="text-[12px] font-semibold tracking-[0.14em] text-muted-foreground uppercase md:hidden">
              {sessionKindLabel(run.delegation)}
            </p>
            <SquawkCode heading code={run.squawkCode} />
            <EditableTitle run={run} />
            <DesktopHeaderStatus
              isDesktop={isDesktop}
              activitySlot={activity?.desktop}
              attention={attention}
              statusLine={statusLine}
              hostOffline={hostOffline}
            />
            <NotLivePill offline={hostOffline} className="max-md:hidden" />
            <WatchingPrPill run={run} className="shrink-0 max-md:hidden" />
            <ArchivedPill archived={run.archived} className="max-md:hidden" />
            <NotifyingStatus run={run} className="max-md:hidden" />
            <span className="ml-auto flex shrink-0 items-center gap-1 md:gap-2.5">
              {archiveButton}
              {actionsKebab}
            </span>
          </div>
        )}

        {phoneBar && <WatchingPrPill run={run} className="mt-2" />}

        <RunTabs
          run={run}
          tab={tab}
          sessionBeside={sessionBeside === true}
          previewTab={previewTab === true}
          needsYouTab={needsYouTab}
          activeItem={activeItem}
          itemTabs={itemTabs}
          reports={reports}
          phoneBar={phoneBar}
          isDesktop={isDesktop}
          actions={barSlot || !sidePane ? null : <SidePaneSwitch on={sidePane.on} onChange={sidePane.onChange} />}
          sidePaneOn={sidePane?.on}
        />

        {notesOpen ? <NotesPanel runId={run.id} onClose={() => setNotesOpen(false)} /> : null}
        {openChooser ? <OpenInMenuForRun run={run} canResume={runActionFlags(run).terminal} onResume={() => actions.terminal.mutate()} onClose={() => setOpenChooser(false)} /> : null}
      </div>

      <ConfirmDialog run={run} actions={actions} />
    </header>
    </ReferenceStatusProvider>
  )
}

/** The mutations + confirm state, bundled so the desktop bar and the mobile kebab drive the
 *  exact same behavior. Every failure surfaces the server's own words as a danger toast. */
function useRunActions(run: ApiRun, onMarkedUnread?: () => void) {
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [confirming, setConfirming] = useState<'delete' | null>(null)

  const invalidate = () => queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })
  const onError = (error: Error) => toast(error.message, { tone: 'danger' })

  // Pin/unpin (#935) — the shared hook rather than a local mutation, because the sidebar and the
  // Tasks table drive the same action and the cache rule belongs in one place. Toggling off the
  // record, exactly like archive above.
  const pinMutation = usePinRun()
  const pin = {
    isPending: pinMutation.isPending,
    mutate: () => pinMutation.mutate({ id: run.id, pinned: !run.pinned }),
  }
  // Mark unread (#775) drives the shared optimistic hook rather than a local mutation: the
  // cache choreography (clear `seenAt`, guarded rollback) belongs next to its read twin in
  // queries.ts, and no `invalidate` is wanted here — an invalidation would refetch the list
  // and reinstate the receipt before the server's own answer lands.
  const markUnreadMutation = useMarkRunUnseen()
  const markUnread = {
    isPending: markUnreadMutation.isPending,
    mutate: () => {
      // Before the mutation, so the Session tab's suppression is in place by the time the
      // optimistic write re-renders the thread and re-evaluates its auto-mark-read effect.
      onMarkedUnread?.()
      markUnreadMutation.mutate(run.id, { onError })
    },
  }
  const deleteMutation = useMutation({
    mutationFn: () => deleteRun(run.id),
    onSuccess: (result) => {
      if (result.teardownWarning) toast(result.teardownWarning, { tone: 'danger' })
      invalidate()
      // The run is gone — so is this page. Home is the only honest destination.
      void navigate('/')
    },
    onError,
  })
  const terminal = useResumeInTerminal(run)

  return {
    pin,
    markUnread,
    delete: deleteMutation,
    terminal,
    confirming,
    setConfirming,
  }
}

type RunActions = ReturnType<typeof useRunActions>

/** The rename machine bound to a run, shared by the desktop h1 and the phone top bar. */
function useRunTitleEditor(run: ApiRun) {
  const patch = usePatchRun(run.id)
  const title = runTitle(run)
  const editor = useTitleEditor(title, (next) =>
    patch.mutate({ title: next }, { onError: (error) => toast(error.message, { tone: 'danger' }) }),
  )
  return { title, editor }
}

/**
 * The editable title (#389): a plain h1 with a pencil that only appears on hover (mockup
 * `.pencil-btn`), flipping into an inline input. Enter/blur commit through `usePatchRun`
 * (the server stores it as both `title` and `titleSummary`), Escape abandons the draft.
 * The rename machine itself is shared with the Tasks table (`components/editable-title.tsx`).
 */
function EditableTitle({ run }: { run: ApiRun }) {
  const { title, editor } = useRunTitleEditor(run)

  if (editor.editing) {
    return <TitleEditInput editor={editor} className="flex-1 text-[16px] font-semibold" />
  }

  return (
    <span className="group flex min-w-0 items-center gap-1">
      <h1 className="line-clamp-2 min-w-0 break-words text-2xl font-semibold tracking-tight" title={run.task}>
        {title}
      </h1>
      <button
        type="button"
        aria-label="Rename task"
        onClick={editor.begin}
        className="shrink-0 rounded-sm p-1 text-soft-foreground opacity-0 transition-opacity group-hover:opacity-100 hover:bg-muted hover:text-foreground focus-visible:opacity-100 focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-none"
      >
        <PencilIcon className="size-3.5" aria-hidden="true" />
      </button>
    </span>
  )
}

/** The phone top bar's title (#621, #737): the 15px/600 title and the status line under it. The
 *  44px input cannot sit in the bar, so renaming opens it in a popover anchored under the title;
 *  the run actions menu starts it on a phone (hearsay-tools/squawk#4581). The same `useTitleEditor`
 *  machine (Enter/blur commit, Escape cancel); on close, focus returns to the menu's button. */
function MobileRunTitle({ run, title: { title, editor }, returnFocus, status }: {
  run: ApiRun
  title: ReturnType<typeof useRunTitleEditor>
  returnFocus: RefObject<HTMLButtonElement | null>
  status: ReactNode
}) {
  return (
    <Popover
      open={editor.editing}
      onOpenChange={(open) => {
        if (!open) editor.commit()
      }}
    >
      <PopoverAnchor asChild>
        <div data-slot="mobile-run-title" className="flex min-w-0 flex-1 flex-col gap-1">
          {/* Two lines tell apart tasks that share a prefix; the shell's top bar grows past 56px
              to hold both lines, the gap and the status line with room above and below. */}
          <h1 className="line-clamp-2 break-words text-[15px] leading-[18px] font-semibold text-foreground" title={run.task}>{title}</h1>
          {status}
        </div>
      </PopoverAnchor>
      <PopoverContent
        align="start"
        sideOffset={12}
        className="w-64 max-w-[calc(100vw-16px)] p-2"
        // Radix dismisses on a document-level Escape before the input's own handler runs, and a
        // dismissal commits. Escape must abandon the draft, so cancel here and stop the dismissal.
        onEscapeKeyDown={(event) => {
          event.preventDefault()
          editor.cancel()
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          returnFocus.current?.focus()
        }}
      >
        <TitleEditInput editor={editor} className="text-[16px] font-semibold" />
      </PopoverContent>
    </Popover>
  )
}

/** The task menu's items in their fixed groups (hearsay-tools/squawk#4962): this task, proposer
 *  (phone top bar only), continue elsewhere, webhook, Task settings, remove. The shared run action
 *  policy decides the task's own items. */
function ActionsKebab({
  run,
  actions,
  triggerRef,
  onRename,
  onToggleNotes,
  onOpenChooser,
  proposedByInMenu,
}: {
  run: ApiRun
  actions: RunActions
  /** Phone top bar: provenance moves from the header into this menu. */
  proposedByInMenu: boolean
  triggerRef: RefObject<HTMLButtonElement | null>
  /** Phone only (hearsay-tools/squawk#4581): "Rename" in the menu starts the top bar's editor. */
  onRename?: (() => void) | undefined
  onToggleNotes: () => void
  onOpenChooser: () => void
}) {
  const flags = runActionFlags(run)
  const command = resumeHint(run)
  const desktop = useIsDesktopViewport()
  const archive = useArchiveRun(run.id)
  const [archiveConfirm, setArchiveConfirm] = useState(false)
  // "Open in…" already shows the resume command, so the menu repeats it only without that row.
  const opensElsewhere = useHasOpenInTargets(run, flags.terminal)
  // The hand-off lives in this menu at every width (hearsay-tools/squawk#4694). Its dialog renders
  // beside the menu, so it stays open after the menu closes.
  const handoff = useHandoff(run)
  const proposedBy = useProposedByMenuItems(run.proposedByRunId, proposedByInMenu)
  const item = (shown: unknown, entry: TaskMenuItem): TaskMenuItem[] => (shown ? [entry] : [])
  const groups: TaskMenuGroup[] = [
    [
      ...item(onRename, { key: 'rename-task', label: 'Rename', icon: PencilIcon, afterClose: () => onRename?.() }),
      { key: 'notes', label: 'Notes / handoff', icon: FileTextIcon, onSelect: onToggleNotes },
      ...item(flags.pin, {
        key: 'pin-run',
        label: run.pinned ? 'Unpin task' : 'Pin task',
        icon: run.pinned ? PinOffIcon : PinIcon,
        disabled: actions.pin.isPending,
        onSelect: () => actions.pin.mutate(),
      }),
      ...item(flags.markUnread, { key: 'mark-unread', label: 'Mark unread', icon: MailIcon, disabled: actions.markUnread.isPending, onSelect: () => actions.markUnread.mutate() }),
    ],
    proposedBy,
    [
      ...item(opensElsewhere, { key: 'open-in', label: 'Open in…', icon: ExternalLinkIcon, onSelect: onOpenChooser }),
      ...item(command && !opensElsewhere, {
        key: 'copy-resume-command',
        label: 'Copy resume command',
        icon: CopyIcon,
        onSelect: () => void copyToClipboard(command ?? '', 'Command copied to clipboard.'),
      }),
    ],
    handoffMenuItems(handoff),
    [taskSettingsItem(run)],
    [
      // At desktop width Archive is the button beside this menu.
      ...item(!desktop && flags.archive && !run.archiveBlocker, {
        key: 'archive-task',
        label: archiveActionLabel(run),
        icon: run.archived ? ArchiveRestoreIcon : ArchiveIcon,
        disabled: archive.isPending,
        onSelect: () => (run.archived ? archive.mutate(false) : setArchiveConfirm(true)),
      }),
      ...item(flags.deleteRun, { key: 'delete-task', label: 'Delete task…', icon: Trash2Icon, destructive: true, onSelect: () => actions.setConfirming('delete') }),
    ],
  ]
  return (
    <>
      <ArchiveConfirmDialog run={run} open={archiveConfirm} onOpenChange={setArchiveConfirm} onConfirm={() => { archive.mutate(true); setArchiveConfirm(false) }} />
      {handoff.dialog}
      <TaskMenu desktop={desktop} run={run} groups={groups} triggerRef={triggerRef} title={runTitle(run)} />
    </>
  )
}

/** Deleting history and work still requires confirmation. */
function ConfirmDialog({ run, actions }: { run: ApiRun; actions: RunActions }) {
  const confirming = actions.confirming
  // The worker note is block content, so it sits beside the description; both describe the dialog.
  const descriptionId = useId()
  const workersNoteId = useId()
  return (
    <AlertDialog open={confirming !== null} onOpenChange={(open) => !open && actions.setConfirming(null)}>
      <AlertDialogContent data-slot="task-confirmation" className="sm:max-w-[660px]" aria-describedby={`${descriptionId} ${workersNoteId}`}>
        <AlertDialogHeader>
          <AlertDialogTitle className="text-danger">Delete task permanently?</AlertDialogTitle>
          <AlertDialogDescription id={descriptionId}>
              <>
                Delete “
                <span className="font-medium text-foreground" title={runTitle(run)}>{runTitle(run)}</span>
                ” and its transcript{run.delegation?.role === 'worker' && !ownsDirectory(run.delegation.workspace) ? '' : ', worktree and branch'}. This cannot be undone.
              </>
          </AlertDialogDescription>
          <div aria-live="polite" className="empty:hidden">{confirming === 'delete' ? <DeleteWorkerFamilyNote run={run} id={workersNoteId} /> : null}</div>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            className="bg-danger text-danger-foreground hover:brightness-[0.96]"
            onClick={() => {
              actions.delete.mutate()
              actions.setConfirming(null)
            }}
          >
            Delete task
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** The handoff journal (spec 007) as rendered markdown — fetched only while open. */
function NotesPanel({ runId, onClose }: { runId: string; onClose: () => void }) {
  const handoff = useRunHandoff(runId)
  return (
    <div
      data-slot="notes-panel"
      className="my-5 flex max-h-[min(45dvh,420px)] flex-col overflow-hidden rounded-xl border border-border bg-card p-6"
    >
      <div className="mb-4 flex shrink-0 items-center justify-between gap-3"><h2 className="text-lg font-medium">Notes / handoff</h2><Button variant="ghost" size="icon" aria-label="Close notes" onClick={onClose}><XIcon /></Button></div>
      <div data-slot="notes-panel-body" className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {handoff.isPending ? (
          <p className="text-xs text-soft-foreground">Loading notes…</p>
        ) : handoff.isError ? (
          <p className="text-xs text-danger">{handoff.error.message}</p>
        ) : handoff.data.trim().length > 0 ? (
          <TaskFileScope runId={runId}><Markdown>{handoff.data}</Markdown></TaskFileScope>
        ) : (
          <p className="text-xs text-soft-foreground">
            No notes yet — the handoff file is seeded when the task starts.
          </p>
        )}
      </div>
      <div className="mt-4 flex shrink-0 gap-3"><Button variant="outline" disabled={!handoff.data?.trim()} onClick={() => void copyToClipboard(handoff.data ?? '', 'Notes copied')}>Copy notes</Button><Button variant="outline" onClick={onClose}>Close</Button></div>
    </div>
  )
}
