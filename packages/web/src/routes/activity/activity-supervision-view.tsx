import * as React from 'react'
import type { ActivityProject, ActivityRequest } from '@open-mercato/cezar-api-client/contract/activity'

import { ghostsOf } from './activity-board'
import type { FeedEntry } from './activity-feed'
import { ActivityFlow } from './activity-flow'
import { buildFlow, type ActivityFlow as Flow } from './activity-flow-model'
import { peerWaits, runIndex, type RunEntry } from './activity-model'
import { EMPTY_MOTION, type MotionState } from './activity-motion'
import { newAttentionAnnouncement, type DecisionRecord } from './activity-queue-model'
import { ActivityQueue } from './activity-queue'
import { ActivityRail } from './activity-rail'
import { ActivityTriageDrawer } from './activity-triage-drawer'
import { ActivityOutside } from './activity-outside'

/**
 * The Activity page's body, shared by Project Activity (`/p/:projectId/activity`) and Global
 * Activity (`/activity`), ordered by who holds the work (Activity view rules, `activity-flow-model.ts`):
 *  - `Needs your decision`: the Attention queue with the right-hand triage drawer.
 *  - `Waiting outside`: tasks that CI, a merge, a timer, a command or a limit starts again.
 *  - `Agents at work`: one tile for each working agent, under the tasks that wait for it.
 *  - Conditional `Open requests` and `Just now` panels (hidden completely when empty).
 *  - Polite non-shifting announcements when new Attention items arrive.
 */

export interface ActivitySupervisionViewProps {
  /** Readable projects to render. */
  projects: readonly ActivityProject[]
  /** `buildFlow(projects)`, when the caller built it already (the routes do, for the summary band). */
  flow?: Flow | undefined
  now: number
  global: boolean
  grouped: boolean
  projectOrder: readonly string[]
  motion?: MotionState
  feed?: readonly FeedEntry[] | undefined
  emptyMessage?: string | undefined
}

function combinedIndex(projects: readonly ActivityProject[]): Map<string, RunEntry> {
  const index = new Map<string, RunEntry>()
  for (const project of projects) {
    for (const [id, entry] of runIndex(project)) index.set(id, entry)
  }
  return index
}

/** The closed requests whose rail entries still fold out. */
function foldingRequests(projects: readonly ActivityProject[], motion: MotionState): ActivityRequest[] {
  return projects.flatMap((project) => ghostsOf(project, motion).folding)
}

/** Each open or folding request's project name: the global view's rail pills. */
function requestProjectNames(projects: readonly ActivityProject[], motion: MotionState): Map<string, string> {
  const names = new Map<string, string>()
  for (const project of projects) {
    for (const request of [...project.requests, ...ghostsOf(project, motion).folding]) names.set(request.requestId, project.name)
  }
  return names
}

interface SelectedTriageRef {
  token: number
  projectId: string
  runId: string
  snapshot: DecisionRecord
}

function resolveTriageSelection(
  selectedRef: SelectedTriageRef | null,
  attention: readonly DecisionRecord[],
): { activeDecision: DecisionRecord | null; resolvedExternally: boolean } {
  if (!selectedRef) return { activeDecision: null, resolvedExternally: false }
  const liveDecision = attention.find(
    (item) => item.runId === selectedRef.runId && item.projectId === selectedRef.projectId,
  ) ?? null
  return {
    activeDecision: liveDecision ?? selectedRef.snapshot,
    resolvedExternally: liveDecision === null,
  }
}

function useAttentionAnnouncement(attention: readonly DecisionRecord[]): string | undefined {
  const [announcement, setAnnouncement] = React.useState<string | undefined>(undefined)
  const seenAttentionRef = React.useRef<Set<string> | undefined>(undefined)
  const lastAnnouncementRef = React.useRef<string | undefined>(undefined)
  const pendingTimerRef = React.useRef<number | undefined>(undefined)

  React.useEffect(() => {
    const nextMessage = newAttentionAnnouncement(seenAttentionRef.current, attention)
    seenAttentionRef.current = new Set(attention.map((item) => item.runId))
    if (!nextMessage) return
    if (pendingTimerRef.current !== undefined) {
      window.clearTimeout(pendingTimerRef.current)
      pendingTimerRef.current = undefined
    }
    if (lastAnnouncementRef.current !== nextMessage) {
      lastAnnouncementRef.current = nextMessage
      setAnnouncement(nextMessage)
      return
    }
    setAnnouncement('')
    pendingTimerRef.current = window.setTimeout(() => {
      pendingTimerRef.current = undefined
      lastAnnouncementRef.current = nextMessage
      setAnnouncement(nextMessage)
    }, 0)
  }, [attention])

  React.useEffect(() => () => {
    if (pendingTimerRef.current !== undefined) window.clearTimeout(pendingTimerRef.current)
  }, [])

  return announcement
}

function restoreTriageFocus(
  trigger: HTMLButtonElement | null,
  stage: HTMLDivElement | null,
  root: HTMLDivElement | null,
): void {
  if (trigger && trigger.isConnected) {
    trigger.focus({ preventScroll: true })
    return
  }
  const nextTrigger = stage?.querySelector<HTMLButtonElement>('[data-slot="activity-triage-trigger"]')
  ;(nextTrigger ?? root)?.focus({ preventScroll: true })
}

