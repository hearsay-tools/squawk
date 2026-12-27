import './task-lists.css'

import * as React from 'react'
import { ListChecksIcon, SearchXIcon } from 'lucide-react'
import { Link } from 'react-router'
import type { RunSummary } from '@open-mercato/cezar-api-client'

import { CenteredState } from '@/components/centered-state'
import { Count } from '@/components/data-primitives'
import { ArchiveIcon, LayersIcon, PlusIcon } from '@/components/design-icons'
import { PageShellActionButton, PageShellSparseFooter, TablePage, pageShellDensity, stationPageHeading } from '@/components/page-shell'
import { StationPageContext } from '@/components/shell-contexts'
import { ReferenceStatusProvider } from '@/components/reference-status'
import { TaskListFocusBoundary } from '@/components/task-list-items'
import { StatusGroupSection } from '@/components/task-status-groups'
import { TaskTable } from '@/components/task-table'
import { Button } from '@/components/ui/button'
import { unifiedTableColumns } from '@/lib/task-columns'
import { BUCKET_ORDER } from '@/lib/task-groups'
import type { TaskRowModel } from '@/lib/task-model'
import { groupTaskRows, type TaskStatusGroup } from '@/lib/task-origin'
import { TaskTitleEditorProvider } from '@/lib/task-title-editor'
import { useIsDesktop } from '@/lib/use-desktop'
import { UnreadResults } from './hangar/unread-results'
import type { FinishedEmpty, FinishedLoad, FinishedSource } from './finished-source'
import {
  ListCount,
  TaskBulkActions,
  TaskControlStrip,
  TaskViewTabs,
  TasksLoading,
  areAllGroupsCollapsed,
  taskListHeader,
  useTaskHeaderScope,
} from './task-list-parts'

const SUMMARY_COLUMNS = unifiedTableColumns()
const NO_GROUPS: TaskStatusGroup<TaskRowModel>[] = []
const NO_RUNS: readonly RunSummary[] = []
const noRename = () => undefined

/** The page's own state, derived once and shared by its parts. */
interface FinishedList {
  desktop: boolean
  /** The resource table is chosen; a phone keeps its cards. */
  resources: boolean
  groups: TaskStatusGroup<TaskRowModel>[]
  showReferences: boolean
}

/**
 * The Finished page of a project (`/p/:projectId/finished`) and of the workspace (`/finished`)
 * (hearsay-tools/squawk#5873): the header with its tabs and bulk actions, the control strip, the
 * grouped list and its loading, empty and error states.
 */
export function FinishedPage({ source }: { source: FinishedSource }) {
  if (source.load.state === 'page-failed') return <FailedPage source={source} load={source.load} />
  return (
    <ReferenceStatusProvider {...source.references}>
      <TaskTitleEditorProvider runs={source.rename?.runs ?? NO_RUNS} onRename={source.rename?.commit ?? noRename}>
        <FinishedFrame source={source} />
      </TaskTitleEditorProvider>
    </ReferenceStatusProvider>
  )
}

function rootProps({ facets, sections }: FinishedSource, resources = false) {
  return {
    'data-presentation': resources ? 'resources' : sections ? 'cards' : 'summary',
    'data-filter-details': facets && String(facets.open),
  }
}

function FinishedFrame({ source }: { source: FinishedSource }) {
  const context = React.useContext(StationPageContext)
  const { columns, fixed, folds, load, rows, sections, view } = source
  const desktop = useIsDesktop()
  const [resources, setResources] = React.useState(false)
  const groups = React.useMemo(() => (sections ? NO_GROUPS : groupTaskRows(rows, view)), [sections, rows, view])
  const list: FinishedList = { desktop, resources, groups, showReferences: referencesVisible(source, groups) }
  const ready = load.state === 'ready'

  return (
    <TablePage
      route={fixed.route}
      density={ready ? pageShellDensity(rows.length) : 'full'}
      headerSpacing="compact"
      rootProps={rootProps(source, resources)}
      bodyClassName="gap-3"
      header={finishedHeader(context, source, useTaskHeaderScope(source.scope.label, source.scope.pending))}
      sparseFooter={ready && rows.length > 0 ? <FinishedFooter source={source} /> : undefined}
    >
      <TaskListFocusBoundary
        layout={`${sections?.by}:${desktop}:${resources}`}
        revision={sections?.items ?? groups}
        visibilityRevision={JSON.stringify([BUCKET_ORDER.map(folds.isCollapsed), view, columns.expanded])}
        className="flex min-w-0 flex-1 flex-col gap-3"
      >
        <FinishedControls source={source} list={list} onToggleResources={() => setResources((shown) => !shown)} />
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          {source.facets?.bar}
          {source.notices}
          <FinishedResults source={source} list={list} />
          {source.afterList}
        </div>
      </TaskListFocusBoundary>
    </TablePage>
  )
}

