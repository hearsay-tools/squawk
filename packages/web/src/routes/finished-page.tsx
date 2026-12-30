import './task-lists.css'

import * as React from 'react'
import { Link, useSearchParams } from 'react-router'
import type { RunSummary } from '@open-mercato/cezar-api-client'

import { CenteredState } from '@/components/centered-state'
import { Count } from '@/components/data-primitives'
import { LayersIcon, PlusIcon } from '@/components/design-icons'
import { PageShellActionButton, PageShellHeader, PageShellSparseFooter, TablePage, pageShellDensity, stationPageHeading } from '@/components/page-shell'
import { StationPageContext } from '@/components/shell-contexts'
import { ReferenceStatusProvider } from '@/components/reference-status'
import { TaskListFocusBoundary } from '@/components/task-list-items'
import { OriginFilter, StatusGroupSection } from '@/components/task-status-groups'
import { TaskTable } from '@/components/task-table'
import { Button } from '@/components/ui/button'
import { unifiedTableColumns } from '@/lib/task-columns'
import { BUCKET_ORDER } from '@/lib/task-groups'
import type { TaskRowModel } from '@/lib/task-model'
import { groupTaskRows, type TaskStatusGroup } from '@/lib/task-origin'
import { TaskTitleEditorProvider } from '@/lib/task-title-editor'
import { useIsDesktop } from '@/lib/use-desktop'
import { MarkAllReadButton, useMarkAllRead } from './hangar/mark-all-read'
import { ReadResults } from './hangar/read-results'
import { FiltersToggleButton } from './global-tasks-filter-bar'
import { UnreadResults } from './hangar/unread-results'
import { BulkActionErrorAlert } from './global-tasks-states'
import { EmptyList } from './finished-empty'
import type { FinishedLoad, FinishedSource } from './finished-source'
import {
  ListCount,
  TaskBulkActions,
  TaskControlStrip,
  TaskSearchInput,
  TasksLoading,
  areAllGroupsCollapsed,
  taskListHeader,
  useTaskHeaderScope,
} from './task-list-parts'

