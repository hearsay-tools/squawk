import { FolderKanbanIcon, InfoIcon, Link2Icon } from 'lucide-react'
import type { ReactNode } from 'react'
import { useNavigate } from 'react-router'

import { useProjects } from '@/api/queries'
import { OptionSelect } from '@/components/option-select'
import { StatusDot } from '@/components/status-dot'
import { stationPageHeading, type PageShellHeaderProps } from '@/components/page-shell'
import { type StationPageContextValue } from '@/components/shell-contexts'
import { Button } from '@/components/ui/button'
import { NewTaskPanelLink } from '@/components/new-task-panel-link'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Link } from '@/lib/project-router'
import { cn } from '@/lib/utils'

import { agoOf, fullTimeOf, since } from './activity-format'
import { Heartbeat } from './now-box-view'

/**
 * The activity view's header (spec 2026-11-05-live-activity-view, "Header"). The summary band is
 * `ActivityPulse`.
 */

const ALL_PROJECTS = ''

/** The scope Select: All projects, then every registered project, on the project view and the
 *  global one alike, so the control keeps its place and its list when the scope changes
 *  (hearsay-tools/squawk#4585). Before the registry loads, it lists the current project. The
 *  global view is outside every project, so it navigates with the plain router. */
export function ScopeSwitch({ scope, projectId, projectName }: { scope: 'project' | 'all'; projectId: string | null; projectName?: string | undefined }) {
  const navigate = useNavigate()
  const registry = useProjects().data?.projects ?? []
  const current = projectId !== null && !registry.some((project) => project.id === projectId) ? [{ id: projectId, name: projectName ?? projectId }] : []
  const options = [{ value: ALL_PROJECTS, label: 'All projects' }, ...[...current, ...registry].map((project) => ({ value: project.id, label: project.name }))]
  return (
    <OptionSelect
      data-slot="activity-scope"
      aria-label="Activity scope"
      size="sm"
      value={scope === 'all' ? ALL_PROJECTS : (projectId ?? ALL_PROJECTS)}
      options={options}
      onValueChange={(next) => {
        if (next === ALL_PROJECTS) void navigate('/working')
        else void navigate(`/p/${encodeURIComponent(next)}/working`)
      }}
      className="min-w-0 rounded-lg bg-card text-[12px] font-medium text-foreground data-[size=sm]:h-9 max-md:flex-1 max-md:data-[size=sm]:h-tap md:w-56 pointer-coarse:data-[size=sm]:h-tap"
      contentClassName="max-h-[min(24rem,var(--radix-select-content-available-height))]"
    />
  )
}

/** Explicit project grouping toggle of global Activity (hearsay-tools/squawk#4376); one project has nothing to group. */
export function GroupByProjectToggle({ grouped, onToggle }: { grouped: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      data-slot="activity-group-toggle"
      aria-pressed={grouped}
      aria-label="Group by project"
      onClick={onToggle}
      className={cn(
        'inline-flex h-9 items-center gap-1.5 rounded-lg border px-2.5 text-[12px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-ring max-md:min-h-tap pointer-coarse:min-h-tap',
        grouped
          ? 'border-accent-text/60 bg-accent-strong/10 text-foreground'
          : 'border-border bg-card text-muted-foreground hover:text-foreground',
      )}
    >
      <FolderKanbanIcon aria-hidden="true" className="size-3.5" />
      <span className="md:hidden">Group</span>
      <span className="max-md:hidden">Group by project</span>
    </button>
  )
}

