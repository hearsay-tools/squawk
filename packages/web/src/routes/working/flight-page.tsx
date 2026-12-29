import { useServerOffline } from '@/api/server-connection'
import { useContext, useLayoutEffect, type ReactNode } from 'react'
import { Link, useNavigate } from 'react-router'
import { useActivityLive } from '@/api/activity-live'
import { useProjects } from '@/api/queries'
import { PlusIcon } from '@/components/design-icons'
import { OptionSelect } from '@/components/option-select'
import { BoardPage, PageShellActionButton, PageShellEmptyState, pageShellDensity, useStationPageHeading } from '@/components/page-shell'
import { WorkspaceFlightCountContext } from '@/components/shell-contexts'
import { Button } from '@/components/ui/button'
import { useActivityAvailability } from '@/lib/capabilities'
import { scopeTo } from '@/lib/project-router'
import { WorkspaceUnreadNotice } from '@/routes/global-tasks-states'
import { FlightList } from './flight-list'
import type { Flight } from './flight-model'
import '@/routes/task-lists.css'

const ALL_PROJECTS = ''

/** The scope Select: All projects, then every registered project, on the project view and the
 *  global one alike, so the control keeps its place and its list when the scope changes
 *  (hearsay-tools/squawk#4585). Before the registry loads, it lists the current project. The
 *  global view is outside every project, so it navigates with the plain router. */
function ScopeSwitch({ projectId, projectName }: { projectId: string | null; projectName?: string | undefined }) {
  const navigate = useNavigate()
  const registry = useProjects().data?.projects ?? []
  const current = projectId !== null && !registry.some((project) => project.id === projectId) ? [{ id: projectId, name: projectName ?? projectId }] : []
  const options = [{ value: ALL_PROJECTS, label: 'All projects' }, ...[...current, ...registry].map((project) => ({ value: project.id, label: project.name }))]
  return (
    <OptionSelect
      data-slot="flight-scope"
      aria-label="In flight scope"
      size="sm"
      value={projectId ?? ALL_PROJECTS}
      options={options}
      onValueChange={(next) => {
        if (next === ALL_PROJECTS) void navigate('/working')
        else void navigate(`/p/${encodeURIComponent(next)}/working`)
      }}
      className="min-w-0 max-w-full rounded-lg bg-card text-[12px] font-medium text-foreground data-[size=sm]:h-9 max-md:flex-1 max-md:data-[size=sm]:h-tap md:w-56 pointer-coarse:data-[size=sm]:h-tap"
      contentClassName="max-h-[min(24rem,var(--radix-select-content-available-height))]"
    />
  )
}

export function useFlightData(scope: Parameters<typeof useActivityLive>[0]) {
  const availability = useActivityAvailability()
  const enabled = availability === 'available'
  const activity = useActivityLive(scope, enabled)
  const offline = useServerOffline()
  // The workspace index omits workers. Keep cached membership, not live details, during loss.
  const snapshot = enabled && (offline || !activity.isError) ? activity.data : undefined
  return { availability, activity, snapshot, offline, loading: enabled && activity.isPending }
}

interface FlightPageProps {
  projectId: string | null
  name: string
  newTaskProject: string | null | undefined
  data: ReturnType<typeof useFlightData>
  all: readonly Flight[]
  visible: readonly Flight[]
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

function useWorkspaceCount(count: number | undefined) {
  const publish = useContext(WorkspaceFlightCountContext)
  useLayoutEffect(() => {
    if (count === undefined || !publish) return
    publish(count)
    return () => publish(undefined)
  }, [count, publish])
}

function Empty({ filtered, clear, projectId }: FlightPageProps) {
  if (filtered) return <PageShellEmptyState slot="working-filtered-empty" title="No matching tasks" description="No tasks in flight match these filters."
    actions={<Button variant="outline" data-action="clear-task-filters" onClick={clear}>Clear filters</Button>} />
  return <PageShellEmptyState slot="flight-empty" title="No tasks running or holding" description="Tasks appear here when they start or join the queue."
    actions={<Button variant="outline" size="sm" asChild><Link to={scopeTo(projectId, '/finished')}>View finished</Link></Button>} />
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

function incompleteRead({ pending, failed, unread, data }: FlightPageProps) {
  return data.offline || pending || failed || unread.length > 0 || data.loading || (data.availability === 'available' && data.activity.isError)
}

export function FlightPage(props: FlightPageProps) {
  const { projectId, name, newTaskProject, data, all, visible, unread } = props
  const { activity, snapshot } = data
  const flights = data.offline ? visible.map(row => ({ ...row, live: undefined })) : visible
  const local = all.filter(row => !row.global?.hostId)
  const incomplete = incompleteRead(props)
  // The two streams can arrive in either order. A single unmatched summary is not a read failure.
  const notice = flightNotice(data, unread.length > 0)
  // An unread project does not remove known workers from the other projects.
  useWorkspaceCount(projectId === null && snapshot && !props.pending && !props.failed ? local.length : undefined)
  const header = useStationPageHeading({
    station: 'working', scope: name, loadFailed: incomplete,
    secondaryActions: <ScopeSwitch projectId={projectId} projectName={name} />,
    primaryAction: newTaskProject !== null && (
      <PageShellActionButton asChild variant="primary" data-slot="new-task-inline">
        <Link to={scopeTo(newTaskProject ?? 'default', '/new')}><PlusIcon aria-hidden="true" />New task</Link>
      </PageShellActionButton>
    ),
    fullWidthActionsOnMobile: true,
  })
  return (
    <BoardPage route={projectId === null ? 'global-working' : 'working'} header={header} headerSpacing="compact"
      density={pageShellDensity(visible.length)} bodyClassName="gap-2 md:gap-3.5" rootProps={{ 'data-filter-details': props.details }}>
      {props.children}
      {data.offline
        ? <p data-slot="last-known" className="text-sm font-medium text-muted-foreground">Last known tasks in flight</p>
        : <Notices props={props} notice={notice} />}
      {visible.length > 0 && <FlightList flights={flights} total={all.length} generatedAt={snapshot?.generatedAt} receivedAt={activity.dataUpdatedAt} />}
      {!visible.length && !props.otherResults && (!incomplete || (props.filtered && all.length > 0)) && <Empty {...props} />}
      {props.extra}
    </BoardPage>
  )
}