export function ActivitySupervisionView({
  projects,
  flow: built,
  now,
  global,
  grouped,
  projectOrder,
  motion = EMPTY_MOTION,
  feed = [],
  emptyMessage,
}: ActivitySupervisionViewProps) {
  const rootRef = React.useRef<HTMLDivElement | null>(null)
  const [stageEl, setStageEl] = React.useState<HTMLDivElement | null>(null)
  const selectionSeqRef = React.useRef(0)
  const [selectedRef, setSelectedRef] = React.useState<SelectedTriageRef | null>(null)
  const triggerRef = React.useRef<HTMLButtonElement | null>(null)

  const index = React.useMemo(() => combinedIndex(projects), [projects])
  const indexByProject = React.useMemo(
    () => new Map(projects.map((project) => [project.projectId, runIndex(project)] as const)),
    [projects],
  )
  const requestsByProject = React.useMemo(
    () => new Map(projects.map((project) => [project.projectId, project.requests] as const)),
    [projects],
  )
  const waitsByProject = React.useMemo(
    () => new Map(projects.map((project) => [project.projectId, peerWaits(project.tasks)] as const)),
    [projects],
  )
  const flow = React.useMemo(() => built ?? buildFlow(projects), [built, projects])
  const { attention } = flow
  // Announce newly arriving Attention items without moving selection or scroll.
  const announcement = useAttentionAnnouncement(attention)

  const openRequests = React.useMemo(() => projects.flatMap((project) => project.requests), [projects])
  const folding = React.useMemo(() => foldingRequests(projects, motion), [projects, motion])
  const projectNames = React.useMemo(() => (global ? requestProjectNames(projects, motion) : undefined), [global, projects, motion])

  // Track the live Attention item while open, and flag if it leaves Attention externally so the
  // drawer never keeps stale interactive controls mounted for a resolved or cancelled task.
  const { activeDecision, resolvedExternally: drawerResolvedExternally } = React.useMemo(
    () => resolveTriageSelection(selectedRef, attention),
    [attention, selectedRef],
  )

  const handleTriage = React.useCallback((record: DecisionRecord, trigger: HTMLButtonElement | null) => {
    triggerRef.current = trigger
    setSelectedRef({ token: ++selectionSeqRef.current, projectId: record.projectId, runId: record.runId, snapshot: record })
  }, [])

  const restoreFocus = React.useCallback(
    () => restoreTriageFocus(triggerRef.current, stageEl, rootRef.current),
    [stageEl],
  )

  const handleClose = React.useCallback(() => setSelectedRef(null), [])
  const handleResolved = React.useCallback((_runId: string, token?: number) => {
    setSelectedRef((previous) => (previous && (token === undefined || previous.token === token) ? null : previous))
  }, [])

  const isEmpty = attention.length === 0 && flow.outside.length === 0 && flow.cards.length === 0

  return (
    <div ref={rootRef} tabIndex={-1} className="flex min-w-0 flex-col gap-5 outline-none">
      <p data-slot="activity-announcement" role="status" aria-live="polite" className="sr-only">
        {announcement ?? ''}
      </p>
      {isEmpty && emptyMessage ? (
        <p data-slot="activity-empty" className="py-6 text-[13px] text-muted-foreground">
          {emptyMessage}
        </p>
      ) : null}
      {!isEmpty ? (
        <div ref={setStageEl} data-slot="activity-stage" className="relative flex min-w-0 flex-col gap-6">
          <ActivityQueue
            items={attention}
            behind={flow.behind}
            requestsByProject={requestsByProject}
            waitsByProject={waitsByProject}
            indexByProject={indexByProject}
            now={now}
            global={global}
            grouped={grouped}
            projectOrder={projectOrder}
            selectedRunId={activeDecision?.runId}
            motion={motion}
            onTriage={handleTriage}
          />
          <ActivityOutside
            items={flow.outside}
            behind={flow.behind}
            requestsByProject={requestsByProject}
            waitsByProject={waitsByProject}
            indexByProject={indexByProject}
            now={now}
            global={global}
            grouped={grouped}
            projectOrder={projectOrder}
            motion={motion}
          />
          <ActivityFlow
            cards={flow.cards}
            home={flow.home}
            requestsByProject={requestsByProject}
            waitsByProject={waitsByProject}
            indexByProject={indexByProject}
            now={now}
            global={global}
            grouped={grouped}
            projectOrder={projectOrder}
            motion={motion}
          />
        </div>
      ) : null}
      <ActivityRail
        requests={openRequests}
        closing={folding}
        index={index}
        now={now}
        feed={feed}
        motion={motion}
        projectNames={projectNames}
      />
      <ActivityTriageDrawer
        record={activeDecision}
        selectionToken={selectedRef?.token}
        resolved={drawerResolvedExternally}
        now={now}
        onClose={handleClose}
        onResolved={handleResolved}
        onRestoreFocus={restoreFocus}
      />
    </div>
  )
}
