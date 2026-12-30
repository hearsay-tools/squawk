import type { ReactNode } from 'react'
import { XIcon } from 'lucide-react'
import { Link } from 'react-router'
import { useWorkspaceCount, type useFlightData } from './use-flight-data'
import { PlusIcon } from '@/components/design-icons'
import { BoardPage, PageShellEmptyState, pageShellDensity, useStationPageHeading } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { scopeTo } from '@/lib/project-router'
import { WorkspaceUnreadNotice } from '@/routes/global-tasks-states'
import { FlightLock } from './flight-lock'
import { FlightList } from './flight-list'
import { usePageWidth } from '@/lib/use-page-width'
import { flightRows, type Flight } from './flight-model'
import type { flightGroup } from './flight-group'
import { flightLayout } from './flight-layout'
import { FlightLegend } from './flight-legend'
import { FlightScope } from './flight-scope'
import { useFlightSelection } from './use-flight-selection'
import { useServerNow } from './use-server-now'
import '@/routes/task-lists.css'

interface FlightPageProps {
  group: ReturnType<typeof flightGroup>
  projectId: string | null
  name: string
  /** Where the empty page starts a task. Null while the server has no project. */
  newTaskProject: string | null | undefined
  data: ReturnType<typeof useFlightData>
  all: readonly Flight[]
  visible: readonly Flight[]
  unreadIds?: readonly string[] | undefined
  truncated?: readonly string[] | undefined
  unread: readonly string[]
  pending: boolean
  failed: boolean
  retry: () => void
  filtered: boolean
  clear: () => void
  children: ReactNode
  details?: boolean
  extra?: ReactNode
  otherResults?: boolean
}

function flightNotice({ availability, activity, loading }: FlightPageProps['data'], partial: boolean) {
  if (loading) return 'Loading stages and last outputs…'
  if (availability !== 'available') return 'Live data is unavailable. Stages and last outputs are missing.'
  if (activity.isError) {
    const reason = activity.data ? 'Live updates stopped.' : 'Could not load live data.'
    return `${reason} Stages and last outputs are missing.`
  }
  return partial ? 'Some stages and last outputs are missing.' : undefined
}

function Empty({ filtered, clear, projectId, newTaskProject }: FlightPageProps) {
  if (filtered) return <PageShellEmptyState slot="working-filtered-empty" title="No matching tasks" description="No tasks in flight match these filters."
    actions={<Button variant="outline" data-action="clear-task-filters" onClick={clear}>Clear filters</Button>} />
  return <PageShellEmptyState slot="flight-empty" title="No tasks running or holding" description="Tasks appear here when they start or join the queue."
    actions={<>
      {newTaskProject !== null && <Button size="sm" asChild><Link to={scopeTo(newTaskProject ?? 'default', '/new')}><PlusIcon aria-hidden="true" />New task</Link></Button>}
      <Button variant="outline" size="sm" asChild><Link to={scopeTo(projectId, '/finished')}>View finished</Link></Button>
    </>} />
}

function Notices({ props, notice }: { props: FlightPageProps; notice: string | undefined }) {
  const { unread, pending, failed, name, retry, data: { activity, availability } } = props
  return (
    <>
      <WorkspaceUnreadNotice unread={unread} onRetry={retry} />
      {pending && <p role="status">Loading working tasks…</p>}
      {failed && <p role="alert">Could not read tasks for {name}. <Button variant="outline" size="sm" onClick={retry}>Retry</Button></p>}
      {notice && <p role="status" className="text-sm text-muted-foreground">{notice}{availability === 'available' && activity.isError && <Button variant="ghost" size="sm" onClick={() => void activity.refetch()}>Retry</Button>}</p>}
    </>
  )
}

function waitingForPage({ pending, failed, data }: FlightPageProps) {
  return data.offline || pending || failed || data.loading || (data.availability === 'available' && data.activity.isError)
}

/** An absent task is conclusive only for a project we could read in full. */
function projectKnown(props: FlightPageProps, id: string) {
  if (waitingForPage(props) || props.unreadIds?.includes(id) || props.truncated?.includes(id)) return false
  const project = props.data.snapshot?.projects.find(item => item.projectId === id)
  // A complete workspace snapshot includes even unloaded projects. A missing one has left.
  return !project || (project.loaded && !project.unavailable)
}

