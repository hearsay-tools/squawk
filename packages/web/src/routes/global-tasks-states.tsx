import { CodedTitle } from '@/components/squawk-code'
import { Button } from '@/components/ui/button'
import { TablePage } from '@/components/page-shell'
import type { GroupBy } from '@/lib/global-tasks'
import { Link } from 'react-router'
import { ArchiveIcon, LayersIcon, XIcon } from '@/components/design-icons'
import { AlertCircleIcon, ListChecksIcon, SearchXIcon } from 'lucide-react'
import type { HostSearchUnanswered, HostState, ProjectsResponse } from '@open-mercato/cezar-api-client'
import { CenteredState } from '@/components/centered-state'
import { RelativeTime } from '@/components/data-primitives'
import { HostSearchUnansweredNotice } from '@/components/host-search-unanswered'
import { HostBadge, HostStalePill, HostStatePill } from '@/components/host-state-pill'
import { Pill } from '@/components/pill'
import { StatusDot } from '@/components/status-dot'
import { deriveAttention } from '@/lib/attention'
import { hostTaskHref } from '@/lib/host-context'
import { scopeTo } from '@/lib/project-router'
import { runStatusPresentation } from '@/lib/status-semantics'
import { runTitle, type ListView } from '@/lib/task-groups'
import type { ExtraHostSearchHit } from './global-tasks-hosts'

export interface HostIndexStatusEntry {
  id: string
  label: string
  state: HostState
  kind: 'offline' | 'loading' | 'stale'
}

function hostStatusDescription(entry: HostIndexStatusEntry): string {
  if (entry.kind === 'loading') return 'Loading tasks from this host…'
  if (entry.kind === 'stale') {
    return entry.state === 'connected'
      ? 'Not live — showing last known tasks while syncing.'
      : 'Not live — showing last known tasks.'
  }
  return 'No tasks loaded yet.'
}

/**
 * Compact status strip for saved remote hosts that are offline with no cached rows, still loading
 * their initial task index, or showing stale cached rows (hearsay-tools/squawk#4541).
 * Uses only non-admin host fields (`id`, `label`, `state`).
 */
export function HostIndexStatusStrip({
  entries,
  excludedBulkHosts = [],
  searchUnanswered = [],
  searchTruncated = [],
  searchError = false,
  searchWarning,
  error,
  onRetry,
}: {
  entries: readonly HostIndexStatusEntry[]
  /** Remote hosts left out of bulk actions because they are not connected and live. */
  excludedBulkHosts?: readonly string[]
  /** Saved remote hosts that did not answer the active search query. */
  searchUnanswered?: readonly HostSearchUnanswered[]
  /** Remote host projects whose server search matches were capped by `limit`. */
  searchTruncated?: readonly string[]
  searchError?: boolean | undefined
  searchWarning?: string | undefined
  error?: string | undefined
  onRetry?: (() => void) | undefined
}) {
  const hasSearchNotice = searchUnanswered.length > 0 || searchTruncated.length > 0 || searchError || Boolean(searchWarning)
  if (entries.length === 0 && excludedBulkHosts.length === 0 && !error && !hasSearchNotice) return null
  return (
    <div
      data-slot="global-hosts-status"
      className="flex flex-col gap-1.5 rounded-lg border border-border bg-card px-3.5 py-2.5 text-xs text-muted-foreground"
    >
      {error ? (
        <div role="alert" data-slot="global-hosts-error" className="flex flex-wrap items-center justify-between gap-2 text-semantic-red">
          <span className="inline-flex items-center gap-1.5">
            <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
            <span>Could not load tasks from remote hosts: {error}</span>
          </span>
          {onRetry ? (
            <Button type="button" variant="outline" size="sm" onClick={onRetry}>
              Retry
            </Button>
          ) : null}
        </div>
      ) : null}
      {entries.map((entry) => (
        <div
          key={entry.id}
          data-slot="global-host-status-row"
          data-host-id={entry.id}
          data-host-status={entry.kind}
          className="flex flex-wrap items-center gap-2"
        >
          <span className="font-medium text-foreground">{entry.label}</span>
          {entry.kind === 'loading' ? (
            <Pill data-slot="host-loading-pill" dot="pending" pulse className="py-0.5 text-muted-foreground">
              Loading
            </Pill>
          ) : entry.kind === 'stale' ? (
            <>
              <HostStatePill state={entry.state} />
              <HostStalePill />
            </>
          ) : (
            <HostStatePill state={entry.state} />
          )}
          <span>{hostStatusDescription(entry)}</span>
        </div>
      ))}
      <HostSearchUnansweredNotice
        unanswered={searchUnanswered}
        error={searchError}
        warning={searchWarning}
        className="text-muted-foreground"
      />
      {searchTruncated.length > 0 ? (
        <p data-slot="host-search-truncated" role="status" className="text-muted-foreground">
          More matches in {searchTruncated.join(', ')}. Type more to narrow them.
        </p>
      ) : null}
      {excludedBulkHosts.length > 0 ? (
        <p data-slot="global-bulk-excluded-hosts" className="text-muted-foreground">
          Bulk actions skip hosts that are not live: {excludedBulkHosts.join(', ')}.
        </p>
      ) : null}
    </div>
  )
}