/** The Reference column shows only while a row in view has a reference. */
function referencesVisible({ folds, sections }: FinishedSource, groups: FinishedList['groups']): boolean {
  const shown = sections?.items ?? groups.filter((group) => !folds.isCollapsed(group.label))
  return shown.some(({ rows }) => rows.some((row) => row.references.length > 0))
}

function finishedHeader(context: React.ContextType<typeof StationPageContext>, source: FinishedSource, scope: ReturnType<typeof useTaskHeaderScope>) {
  const { bulk, count, fixed, newTaskTo, setView, tabCounts, view } = source
  const tabs = (
    <TaskViewTabs
      view={view}
      onSelect={setView}
      activeCount={tabCounts.active}
      archivedCount={tabCounts.archived}
      trailing={count ? <ListCount slot={fixed.countSlot} {...count} /> : null}
    />
  )
  const heading = stationPageHeading(context, {
    station: 'finished',
    loadFailed: source.load.state === 'failed',
    scope: scope.scope ?? false,
    subtitle: source.unread && source.unread.failedUnread > 0 && source.unread.finishedUnread > 0
      ? `${source.unread.finishedUnread} finished ${source.unread.finishedUnread === 1 ? 'result is' : 'results are'} unread too.`
      : undefined,
  })
  return {
    ...heading,
    ...taskListHeader({ ready: scope.ready, status: tabs }),
    secondaryActions: <TaskBulkActions surface="desktop" view={view} {...bulk} />,
    primaryAction:
      newTaskTo === null ? undefined : (
        <PageShellActionButton asChild variant="primary" data-slot="new-task-inline">
          <Link to={newTaskTo}>
            <PlusIcon aria-hidden="true" />
            New task
          </Link>
        </PageShellActionButton>
      ),
  }
}

function FinishedFooter({ source: { fixed, footer, newTaskTo } }: { source: FinishedSource }) {
  if (footer === undefined) return null
  return (
    <PageShellSparseFooter
      summary={footer}
      actions={
        newTaskTo === null ? undefined : (
          <Button variant="outline" size="sm" asChild>
            <Link to={newTaskTo}>{fixed.footerAction}</Link>
          </Button>
        )
      }
    />
  )
}

function FinishedControls({
  source,
  list,
  onToggleResources,
}: {
  source: FinishedSource
  list: FinishedList
  onToggleResources: () => void
}) {
  const { bulk, columns, facets, fixed, folds, origin, resourceTable, search, view } = source
  const labels = list.groups.map((group) => group.label)
  return (
    <TaskControlStrip
      query={search.text}
      onQueryChange={search.set}
      searchPlaceholder={fixed.search.placeholder[list.desktop ? 'desktop' : 'phone']}
      searchLabel={fixed.search.label}
      origin={origin.value}
      originCounts={origin.counts}
      taskFilters={origin.filters}
      originsKnown={origin.known}
      onOriginChange={origin.set}
      columns={resourceTable && list.resources ? resourceTable.columns : SUMMARY_COLUMNS}
      showReferences={list.resources || list.showReferences}
      expandedColumns={columns.expanded}
      columnsPending={columns.pending}
      onToggleColumn={columns.toggle}
      detailedTable={list.resources}
      onToggleDetailed={resourceTable && onToggleResources}
      groupLabels={labels}
      allGroupsCollapsed={areAllGroupsCollapsed(labels, folds.isCollapsed)}
      onSetAllFolds={folds.setAll}
      extraControls={facets?.toggle}
      mobileOriginOpen={facets && (facets.open || origin.value !== 'all')}
      mobileActions={<TaskBulkActions surface="mobile" view={view} {...bulk} />}
    />
  )
}

function FinishedResults({ source, list }: { source: FinishedSource; list: FinishedList }) {
  const { empty, fixed, folds, load, rows, sections, view } = source
  if (load.state !== 'ready') {
    return load.state === 'failed'
      ? <TasksLoading error={load.message} onRetry={load.retry} />
      : <TasksLoading label={fixed.loadingLabel} />
  }
  const unread = source.unread?.rows ?? []
  const unreadColumn = unread.length > 0 ? <UnreadResults rows={unread} actions={source.actions} now={source.now} /> : null
  if (rows.length === 0) return unreadColumn ?? (empty ? <EmptyList source={source} empty={empty} /> : null)
  if (sections) return <>{unreadColumn}<SectionedRows source={source} list={list} sections={sections} /></>
  return <>{unreadColumn}{list.groups.map((group) => (
    <StatusGroupSection
      key={group.label}
      id={`${fixed.groupIdPrefix}-${view}-${group.label.replaceAll(' ', '-')}`}
      label={group.label}
      count={group.rows.length}
      // The heading reports a failed member on Finished alone.
      members={group.label === 'Finished' ? group.rows.map((row) => row.run) : NO_RUNS}
      folded={folds.isFolded(group.label)}
      collapsed={folds.isCollapsed(group.label)}
      onToggle={() => folds.toggle(group.label)}
    >
      <FinishedRows source={source} list={list} rows={group.rows} />
    </StatusGroupSection>
  ))
}</>}

