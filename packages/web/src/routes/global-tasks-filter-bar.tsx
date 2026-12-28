import * as React from 'react'
import { Link } from 'react-router'

import type { ProjectListEntry } from '@open-mercato/cezar-api-client'
import { controlLocation } from '@open-mercato/cezar-api-client/contract/control-locations'

import { SlidersHorizontalIcon, XIcon } from '@/components/design-icons'
import { Count } from '@/components/data-primitives'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { FacetFilter, SegmentedControl, ToggleChip } from '@/components/facet-filter'
import {
  GROUP_BY_OPTIONS,
  LOCAL_HOST_FILTER,
  UNTAGGED,
  canReset,
  facetCounts,
  projectFilterValue,
  resetCount,
  tagValuesOf,
  taskHostValue,
  tasksExcludingFacet,
  toggleGroupBy,
  type FacetId,
  type GlobalTask,
  type GlobalTaskFilters,
  type GroupBy,
} from '@/lib/global-tasks'
import { allProjectTags } from '@/lib/project-tags'
import { rawRunStatusLabel } from '@/lib/status-semantics'
import type { ListView } from '@/lib/task-groups'
import type { RunStatus } from '@open-mercato/cezar-api-client'

/** The facet values picked inside the Filters panel. The origin row and the search box sit
 *  outside it, so they do not count. */
export function panelFacetCount(filters: GlobalTaskFilters): number {
  return (filters.hosts?.length ?? 0) + (filters.projects?.length ?? 0) + filters.tags.length + filters.statuses.length + filters.workflows.length
}

const QUERY_DEBOUNCE_MS = 250

/** Debounced search draft that stays synced with URL query changes from navigation or Reset. */
export function useQueryDraft(query: string, send: (query: string) => void) {
  const [queryDraft, setQueryDraft] = React.useState(query)
  const sentQuery = React.useRef(query)
  React.useEffect(() => {
    if (query !== sentQuery.current) setQueryDraft(query)
    sentQuery.current = query
  }, [query])
  React.useEffect(() => {
    if (queryDraft === sentQuery.current) return
    const timer = setTimeout(() => {
      sentQuery.current = queryDraft
      send(queryDraft)
    }, QUERY_DEBOUNCE_MS)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryDraft])
  return [queryDraft, setQueryDraft] as const
}

/** Shared Filters toggle button for workspace task lists (Finished and Working). */
export function FiltersToggleButton({
  open,
  narrowing,
  label = 'Filters',
  onClick,
}: {
  open: boolean
  narrowing: number
  label?: string
  onClick: () => void
}) {
  return (
    <Button
      variant="outline"
      data-slot="filters-toggle"
      data-active={open || narrowing > 0}
      className={cn(
        'max-md:px-2.5',
        (open || narrowing > 0) &&
          'border-accent-strong bg-accent-strong/10 text-accent-text hover:bg-accent-strong/15 hover:text-accent-text',
      )}
      aria-expanded={open}
      aria-controls="global-tasks-filters"
      onClick={onClick}
    >
      <SlidersHorizontalIcon aria-hidden="true" />
      <span className="max-md:sr-only">{label}</span>
      {narrowing > 0 ? <Count variant="accent" data-slot="filters-count" aria-hidden="true" value={narrowing} /> : null}
    </Button>
  )
}

/**
 * The filter row.
 *
 * Two shapes, chosen by what the facet IS rather than for variety:
 *
 *  - **Tags are laid out flat**, as one-click toggle chips. They are the reason this page exists
 *    ("show me the storefront work"), there are rarely more than a dozen, and seeing the whole
 *    set is most of the value — a popover would hide exactly what the user came to look at.
 *  - **Everything else is a searchable multi-select pill.** A workspace can hold forty projects
 *    and a dozen workflows; those do not lay out flat, and they do not need to.
 *
 * Every option carries the number of rows it would leave, counted against the list as the OTHER
 * facets narrow it — so a filter that would empty the table says so before it is clicked. And
 * every option list except the tags is derived from the tasks ACTUALLY on the page: an option
 * that can only ever produce an empty table is a dead end wearing a control's clothes. Tags are
 * the deliberate exception, taken from the registry, because a tag on a project with no tasks
 * yet is still the answer to "which repos are in this group?".
 */
function inc(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1)
}