/**
 * Read-only list of remote server-search hits that were outside the loaded host index snapshot
 * (for example older archived runs past a host's index window). Kept outside the live table so
 * deleted/archived index rows never reappear and row events incur zero merge work.
 */
export function HostSearchMoreMatches({
  hits,
  now,
}: {
  hits: readonly ExtraHostSearchHit[]
  now: number
}) {
  if (hits.length === 0) return null
  return (
    <section
      data-slot="host-search-more-matches"
      aria-labelledby="host-search-more-matches-heading"
      className="rounded-lg border border-border bg-card p-4"
    >
      <h2 id="host-search-more-matches-heading" className="text-sm font-semibold text-foreground">
        More matches on hosts
      </h2>
      <div className="mt-2 flex flex-col divide-y divide-border">
        {hits.map(({ run, hostLabel, projectName }) => {
          const attention = runStatusPresentation(run, deriveAttention(run))
          const href = hostTaskHref(run.hostId, run.projectId, run.id)
          return (
            <a
              key={`${run.hostId}/${run.projectId}/${run.id}`}
              href={href}
              data-slot="host-search-extra-row"
              data-host-id={run.hostId}
              data-project-id={run.projectId}
              data-run-id={run.id}
              className="flex min-h-tap items-center gap-2.5 py-2 text-sm text-foreground hover:text-accent-text"
            >
              <StatusDot tone={attention.tone} shape={attention.shape} pulse={attention.pulse} aria-label={attention.label} role="img" />
              <span className="min-w-0 flex-1 truncate font-medium"><CodedTitle code={run.squawkCode} title={runTitle(run)} tone={attention.tone} /></span>
              <HostBadge label={hostLabel} hostId={run.hostId} />
              <span className="shrink-0 truncate text-xs text-soft-foreground max-sm:hidden">{projectName}</span>
              <RelativeTime iso={run.finishedAt ?? run.createdAt} now={now} className="shrink-0 text-xs text-soft-foreground" />
            </a>
          )
        })}
      </div>
    </section>
  )
}

/** Inline alert shown when one or more hosts failed during a bulk action while other hosts ran. */
export function BulkActionErrorAlert({
  message,
  onDismiss,
}: {
  message: string | null
  onDismiss: () => void
}) {
  if (!message) return null
  return (
    <div
      role="alert"
      data-slot="global-bulk-error"
      className="flex items-center justify-between gap-2 rounded-lg border border-danger/35 bg-danger/10 py-1.5 pr-1.5 pl-3.5 text-xs text-semantic-red"
    >
      <span className="inline-flex min-w-0 items-start gap-2">
        <AlertCircleIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">{message}</span>
      </span>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        aria-label="Dismiss error"
        onClick={onDismiss}
        className="shrink-0 text-semantic-red/80 hover:bg-danger/15 hover:text-semantic-red"
      >
        <XIcon className="size-3.5" aria-hidden="true" />
      </Button>
    </div>
  )
}

/** Projects whose older archived tasks the index left out, and where to find them. */
export function TruncatedNotice({ projects, perProjectLimit }: { projects: readonly string[]; perProjectLimit: number | undefined }) {
  if (projects.length === 0) return null
  return (
    <p data-slot="global-tasks-truncated" className="text-xs text-soft-foreground">
      Showing every active task and the newest {perProjectLimit} archived tasks per project — older archived tasks in{' '}
      {projects.join(', ')} are in that project&rsquo;s own Finished page.
    </p>
  )
}

/** Pick the default project for workspace-level "New task" buttons. */
export function defaultNewTaskProject(registry: ProjectsResponse | undefined): string | null | undefined {
  if (registry === undefined) return undefined
  if (registry.bootProject !== null) return registry.bootProject
  return registry.projects.find((project) => project.status !== 'missing')?.id ?? registry.projects[0]?.id ?? null
}

