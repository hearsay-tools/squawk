import { useEffect, useState, type ReactNode } from 'react'
import { XIcon } from 'lucide-react'
import { useNavigate } from 'react-router'
import { useWorkspaceCount, type useFlightData } from './use-flight-data'
import { PlusIcon } from '@/components/design-icons'
import { BoardPage, PageShellEmptyState, pageShellDensity, useStationPageHeading } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { Link, scopeTo } from '@/lib/project-router'
import { WorkspaceUnreadNotice } from '@/routes/global-tasks-states'
import { openFlight } from './open-flight'
import { FlightList } from './flight-list'
import { usePageWidth } from '@/lib/use-page-width'
import { flightRow, flightRows, type Flight } from './flight-model'
import type { flightGroup } from './flight-group'
import { flightLayout } from './flight-layout'
import { FlightLegend } from './flight-legend'
import { FlightScope } from './flight-scope'
import { useFlightSelection } from './use-flight-selection'
import { useServerNow } from './use-server-now'
import '@/routes/task-lists.css'
import './flight-lock.css'

interface FlightPageProps {
  group: ReturnType<typeof flightGroup>
  projectId: string | null
  name: string
  /** Where the empty page starts a task. Null while the server has no project. */
  newTaskProject: string | null | undefined
  data: ReturnType<typeof useFlightData>
  all: readonly Flight[]
  visible: readonly Flight[]
  lastKnown?: readonly Flight[]
  /** The tasks that need the user, after search and filters. Only the scope shows them. */
  needsYou: readonly Flight[]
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

function groupMemberKnown(props: FlightPageProps, key: string) {
  const [first, second, third] = key.split('/')
  if (!third) return projectKnown(props, first!)
  const host = props.data.hosts?.hosts.find(item => item.id === first)
  return Boolean(host && !host.stale && !host.truncated.includes(second!))
}

export function FlightPage(props: FlightPageProps) {
  const { projectId, name, data, all, group, unread } = props
  const page = usePageWidth()
  const wide = page.width >= 1100
  const grouped = group.members.size > 0
  const visible = props.visible.filter(row => !grouped || group.members.has(row.key))
  const incomplete = waitingForPage(props) || props.unread.length > 0
  // The two streams can arrive in either order. A single unmatched summary is not a read failure.
  const notice = flightNotice(data, unread.length > 0)
  // An unread project does not remove known workers from the other projects.
  useWorkspaceCount(projectId === null && data.hasMembership && !props.pending && !props.failed ? all.length : undefined)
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

function listEmptyKnown(props: FlightPageProps) {
  const incomplete = waitingForPage(props) || props.unread.length > 0
  return !props.data.offline && !props.otherResults && (!incomplete || (props.filtered && props.all.length > 0))
}

function FlightBoard({ props, visible, wide }: { props: FlightPageProps; visible: Flight[]; wide: boolean }) {
  const { all, group, data } = props
  const grouped = group.members.size > 0
  const { activity, snapshot } = data
  const now = useServerNow(snapshot?.generatedAt, activity.dataUpdatedAt, [...all, ...props.needsYou])
  const keys = new Set(visible.map(row => row.key))
  const ordered = flightRows(all, now)
  const rows = ordered.filter(row => keys.has(row.key))
  const selection = useFlightSelection(ordered, rows, wide)
  const listed = grouped || !props.lastKnown ? rows : [...rows, ...flightRows(props.lastKnown, now)]
  const groupReady = [...group.members].every(key => groupMemberKnown(props, key))
  const count = grouped && groupReady ? all.filter(row => group.members.has(row.key)).length : undefined
  const showEmpty = grouped ? groupReady : listEmptyKnown(props)
  return <>
    {grouped && <GroupChip group={group} count={count} />}
    <div className={wide ? 'flex min-h-0 flex-1 gap-6' : 'flex items-start gap-6'}>
      <div ref={selection.list} tabIndex={-1} onKeyDown={selection.onKeyDown} className={`min-w-0 flex-1 focus-visible:-outline-offset-2 focus-visible:outline-2 focus-visible:outline-ring ${wide ? 'overflow-y-auto' : ''}`}>
        {listed.length > 0 && <FlightList selection={selection} rows={listed} total={all.length} />}
        {!listed.length && showEmpty &&
          <Empty {...props} filtered={grouped || props.filtered} />}
        {!grouped && props.extra}
      </div>
      {wide && <FlightSide props={props} rows={rows} now={now} selection={selection} />}
    </div>
  </>
}

/** The lock holds the thread's transcript, composer and markdown, so the page shows without it. A wide
 *  page fetches it at once, so a selection also opens while the server is away. Chrome remembers a
 *  failed import until the page reloads, so there is no second try. */
function useFlightLock() {
  const [lock, setLock] = useState<{ FlightLock?: typeof import('./flight-lock').FlightLock; failed?: boolean }>({})
  useEffect(() => {
    import('./flight-lock').then(({ FlightLock }) => setLock({ FlightLock }), () => setLock({ failed: true }))
  }, [])
  return lock
}

function LockNotLoaded({ failed, close }: { failed: boolean | undefined; close: () => void }) {
  return <div className="flex items-start gap-2 rounded-xl border border-border bg-card p-4 text-sm">
    {failed
      ? <div className="grid flex-1 justify-items-start gap-2"><p role="alert">Could not load the task details.</p><Button variant="outline" size="sm" onClick={() => window.location.reload()}>Reload page</Button></div>
      : <p role="status" className="flex-1 text-muted-foreground">Loading task details…</p>}
    <Button variant="ghost" size="icon-sm" className="-me-2 -my-2 shrink-0" aria-label="Close" title="Close (Esc)" onClick={close}><XIcon aria-hidden="true" /></Button>
  </div>
}

/** The selected task takes the place of the dial until the user closes it. */
function FlightSide({ props, rows, now, selection }: {
  props: FlightPageProps; rows: ReturnType<typeof flightRows>; now: number; selection: ReturnType<typeof useFlightSelection>
}) {
  const { group, data: { snapshot, dial } } = props
  const navigate = useNavigate()
  const { FlightLock, failed } = useFlightLock()
  if (selection.pin) return <aside className="flight-side" aria-label="Lock">
    {FlightLock ? <FlightLock now={now} selection={selection} projects={snapshot?.projects} uncertain={!projectKnown(props, selection.pin.projectId)} />
      : <LockNotLoaded failed={failed} close={selection.close} />}
  </aside>
  const needsYou = props.needsYou.filter(row => !group.members.size || group.members.has(row.key))
  if (!dial && !(props.data.summaryDial && (rows.length || needsYou.length))) return null
  const layout = flightLayout(rows, needsYou.map(row => flightRow(row, now)), now, 400)
  const plotted = layout.marks.flatMap(mark => mark.members)
  const others = plotted.filter(task => !task.needsYou)
  const holding = others.filter(task => task.holding).length
  function activate(keys: string[]) {
    // A mark that needs the user names that task first. It can be absent from the list, so open it.
    const decision = needsYou.find(row => row.key === keys[0])
    const remote = keys.length === 1 && rows.find(row => row.global?.hostId && row.key === keys[0])
    if (decision) openFlight(decision, navigate)
    else if (remote) openFlight(remote, navigate)
    else if (keys.length > 1) group.show(keys)
    else selection.activate(keys)
  }
  return <aside className="flight-side" aria-label="Scope">
    <FlightScope layout={layout} hoveredKey={selection.hover} onHover={selection.setHover} onActivate={activate} />
    <FlightLegend slot="flight-legend" needsYou={plotted.length - others.length} running={others.length - holding} holding={holding} tasks={plotted} />
  </aside>
}