function collectUnselectedCounts(
  visible: readonly GlobalTask[],
  filters: GlobalTaskFilters,
  hasHosts: boolean,
) {
  const hosts = new Map<string, number>()
  const projects = new Map<string, number>()
  const tags = new Map<string, number>()
  const statuses = new Map<string, number>()
  const workflows = new Map<string, number>()
  const countHosts = hasHosts && (!filters.hosts || filters.hosts.length === 0)
  const countProjects = !filters.projects || filters.projects.length === 0
  const countTags = filters.tags.length === 0
  const countStatuses = filters.statuses.length === 0
  const countWorkflows = filters.workflows.length === 0
  if (countHosts || countProjects || countTags || countStatuses || countWorkflows) {
    for (const task of visible) {
      if (countHosts) inc(hosts, taskHostValue(task))
      if (countProjects) inc(projects, projectFilterValue(task.run.projectId, task.hostId))
      if (countTags) for (const tag of tagValuesOf(task)) inc(tags, tag)
      if (countStatuses) inc(statuses, task.run.status)
      if (countWorkflows) inc(workflows, task.run.workflow)
    }
  }
  return { hosts, projects, tags, statuses, workflows }
}

function collectCatalog(tasks: readonly GlobalTask[], hasHosts: boolean) {
  const projects = new Map<string, string>()
  const statuses = new Set<string>()
  const workflows = new Set<string>()
  for (const task of tasks) {
    const projectValue = projectFilterValue(task.run.projectId, task.hostId)
    if (!projects.has(projectValue)) {
      projects.set(projectValue, hasHosts && task.hostLabel ? `${task.projectName} · ${task.hostLabel}` : task.projectName)
    }
    statuses.add(task.run.status)
    workflows.add(task.run.workflow)
  }
  return {
    projects: [...projects.entries()],
    statuses: [...statuses].sort((a, b) => a.localeCompare(b)),
    workflows: [...workflows].sort((a, b) => a.localeCompare(b)),
  }
}

