import * as React from 'react'
import type { ActivityProject } from '@open-mercato/cezar-api-client/contract/activity'
import { Link } from 'react-router'

import { cn } from '@/lib/utils'

import { nameOf, peerWaits, projectNotice, runIndex } from './activity-model'
import { EMPTY_MOTION, waitGhosts, type MotionState } from './activity-motion'
import { ActivityArcs } from './global-arcs'
import { idleLead, panelArcs, panelCounts, panelWaitArcs } from './global-model'
import { ActivityPill } from './global-pill'
import type { NowContext } from './now-box'
import { useWaitHighlight } from './use-wait-highlight'

/**
 * The global view's project panels and its idle line (spec 2026-11-05-live-activity-view,
 * "Global view"): a panel of pills for a project with active work, a notice panel for a project
 * that is not loaded or not available, and one line for the loaded projects with no active work.
 */

const projectWorkingPath = (projectId: string) => `/p/${encodeURIComponent(projectId)}/working`
const projectPath = (projectId: string) => `/p/${encodeURIComponent(projectId)}/needs-you`

const PANEL = 'rounded-xl border border-card-edge bg-card shadow-card px-4 pt-3.5 pb-4'
const HEADER_LINK = 'ml-auto inline-flex items-center text-[12px] text-accent-text hover:underline focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-tap'

interface PanelHeaderProps {
  project: ActivityProject
  headingId: string
  detail: string
  to: string
  label: string
  /** One row on mobile: the detail wraps inside the row instead of pushing the link to a second line. */
  compact?: boolean
}

function PanelHeader({ project, headingId, detail, to, label, compact = false }: PanelHeaderProps) {
  return (
    <header className={cn('flex flex-wrap items-center gap-x-3 gap-y-1', compact && 'max-md:flex-nowrap max-md:gap-x-2')}>
      <h2 id={headingId} className={cn('min-w-0 truncate text-[14px] font-semibold', compact && 'max-md:max-w-[40%] max-md:shrink-0')}>{project.name}</h2>
      <span data-slot="activity-panel-detail" className={cn('text-[12px] text-muted-foreground', compact && 'max-md:line-clamp-2 max-md:min-w-0 max-md:leading-tight')}>{detail}</span>
      <Link to={to} className={cn(HEADER_LINK, compact && 'max-md:shrink-0 max-md:whitespace-nowrap')}>{label}</Link>
    </header>
  )
}

/** A project whose lists cannot be trusted: its notice and a link that opens the project. On mobile
 *  it is a one-row bar, so the first decision card below it stays clear of the tab bar
 *  (hearsay-tools/squawk#5108). */
function NoticePanel({ project, notice }: { project: ActivityProject; notice: string }) {
  const headingId = React.useId()
  return (
    <section aria-labelledby={headingId} data-slot="activity-panel" data-project={project.projectId} data-notice="true" className={cn(PANEL, 'max-md:px-3 max-md:py-1')}>
      <PanelHeader project={project} headingId={headingId} detail={notice} to={projectPath(project.projectId)} label="Open project →" compact />
    </section>
  )
}

interface PanelProps {
  project: ActivityProject
  now: number
  motion?: MotionState
  paused?: boolean
}

/** The panel's arcs: its open peer requests between two pills, then the closed ones still playing
 *  their reply or fade. */
function useArcs(project: ActivityProject, motion: MotionState) {
  return React.useMemo(() => {
    const open = new Set(project.requests.map((request) => request.requestId))
    const closing = Object.values(motion.closing).filter((ghost) => ghost.projectId === project.projectId && !open.has(ghost.request.requestId)).map((ghost) => ghost.request)
    return panelArcs({ tasks: project.tasks, requests: [...project.requests, ...closing] })
  }, [project, motion.closing])
}

function WorkPanel({ project, now, motion = EMPTY_MOTION, paused = false }: PanelProps) {
  const headingId = React.useId()
  const index = React.useMemo(() => runIndex(project), [project])
  const arcs = useArcs(project, motion)
  const waits = React.useMemo(() => peerWaits(project.tasks), [project.tasks])
  // The panel's wait arcs: its open peer waits between two pills, then the ended ones fading out.
  const waitArcs = React.useMemo(
    () => panelWaitArcs(project.tasks, [...waits, ...waitGhosts(project.projectId, waits, motion)]),
    [project.tasks, project.projectId, waits, motion],
  )
  const highlight = useWaitHighlight(waits)
  const ctx: NowContext = { now, titleOf: (runId) => nameOf(index, runId) }
  const layoutKey = `${project.tasks.map((task) => task.runId).join(',')}:${arcs.map((arc) => arc.requestId).join(',')}:${waitArcs.map((wait) => wait.id).join(',')}`
  const room = arcs.length > 0 || waitArcs.length > 0
  return (
    <section aria-labelledby={headingId} data-slot="activity-panel" data-project={project.projectId} className={PANEL}>
      <PanelHeader project={project} headingId={headingId} detail={panelCounts(project)} to={projectWorkingPath(project.projectId)} label="Open project working →" />
      {/* The arcs rise above the pills: their strip reserves the room above each row. */}
      <div className={cn('relative mt-3', room && 'md:mt-1 md:pt-10')}>
        <ul data-slot="activity-pills" aria-label={`${project.name} tasks`} className={cn('grid grid-cols-[repeat(auto-fit,minmax(min(100%,300px),1fr))] items-start gap-3.5', room && 'md:gap-y-11')}>
          {project.tasks.map((task) => (
            <ActivityPill
              key={task.runId}
              projectId={project.projectId}
              task={task}
              requests={project.requests}
              waits={waits}
              index={index}
              ctx={ctx}
              motion={motion}
              linked={highlight.linked.has(task.runId)}
              onHover={highlight.onHover}
            />
          ))}
        </ul>
        {room ? <ActivityArcs arcs={arcs} waits={waitArcs} active={highlight.active} layoutKey={layoutKey} now={now} motion={motion} paused={paused} /> : null}
      </div>
    </section>
  )
}

export function ProjectPanel(props: PanelProps) {
  const notice = projectNotice(props.project)
  return notice === undefined ? <WorkPanel {...props} /> : <NoticePanel project={props.project} notice={notice} />
}

/** The loaded projects with no active work, each a link to its activity. */
export function IdleLine({ projects, belowPanels }: { projects: readonly ActivityProject[]; belowPanels: boolean }) {
  if (projects.length === 0) return null
  return (
    <p data-slot="activity-idle" className="text-[12.5px] text-muted-foreground">
      {idleLead(projects.length, belowPanels)}{' '}
      {projects.map((project, i) => (
        <React.Fragment key={project.projectId}>
          {i > 0 ? ', ' : null}
          <Link to={projectWorkingPath(project.projectId)} data-project={project.projectId} className="text-foreground hover:underline focus-visible:outline-2 focus-visible:outline-ring max-md:inline-flex max-md:min-h-tap max-md:items-center">
            {project.name}
          </Link>
        </React.Fragment>
      ))}
    </p>
  )
}