/** The rows under a reader's own grouping: pins first in each, and one visible table head. */
function SectionedRows({
  source,
  list,
  sections,
}: {
  source: FinishedSource
  list: FinishedList
  sections: NonNullable<FinishedSource['sections']>
}) {
  return sections.items.map((section, index) => (
    <section key={section.key} data-slot="task-group" data-group-key={section.key}>
      <h2 className="mb-1.5 flex items-center gap-2 text-[12px] font-semibold tracking-[0.04em] text-soft-foreground uppercase">
        {section.heading}
        <Count value={section.rows.length} className="font-mono text-xs font-medium" />
      </h2>
      <FinishedRows
        source={source}
        list={list}
        rows={
          source.view === 'archived'
            ? section.rows
            : [...section.rows].sort((a, b) => Number(b.pinned) - Number(a.pinned))
        }
        showHeader={index === 0}
        // A project's heading already names it.
        showProject={sections.by !== 'project'}
      />
    </section>
  ))
}

function FinishedRows({
  source,
  list,
  rows,
  ...table
}: {
  source: FinishedSource
  list: FinishedList
  rows: readonly TaskRowModel[]
  showHeader?: boolean
  showProject?: boolean
}) {
  const { actions, columns, fixed, metrics, now, resourceTable, view } = source
  // The archive ignores pins, so a pin there would have nowhere to show its result.
  const togglePin = view === 'archived' ? undefined : actions.togglePin
  if (resourceTable && list.resources && list.desktop) {
    return (
      <resourceTable.Table
        rows={rows}
        columns={resourceTable.columns}
        choices={columns}
        now={now}
        onArchive={actions.archive}
        onTogglePin={togglePin}
      />
    )
  }
  return (
    <TaskTable
      items={rows}
      density={list.desktop ? 'table' : 'card'}
      now={now}
      showReferences={list.showReferences}
      expandedColumns={columns.expanded}
      showTokens={metrics.tokens}
      showCost={metrics.cost}
      allowRename={list.desktop && source.rename !== undefined}
      onTogglePin={togglePin}
      onQuickArchive={actions.archive}
      onSwipeArchive={actions.archive}
      onArchive={actions.setArchived}
      onSetRead={actions.setRead}
      busy={actions.busy}
      {...fixed.table}
      {...table}
    />
  )
}

const EMPTY_ICON: Record<FinishedEmpty['kind'], React.ReactNode> = {
  'search-miss': <SearchXIcon />,
  archive: <ArchiveIcon />,
  'no-tasks': <ListChecksIcon />,
}

function EmptyList({ source: { newTaskTo }, empty }: { source: FinishedSource; empty: FinishedEmpty }) {
  const invite = empty.inviteTask === true
  return (
    <div data-slot="tasks-empty" data-empty-kind={empty.kind} className="flex flex-1 flex-col">
      <CenteredState
        heading="h2"
        icon={EMPTY_ICON[empty.kind]}
        tone={invite ? 'primary' : 'neutral'}
        backdrop={invite}
        title={empty.title}
        subtitle={empty.subtitle}
        actions={
          empty.onShowAll ? (
            <Button variant="outline" data-action="clear-task-filters" onClick={empty.onShowAll}>
              Show all tasks
            </Button>
          ) : invite && newTaskTo !== null ? (
            <Button asChild>
              <Link to={newTaskTo}>
                <PlusIcon aria-hidden="true" />
                New task
              </Link>
            </Button>
          ) : undefined
        }
      />
    </div>
  )
}

function FailedPage({
  source,
  load,
}: {
  source: FinishedSource
  load: Extract<FinishedLoad, { state: 'page-failed' }>
}) {
  const context = React.useContext(StationPageContext)
  return (
    <TablePage
      route={source.fixed.route}
      density="empty"
      rootProps={rootProps(source)}
      className="pb-[calc(90px+env(safe-area-inset-bottom))]"
      bodyClassName="gap-[22px]"
      header={stationPageHeading(context, { station: 'finished', loadFailed: true, scope: useTaskHeaderScope(source.scope.label, source.scope.pending).scope })}
    >
      <CenteredState
        heading="h2"
        icon={<LayersIcon />}
        tone="danger"
        title={load.title}
        subtitle={load.message}
        actions={<Button variant="outline" onClick={load.retry}>Retry</Button>}
      />
    </TablePage>
  )
}