const SUMMARY_COLUMNS = unifiedTableColumns()
const NO_GROUPS: TaskStatusGroup<TaskRowModel>[] = []
const NO_RESULTS: FinishedSource['unread']['shown'] = []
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
 * (hearsay-tools/squawk#5873): the two result columns or the grouped archive.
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

type ViewProps = { source: FinishedSource; heading: ReturnType<typeof useFinishedHeader>; markAll: ReturnType<typeof useMarkAllRead> }

/** A change of view must not freeze the live eligibility check for queued read marks. */
function FinishedFrame({ source }: { source: FinishedSource }) {
  const heading = useFinishedHeader(source)
  const [resources, setResources] = React.useState(false)
  const [settled, setSettled] = React.useState<readonly string[]>([])
  const shown = source.view === 'active' && source.load.state === 'ready' ? source.unread.shown.filter(row => !settled.includes(row.key)) : NO_RESULTS
  const markAll = useMarkAllRead(source.unread.stale ? NO_RESULTS : shown, source.unread.all)
  const props = { source, heading, markAll }
  return source.view === 'active' ? <Hangar {...props} setSettled={setSettled} /> :
    <Archive {...props} resources={resources} toggleResources={() => setResources(value => !value)} />
}

function Hangar({ source, heading, markAll, setSettled }: ViewProps & { setSettled: (keys: readonly string[]) => void }) {
  const { fixed, load, rows, unread } = source
  const desktop = useIsDesktop()
  const ready = load.state === 'ready'
  const { header, ready: scopeReady } = heading
  return <div className="@container/hangar min-w-0 w-full">
    <TablePage route={fixed.route} density={ready ? pageShellDensity(rows.length + unread.shown.length) : 'full'} headerSpacing="compact"
      rootProps={{ 'data-presentation': 'results', 'data-filter-details': source.facets && String(source.facets.open) }}
      sparseFooter={ready && rows.length > 0 ? <FinishedFooter source={source} /> : undefined}>
      <div data-slot="hangar-columns" className="grid min-w-0 grid-cols-1 items-start gap-6 @min-[1100px]/hangar:grid-cols-[minmax(0,2fr)_minmax(0,1.12fr)] @min-[1100px]/hangar:gap-[clamp(2rem,4cqi,4rem)]">
        <div className="min-w-0">
          <PageShellHeader {...header} subtitle={header.subtitle || markAll.rows.length ? (
            <span className="flex flex-wrap items-center gap-x-3">
              {header.subtitle && <span>{header.subtitle}</span>}
              <MarkAllReadButton all={markAll} />
            </span>
          ) : undefined} />
          <BulkActionErrorAlert message={markAll.error} onDismiss={markAll.dismissError} />
          {source.notices}
          {ready ? <UnreadResults key={unread.scope} marked={markAll.accepted} onSettled={setSettled} source={unread} now={source.now} showCost={source.metrics.cost} /> : <Loading source={source} />}
        </div>
        <TaskListFocusBoundary layout={`read:${desktop}`} revision={rows} className="min-w-0">
          <section aria-label="Read results" data-slot="hangar-read" className="@container/read flex min-w-0 flex-col gap-3 @min-[1100px]/hangar:[padding-block-start:1rem]">
            <div className="flex min-h-tap flex-wrap items-center justify-end gap-x-3 md:min-h-9">
              <h2 className="me-auto text-base font-semibold">Read results</h2>
              <div className="order-last hidden md:block @min-[24rem]/read:order-none">
                <TaskBulkActions surface="desktop" {...source.bulk} />
              </div>
              {scopeReady ? <HangarViewLink source={source} /> : <span data-slot="archive-link-placeholder" aria-busy="true" className="w-24" />}
            </div>
            <ReadControls source={source} />
            {ready && (rows.length ? <ReadResults source={source} /> : <EmptyResults source={source} />)}
            <ResultCount source={source} />
            {source.afterList}
          </section>
        </TaskListFocusBoundary>
      </div>
    </TablePage>
  </div>
}

function ReadControls({ source: { fixed, facets, search, origin, bulk } }: { source: FinishedSource }) {
  const [open, setOpen] = React.useState(origin.value !== 'all')
  const origins = origin.known && origin.filters.length > 0
  return <>
    <div data-slot="tasks-toolbar" className="flex min-w-0 items-center gap-2">
      <TaskSearchInput query={search.text} onQueryChange={search.set} placeholder="Search results" label={fixed.search.label} />
      <div className="order-2 flex shrink-0 gap-2">
        {facets?.toggle ?? (origins && <FiltersToggleButton label="Filter" open={open} narrowing={Number(origin.value !== 'all')} onClick={() => setOpen(!open)} />)}
        <TaskBulkActions surface="mobile" {...bulk} />
      </div>
    </div>
    {(facets?.open ?? open) && origins && <div id={facets ? undefined : 'global-tasks-filters'}><OriginFilter origin={origin.value} counts={origin.counts} taskFilters={origin.filters} onChange={origin.set} compact /></div>}
    {facets?.bar}
  </>
}

function ResultCount({ source: { count, fixed } }: { source: FinishedSource }) {
  return count ? <ListCount slot={fixed.countSlot} {...count} /> : null
}

function EmptyResults({ source }: { source: FinishedSource }) {
  const { empty } = source
  if (source.unread.shown.length > 0 && (empty || !source.unread.stale)) return <p className="px-1 text-sm text-muted-foreground">{empty?.kind === 'search-miss' ? 'No other result matches the search and the filters.' : 'No read results.'}</p>
  return empty ? <EmptyList source={source} empty={empty} /> : null
}

function Loading({ source: { load, fixed } }: { source: FinishedSource }) {
  return load.state === 'failed' ? <TasksLoading error={load.message} onRetry={load.retry} /> : <TasksLoading label={fixed.loadingLabel} />
}

function Archive({ source, heading, markAll, resources, toggleResources }: ViewProps & { resources: boolean; toggleResources: () => void }) {
  const { columns, fixed, folds, load, rows, sections, view } = source
  const desktop = useIsDesktop()
  const groups = React.useMemo(() => (sections ? NO_GROUPS : groupTaskRows(rows, view)), [sections, rows, view])
  const list: FinishedList = { desktop, resources, groups, showReferences: referencesVisible(source, groups) }
  const ready = load.state === 'ready'
  const { header, ready: scopeReady } = heading
  return (
    <TablePage
      route={fixed.route}
      density={ready ? pageShellDensity(rows.length + source.unread.shown.length) : 'full'}
      headerSpacing="compact"
      rootProps={rootProps(source, resources)}
      bodyClassName="gap-3"
      header={{ ...header, ...taskListHeader({ ready: scopeReady, status: <>
        <HangarViewLink source={source} />
        <span data-slot="archive-total" aria-current="page" className="text-sm font-medium text-foreground tabular-nums">Archived {source.viewCounts.archived}</span>
        <ResultCount source={source} />
      </> }) }}
      sparseFooter={ready && rows.length > 0 ? <FinishedFooter source={source} /> : undefined}
    >
      <TaskListFocusBoundary
        layout={`${sections?.by}:${desktop}:${resources}`}
        revision={sections?.items ?? groups}
        visibilityRevision={JSON.stringify([BUCKET_ORDER.map(folds.isCollapsed), view, columns.expanded])}
        className="flex min-w-0 flex-1 flex-col gap-3"
      >
        <BulkActionErrorAlert message={markAll.error} onDismiss={markAll.dismissError} />
        {source.notices}
        <FinishedControls source={source} list={list} onToggleResources={toggleResources} />
        <div className="flex min-w-0 flex-1 flex-col gap-3">
          {source.facets?.bar}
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

function HangarViewLink({ source: { view, viewCounts, setView } }: { source: FinishedSource }) {
  const [params] = useSearchParams()
  const next = view === 'active' ? 'archived' : 'active'
  const search = new URLSearchParams(params)
  if (next === 'archived') search.set('archived', '1')
  else search.delete('archived')
  return <Link data-slot="hangar-view-link" data-view={next} to={{ search: search.toString() }}
    className="inline-flex min-h-tap min-w-[6rem] items-center gap-1.5 data-[view=archived]:justify-end text-sm text-muted-foreground pointer-hover:text-foreground active:text-foreground focus-visible:outline-2 focus-visible:outline-ring md:min-h-9"
    onClick={event => {
      // Compose ordinary navigation with pending search writes. Modified clicks use the link.
      if (event.button || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      event.preventDefault()
      setView(next)
    }}>
    {next === 'archived' ? <span className="underline decoration-dotted underline-offset-4">Archive</span> : 'Results'}
    {viewCounts[next] !== 0 && <Count value={viewCounts[next]} />}
  </Link>
}

function useFinishedHeader(source: FinishedSource) {
  const context = React.useContext(StationPageContext)
  const scope = useTaskHeaderScope(source.scope.label, source.scope.pending)
  const { newTaskTo } = source
  const heading = stationPageHeading(context, {
    station: 'finished',
    loadFailed: source.load.state === 'failed' || source.unread.unreadable.length > 0 || source.unread.stale === true,
    scope: scope.scope ?? false,
  })
  const header = {
    ...heading,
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
  return { header, ready: scope.ready }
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
  const { columns, facets, fixed, folds, origin, resourceTable, search } = source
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
    />
  )
}

function FinishedResults({ source, list }: { source: FinishedSource; list: FinishedList }) {
  const { empty, fixed, folds, load, rows, sections, view } = source
  if (load.state !== 'ready') return <Loading source={source} />
  if (rows.length === 0) return empty ? <EmptyList source={source} empty={empty} /> : null
  if (sections) return <SectionedRows source={source} list={list} sections={sections} />
  return list.groups.map((group) => (
    <StatusGroupSection
      key={group.label}
      id={`${fixed.groupIdPrefix}-${view}-${group.label.replaceAll(' ', '-')}`}
      label={group.label}
      count={group.rows.length}
      members={NO_RUNS}
      folded={folds.isFolded(group.label)}
      collapsed={folds.isCollapsed(group.label)}
      onToggle={() => folds.toggle(group.label)}
    >
      <FinishedRows source={source} list={list} rows={group.rows} />
    </StatusGroupSection>
  ))
}

/** The rows under a reader's own grouping: one visible table head. */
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
        rows={section.rows}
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
  const { actions, columns, fixed, metrics, now, resourceTable } = source
  if (resourceTable && list.resources && list.desktop) {
    return (
      <resourceTable.Table
        rows={rows}
        columns={resourceTable.columns}
        choices={columns}
        now={now}
        onArchive={actions.archive}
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
      onQuickArchive={actions.archive}
      onArchive={actions.setArchived}
      onSetRead={actions.setRead}
      busy={actions.busy}
      {...fixed.table}
      {...table}
    />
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