export function FilterBar({
  filters,
  onToggle,
  onClearFacet,
  onClearAll,
  groupBy,
  onGroupByChange,
  projects,
  hosts = [],
  tasks,
  visible,
  view,
}: {
  filters: GlobalTaskFilters
  onToggle: (facet: FacetId, value: string) => void
  onClearFacet: (facet: FacetId) => void
  onClearAll: () => void
  groupBy: GroupBy
  onGroupByChange?: ((next: GroupBy) => void) | undefined
  projects: readonly ProjectListEntry[]
  /** Saved remote hosts on root All tasks; empty hides the Host facet completely. */
  hosts?: readonly { id: string; label: string }[]
  tasks: readonly GlobalTask[]
  /** Already-filtered visible tasks, reused for unselected facets to avoid redundant passes. */
  visible?: readonly GlobalTask[]
  view: ListView
}) {
  const tags = React.useMemo(() => allProjectTags(projects), [projects])
  const hasHosts = hosts.length > 0

  // One shared pass over `visible` for every unselected facet; only selected facets run
  // `tasksExcludingFacet`. Eliminates 5 redundant loops and per-row array allocations per delta.
  const counts = React.useMemo(() => {
    const base = visible !== undefined
      ? collectUnselectedCounts(visible, filters, hasHosts)
      : { hosts: new Map<string, number>(), projects: new Map<string, number>(), tags: new Map<string, number>(), statuses: new Map<string, number>(), workflows: new Map<string, number>() }
    const selected = (facet: FacetId, picked: readonly string[] | undefined, valueOf: (task: GlobalTask) => readonly string[], fallback: Map<string, number>) =>
      visible !== undefined && (!picked || picked.length === 0)
        ? fallback
        : facetCounts(tasksExcludingFacet(tasks, filters, view, facet), valueOf)
    return {
      hosts: hasHosts ? selected('hosts', filters.hosts, (task) => [taskHostValue(task)], base.hosts) : base.hosts,
      projects: selected('projects', filters.projects, (task) => [projectFilterValue(task.run.projectId, task.hostId)], base.projects),
      tags: selected('tags', filters.tags, tagValuesOf, base.tags),
      statuses: selected('statuses', filters.statuses, (task) => [task.run.status], base.statuses),
      workflows: selected('workflows', filters.workflows, (task) => [task.run.workflow], base.workflows),
    }
  }, [tasks, visible, filters, view, hasHosts])

  const catalog = React.useMemo(() => collectCatalog(tasks, hasHosts), [tasks, hasHosts])

  const projectOptions = React.useMemo(
    () => catalog.projects.map(([value, label]) => ({ value, label, count: counts.projects.get(value) ?? 0 })),
    [catalog.projects, counts.projects],
  )

  const hostOptions = React.useMemo(() => {
    if (!hasHosts) return []
    return [
      { value: LOCAL_HOST_FILTER, label: 'This server', count: counts.hosts.get(LOCAL_HOST_FILTER) ?? 0 },
      ...hosts.map((host) => ({ value: host.id, label: host.label, count: counts.hosts.get(host.id) ?? 0 })),
    ]
  }, [hasHosts, hosts, counts.hosts])

  const statusOptions = React.useMemo(
    () =>
      catalog.statuses.map((status) => ({
        value: status,
        label: rawRunStatusLabel(status as RunStatus),
        count: counts.statuses.get(status) ?? 0,
      })),
    [catalog.statuses, counts.statuses],
  )

  const workflowOptions = React.useMemo(
    () =>
      catalog.workflows.map((workflow) => ({
        value: workflow,
        label: workflow,
        count: counts.workflows.get(workflow) ?? 0,
      })),
    [tasks, counts.workflows],
  )

  return (
    <div
      id="global-tasks-filters"
      data-slot="global-tasks-filters"
      className="flex flex-col gap-2"
    >
      <div className="flex flex-wrap items-center gap-1.5">
        {hasHosts ? (
          <FacetFilter
            slot="host"
            label="Host"
            selected={filters.hosts ?? []}
            onToggle={(value) => onToggle('hosts', value)}
            onClear={() => onClearFacet('hosts')}
            options={hostOptions}
            emptyLabel="No hosts"
          />
        ) : null}
        <FacetFilter
          slot="project"
          label="Project"
          selected={filters.projects ?? []}
          onToggle={(value) => onToggle('projects', value)}
          onClear={() => onClearFacet('projects')}
          options={projectOptions}
          emptyLabel="No tasks to filter"
        />
        <FacetFilter
          slot="status"
          label="Status"
          selected={filters.statuses}
          onToggle={(value) => onToggle('statuses', value)}
          onClear={() => onClearFacet('statuses')}
          options={statusOptions}
          emptyLabel="No tasks to filter"
        />
        <FacetFilter
          slot="workflow"
          label="Workflow"
          selected={filters.workflows}
          onToggle={(value) => onToggle('workflows', value)}
          onClear={() => onClearFacet('workflows')}
          options={workflowOptions}
          emptyLabel="No tasks to filter"
        />
        {onGroupByChange && <div data-slot="group-controls" className="flex flex-wrap items-center gap-2"><span className="mx-1 h-5 w-px bg-border" aria-hidden="true" />
        <span className="text-xs font-medium text-soft-foreground">Group by</span>
        {/* Pressing the pressed one releases it — see `toggleGroupBy`, which is why there is
            no "None" button to hunt for. */}
        <SegmentedControl
          slot="group-by"
          label="Group tasks by"
          value={groupBy}
          options={GROUP_BY_OPTIONS}
          onChange={(picked) => onGroupByChange(toggleGroupBy(groupBy, picked))}
        /></div>}
        {canReset({ filters, groupBy }) ? (
          <button
            type="button"
            data-action="clear-filters"
            onClick={onClearAll}
            className="ml-auto inline-flex h-7 items-center gap-1 rounded-full px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
          >
            <XIcon className="size-3" aria-hidden="true" />
            Clear
            {resetCount({ filters, groupBy }) > 0 ? ` (${resetCount({ filters, groupBy })})` : null}
          </button>
        ) : null}
      </div>

      {tags.length > 0 ? (
        <div data-slot="tag-filters" className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium text-soft-foreground">Tags</span>
          {tags.map((tag) => (
            <ToggleChip
              key={tag}
              slot="tag-filter"
              tone="tag"
              label={tag}
              count={counts.tags.get(tag) ?? 0}
              selected={filters.tags.some((picked) => picked.toLowerCase() === tag.toLowerCase())}
              onToggle={() => onToggle('tags', tag)}
            />
          ))}
          {/* Last, and named as the leftovers it is: "which repos still need labelling?" is a
              real question, and it is the one this chip answers. */}
          <ToggleChip
            slot="tag-filter"
            label="Untagged"
            count={counts.tags.get(UNTAGGED) ?? 0}
            selected={filters.tags.includes(UNTAGGED)}
            onToggle={() => onToggle('tags', UNTAGGED)}
          />
        </div>
      ) : (
        // Not silence: a workspace with no tags anywhere is the ONE state where the feature is
        // invisible, and the sentence that fixes it is one line long — with the door in it,
        // since the pane that fixes it is two clicks away and outside this page.
        <p data-slot="no-tags-hint" className="text-xs text-soft-foreground">
          Tag connected repositories in{' '}
          <Link to="/settings/global/projects" className="font-medium text-accent-text hover:underline">
            {controlLocation('projects')}
          </Link>{' '}
          {onGroupByChange ? 'to group their tasks together here.' : 'to filter their results together here.'}
        </p>
      )}
    </div>
  )
}