/** Alert banner listing workspace projects whose runs could not be read. */
export function WorkspaceUnreadNotice({ unread, onRetry }: { unread: readonly string[]; onRetry: () => void }) {
  if (unread.length === 0) return null
  return (
    <div
      role="alert"
      data-slot="workspace-unread-notice"
      className="flex flex-wrap items-center gap-3 rounded-xl border border-danger/40 bg-card p-4 text-sm"
    >
      <span>Could not read {unread.length} {unread.length === 1 ? 'project' : 'projects'}: {unread.join(', ')}</span>
      <Button variant="outline" size="sm" onClick={onRetry}>Retry</Button>
    </div>
  )
}

/** A door to each registered project's own Tasks page, once there is more than one. */
export function OtherProjects({ registry }: { registry: readonly { id: string; name: string }[] }) {
  if (registry.length <= 1) return null
  return (
    <section data-slot="other-projects" className="rounded-lg border border-border bg-card p-5">
      <h2 className="text-base font-semibold">Other projects</h2>
      <div className="mt-3 flex flex-col divide-y divide-border">{registry.map((project) => <div key={project.id} className="flex min-h-14 items-center justify-between gap-3">
        <span className="min-w-0 truncate text-[13px]">{project.name}</span>
        <Link to={scopeTo(project.id, '/finished')} className="inline-flex min-h-tap shrink-0 items-center rounded-md px-3 text-xs text-accent-text hover:bg-accent-strong/10">View finished<span className="sr-only"> for {project.name}</span></Link>
      </div>)}</div>
    </section>
  )
}

/** What an empty global list honestly means, given how it got empty. */
export function GlobalTasksEmptyState({
  mode = 'tasks',
  view,
  filtered,
  unloadedHosts = [],
}: {
  mode?: 'tasks' | 'finished'
  view: ListView
  filtered: boolean
  unloadedHosts?: readonly HostIndexStatusEntry[]
}) {
  if (filtered) {
    return (
      <CenteredState
        heading="h2"
        icon={<SearchXIcon />}
        tone="neutral"
        title="No matching tasks"
        subtitle="No task in any project matches these filters."
      />
    )
  }
  const hasLoading = unloadedHosts.some((host) => host.kind === 'loading')
  const hasOffline = unloadedHosts.some((host) => host.kind === 'offline')
  if (hasLoading || hasOffline) {
    const title = hasLoading && !hasOffline ? 'Loading remote host tasks…' : 'No tasks available yet'
    const subtitle = hasLoading && hasOffline
      ? 'Connected hosts are loading and offline hosts have no cached tasks.'
      : hasLoading
        ? 'No local tasks yet. Tasks from connected remote hosts are loading.'
        : 'No local tasks yet. Offline hosts are not connected and have no cached tasks.'
    return (
      <CenteredState
        heading="h2"
        icon={<ListChecksIcon />}
        tone="neutral"
        title={title}
        subtitle={subtitle}
      />
    )
  }
  return view === 'archived' ? (
    <CenteredState
      heading="h2"
      icon={<ArchiveIcon />}
      tone="neutral"
      title="Nothing archived yet"
      subtitle="Finished tasks you archive land here, from every project."
    />
  ) : (
    <CenteredState
      heading="h2"
      icon={<ListChecksIcon />}
      tone="neutral"
      title={mode === 'finished' ? 'No finished tasks yet' : 'No tasks yet'}
      subtitle={mode === 'finished' ? 'Completed tasks across projects appear here.' : 'Start a task in any project and it shows up here.'}
    />
  )
}

/** The page when the index or the registry did not load: the reason, and Retry. */
export function GlobalTasksLoadError({ groupBy, filterDetailsOpen, message, onRetry }: {
  groupBy: GroupBy
  filterDetailsOpen: boolean
  message: string
  onRetry: () => void
}) {
  return (
    <TablePage
      route="global-tasks"
      density="empty"
      rootProps={{
        'data-presentation': groupBy === 'none' ? 'summary' : 'cards',
        'data-filter-details': String(filterDetailsOpen),
      }}
      className="pb-[calc(90px+env(safe-area-inset-bottom))]"
      bodyClassName="gap-[22px]"
    >
      <CenteredState
        icon={<LayersIcon />}
        tone="danger"
        title="Tasks across projects did not load"
        subtitle={message}
        actions={<Button variant="outline" onClick={onRetry}>Retry</Button>}
      />
    </TablePage>
  )
}