export function FlightPage(props: FlightPageProps) {
  const { projectId, name, data, all, group, unread } = props
  const page = usePageWidth()
  const wide = page.width >= 1100
  const grouped = group.members.size > 0
  const visible = props.visible.filter(row => !grouped || (!row.global?.hostId && group.members.has(row.key)))
  const local = all.filter(row => !row.global?.hostId)
  const incomplete = waitingForPage(props) || props.unread.length > 0
  // The two streams can arrive in either order. A single unmatched summary is not a read failure.
  const notice = flightNotice(data, unread.length > 0)
  // An unread project does not remove known workers from the other projects.
  useWorkspaceCount(projectId === null && data.hasMembership && !props.pending && !props.failed ? local.length : undefined)
  const header = useStationPageHeading({
    station: 'working', scope: name, loadFailed: incomplete,
  })
  return (
    <BoardPage fillHeight={wide} rootRef={page.ref} route={projectId === null ? 'global-working' : 'working'} header={header} headerSpacing="compact"
      density={pageShellDensity(visible.length)} bodyClassName="gap-2 md:gap-3.5" rootProps={{ 'data-filter-details': props.details }}>
      {props.children}
      {data.offline
        ? <p data-slot="last-known" className="text-sm font-medium text-muted-foreground">Last known tasks in flight</p>
        : <Notices props={props} notice={notice} />}
      <FlightBoard key={projectId ?? ''} props={props} visible={visible} wide={wide} />
    </BoardPage>
  )
}

function GroupChip({ group, count }: { group: FlightPageProps['group']; count: number | undefined }) {
  return <Button className="self-start rounded-full" size="sm" variant="outline" onClick={() => group.show([])}
    aria-label={count === undefined ? 'Show all tasks' : `Show all tasks, now ${count} of a group`}>
    {count === undefined ? 'Task group' : `${count} ${count === 1 ? 'task' : 'tasks'} of a group`} <XIcon className="size-3.5" aria-hidden="true" />
  </Button>
}

function FlightBoard({ props, visible, wide }: { props: FlightPageProps; visible: Flight[]; wide: boolean }) {
  const { all, group, data } = props
  const grouped = group.members.size > 0
  const incomplete = waitingForPage(props) || props.unread.length > 0
  const { activity, snapshot } = data
  const now = useServerNow(snapshot?.generatedAt, activity.dataUpdatedAt, all)
  const keys = new Set(visible.map(row => row.key))
  const ordered = flightRows(all, now)
  const rows = ordered.filter(row => keys.has(row.key))
  const selection = useFlightSelection(ordered, rows, wide)
  const groupReady = [...group.members].every(key => projectKnown(props, key.slice(0, key.lastIndexOf('/'))))
  const count = grouped && groupReady ? all.filter(row => !row.global?.hostId && group.members.has(row.key)).length : undefined
  const showEmpty = grouped ? groupReady : !data.offline && !props.otherResults && (!incomplete || (props.filtered && all.length > 0))
  return <>
    {grouped && <GroupChip group={group} count={count} />}
    <div className={wide ? 'flex min-h-0 flex-1 gap-6' : 'flex items-start gap-6'}>
      <div className={wide ? 'min-w-0 flex-1 overflow-y-auto' : 'min-w-0 flex-1'}>
        {rows.length > 0 && <FlightList selection={selection} rows={rows} total={all.length} />}
        {!rows.length && showEmpty &&
          <Empty {...props} filtered={grouped || props.filtered} />}
        {!grouped && props.extra}
      </div>
      {wide && <FlightSide props={props} rows={rows} now={now} selection={selection} />}
    </div>
  </>
}

function FlightSide({ props, rows, now, selection }: {
  props: FlightPageProps; rows: ReturnType<typeof flightRows>; now: number; selection: ReturnType<typeof useFlightSelection>
}) {
  const { group, data: { snapshot, dial } } = props
  if (!dial && !selection.pin && !selection.current) return null
  const uncertain = Boolean(selection.pin && !projectKnown(props, selection.pin.projectId))
  const layout = dial ? flightLayout(rows, now, 400) : undefined
  const plotted = layout?.marks.flatMap(mark => mark.members) ?? []
  const holding = plotted.filter(task => task.holding).length
  return <aside className="flight-side" aria-label="Scope and lock">
    {layout && <>
      <FlightScope layout={layout} selectedKey={selection.selectedKey}
        hoveredKey={selection.hover} onHover={selection.setHover}
        onActivate={members => members.length > 1 ? group.show(members) : selection.activate(members)} />
      <FlightLegend slot="flight-legend" running={plotted.length - holding} holding={holding} tasks={plotted} />
    </>}
    <FlightLock now={now} selection={selection} projects={snapshot?.projects} uncertain={uncertain} />
  </aside>
}