/** Subtle header info popover replacing the bottom Legend disclosure (hearsay-tools/squawk#4376). */
export function ActivityLegendTrigger() {
  const row = 'flex items-center gap-2'
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-slot="activity-legend"
          aria-label="Activity legend"
          className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring max-md:size-tap pointer-coarse:size-tap"
        >
          <InfoIcon aria-hidden="true" className="size-4" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-80 text-[12px] text-muted-foreground">
        <div className="flex flex-col gap-2">
          <p className="text-xs font-semibold tracking-[0.05em] text-foreground uppercase">Activity legend</p>
          <div className={row}><StatusDot tone="pending" aria-hidden="true" /><span><strong className="text-foreground">Needs answer</strong> — waiting for your reply</span></div>
          <div className={row}><StatusDot tone="info" aria-hidden="true" /><span><strong className="text-foreground">Needs review</strong> — ready for diff review or PR</span></div>
          <div className={row}><StatusDot tone="danger" aria-hidden="true" /><span><strong className="text-foreground">Failed</strong> — stopped with an error</span></div>
          <div className={row}><StatusDot tone="running" aria-hidden="true" /><span><strong className="text-foreground">Working</strong> — running tools right now</span></div>
          <div className={row}><StatusDot tone="info" shape="ring" aria-hidden="true" /><span><strong className="text-foreground">Ring</strong> — waiting on CI, peer, or timer</span></div>
          <div className={row}><StatusDot tone="running" shape="workers" aria-hidden="true" /><span><strong className="text-foreground">Robot</strong> — waiting on its own workers</span></div>
          <div className={row}><Heartbeat rate={[0, 2, 5, 1, 3, 0, 4, 2]} className="w-[34px]" /><span>Heartbeat: tool calls, last 30 s</span></div>
          <div className={row}>
            <svg aria-hidden="true" viewBox="0 0 34 10" className="h-2.5 w-[34px] shrink-0">
              <path d="M2 5h30" strokeWidth={1.5} strokeDasharray="4 7" className="stroke-status-running" />
            </svg>
            <span>Line: the task above waits for what is below</span>
          </div>
          <div className={row}>
            <span className="inline-flex h-4 w-[34px] shrink-0 items-center justify-center rounded border border-dashed border-control-border"><Link2Icon aria-hidden="true" className="size-3" /></span>
            <span>Dashed row: the task is drawn in another card</span>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/** Shared header action row, in one order on every view: ScopeSwitch, the Group by project toggle
 *  (global scope only) and the Legend icon button. */
export function ActivityHeaderActions({
  scope,
  projectId,
  projectName,
  grouped,
  onToggleGroup,
  showLegend = true,
}: {
  scope: 'project' | 'all'
  projectId: string | null
  projectName?: string | undefined
  grouped?: boolean | undefined
  onToggleGroup?: (() => void) | undefined
  showLegend?: boolean | undefined
}) {
  return (
    <div data-slot="activity-header-actions" className="flex min-w-0 items-center gap-2 max-md:w-full">
      <ScopeSwitch scope={scope} projectId={projectId} projectName={projectName} />
      {scope === 'all' && onToggleGroup ? <GroupByProjectToggle grouped={Boolean(grouped)} onToggle={onToggleGroup} /> : null}
      {showLegend ? <ActivityLegendTrigger /> : null}
    </div>
  )
}

/** The live indicator: "Live" and the snapshot's age; the full server time is its tooltip. When
 *  the last read or frame failed, it says the view is not updating; the last snapshot stays. */
function LiveClock({ now, updatedAt, stale }: { now: number; updatedAt: string | undefined; stale: boolean }) {
  const known = updatedAt !== undefined && !Number.isNaN(Date.parse(updatedAt))
  return (
    <span data-slot="activity-clock" data-stale={stale ? 'true' : undefined} title={fullTimeOf(now)} className="inline-flex items-center gap-1.5 text-[13px] text-muted-foreground tabular-nums">
      <span data-tone="success" className={cn('inline-flex size-[12px] items-center justify-center', !stale && 'activity-pulse')}>
        <StatusDot tone={stale ? 'neutral' : 'success'} aria-hidden="true" />
      </span>
      <b className={cn('font-semibold', stale ? 'text-muted-foreground' : 'text-success')}>{stale ? 'Not updating' : 'Live'}</b>
      {known ? <span>· updated {agoOf(since(updatedAt, now))}</span> : null}
    </span>
  )
}

export function activityHeaderProps(context: StationPageContextValue, {
  name,
  now,
  updatedAt,
  stale = false,
  loadFailed = false,
  scopeSwitch,
  primaryAction,
}: {
  name: string
  now?: number | undefined
  /** When the server built the snapshot on screen. */
  updatedAt?: string | undefined
  stale?: boolean
  loadFailed?: boolean
  scopeSwitch: ReactNode
  primaryAction?: ReactNode
}): PageShellHeaderProps {
  return stationPageHeading(context, {
    station: 'working',
    loadFailed,
    scope: name,
    subtitle: now === undefined ? undefined : <LiveClock now={now} updatedAt={updatedAt} stale={stale} />,
    secondaryActions: scopeSwitch,
    ...(primaryAction !== undefined ? { primaryAction } : {}),
    fullWidthActionsOnMobile: true,
  })
}

/** Shared next-step links for Working empty and sparse states. */
export function ActivityQuickLinks({ primary = false }: { primary?: boolean }) {
  return (
    <>
      <Button variant={primary ? 'primary' : 'outline'} size="sm" asChild className="py-1.5">
        <NewTaskPanelLink>New task</NewTaskPanelLink>
      </Button>
      <Button variant="outline" size="sm" asChild className="py-1.5">
        <Link to="/finished">View finished</Link>
      </Button>
    </>
  )
}
