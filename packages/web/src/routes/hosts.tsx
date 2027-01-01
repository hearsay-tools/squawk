import { useEffect, useState, type ReactNode } from 'react'
import { useLocation } from 'react-router'
import { PlusIcon } from '@/components/design-icons'
import type { HostSummary, ProjectListEntry, WorkspaceCapacity } from '@open-mercato/cezar-api-client'
import { useHostManagement } from '@/api/hosts'
import { HostStatePill } from '@/components/host-state-pill'
import { TablePage, pageShellDensity, PageShellActionButton } from '@/components/page-shell'
import { Button } from '@/components/ui/button'
import { isHostPrefixed } from '@/lib/host-context'
import { cn } from '@/lib/utils'
import { ConnectionButtons, ConnectionDialog, useConnectionActions } from './host-connection'
import { HostPlugins, packageName } from './host-plugins'
import { useCapacity } from './host-capacity'

const GUIDE = 'https://github.com/hearsay-tools/squawk/blob/main/docs/remote-access.md#remote-execution-hosts-hsq-host'
const GRID = 'grid grid-cols-2 items-center gap-x-3 gap-y-3 px-4 @5xl:grid-cols-[1.4fr_1.2fr_1fr_0.7fr_1fr_1fr_1.6fr_14rem]'
const LOCAL: HostSummary = { id: 'local', state: 'connected', label: 'This server' }
type Directory = ReturnType<typeof useHostManagement>
type Actions = ReturnType<typeof useConnectionActions>

export function HostsRoute() {
  const remote = isHostPrefixed()
  const { hash } = useLocation()
  useEffect(() => {
    if (remote) window.location.replace(`/hosts${hash}`)
  }, [remote, hash])
  return remote ? null : <MainHosts />
}

function MainHosts() {
  const data = useHostManagement()
  return <HostList key={String(data.denied)} data={data} />
}

function usePluginPanel(hosts: readonly HostSummary[], admin: boolean) {
  const [panel, setPanel] = useState<HostSummary | null>(null)
  const live = panel === LOCAL ? LOCAL : hosts.find(host => host.id === panel?.id)
  const changed = panel && (!admin || live?.state !== 'connected' || live.revision !== panel.revision || live.connectionId !== panel.connectionId)
  const [lost, setLost] = useState('')
  if (changed) {
    setLost(packageName(panel))
    setPanel(null)
  }
  const toggle = (host: HostSummary) => {
    setLost('')
    setPanel(panel?.id === host.id ? null : host)
  }
  return { expandedId: panel?.id, lost: admin ? lost : '', toggle }
}

function useSelectedRow(hosts: readonly HostSummary[]) {
  const { hash, key } = useLocation()
  const selected = hosts.find(host => hash === `#host-${host.id}`)?.id
  useEffect(() => {
    if (selected) document.getElementById(`host-${selected}`)?.scrollIntoView({ block: 'center' })
  }, [selected, key])
  return selected
}

// Discard private drafts on grant loss, but keep them through a failed refresh.
function HostList({ data }: { data: Directory }) {
  const { admin, directory } = data
  const hosts = directory.data?.hosts ?? []
  const failed = directory.isError || !!directory.data?.warning
  const online = 1 + hosts.filter(h => h.state === 'connected').length
  const actions = useConnectionActions()
  const { expandedId, lost, toggle } = usePluginPanel(hosts, admin)
  const selected = useSelectedRow(hosts)
  return (
    <TablePage route="hosts" density={pageShellDensity(hosts.length + 1)} bodyClassName="@container grid gap-4" header={{
      title: 'Hosts',
      scope: !failed && directory.data ? <span>{online} of {hosts.length + 1} online</span> : null,
      subtitle: admin ? 'CPU and memory show the capacity in use on each server. Readings refresh every three seconds.' : null,
      secondaryActions: <PageShellActionButton asChild><a href={GUIDE} target="_blank" rel="noreferrer">Host guide</a></PageShellActionButton>,
      primaryAction: admin && <PageShellActionButton variant="primary" disabled={actions.pending} onClick={() => actions.open({ kind: 'add' })}><PlusIcon />Add a host</PageShellActionButton>,
    }}>
      {directory.isPending && <p role="status">Loading hosts…</p>}
      {failed && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm">
          {directory.data?.warning ?? 'Cannot read saved hosts. Check that the hosts feature is available on this server.'}
          <Button variant="outline" onClick={() => void directory.refetch()}>Reload hosts</Button>
        </div>
      )}
      {admin && <ConnectionDialog actions={actions} hosts={hosts} suggestions={directory.data?.sshSuggestions ?? []} />}
      {lost && <p role="alert">Connection to {lost} changed. Confirmations expired. An accepted change may still finish. Reopen Plugins to check.</p>}
      {!failed && directory.data && (
        <div className="divide-y divide-border rounded-lg border border-border text-[13px] tabular-nums [overflow-wrap:anywhere]">
          {admin && <div aria-hidden="true" className={cn(GRID, 'hidden rounded-t-lg bg-muted/50 py-2 text-xs text-muted-foreground @5xl:grid')}>
            {['Host', 'State', 'Version', 'In flight', 'CPU', 'Memory', 'Projects'].map(title => <span key={title}>{title}</span>)}
          </div>}
          {[LOCAL, ...hosts].map(host => (
            <HostRow key={host.id} host={host} data={data} actions={actions} selected={selected === host.id} expanded={expandedId === host.id} toggle={toggle} />
          ))}
        </div>
      )}
    </TablePage>
  )
}

function HostRow({ host, data, actions, selected, expanded, toggle }: { expanded: boolean; toggle: (host: HostSummary) => void; host: HostSummary; data: Directory; actions: Actions; selected: boolean }) {
  const local = host === LOCAL
  return (
    <section id={`host-${host.id}`} data-slot="host-row" aria-label={host.label}
      className={cn('py-4', data.admin ? GRID : 'flex items-center justify-between gap-3 px-4', selected && 'bg-muted/60 ring-2 ring-inset ring-ring')}>
      <div>
        <h2 className="font-semibold">{host.label}</h2>
        {data.admin && <p className="text-xs text-muted-foreground">{local ? 'Serves this cockpit' : `ssh ${host.sshAlias ?? '—'}`}</p>}
      </div>
      <div><HostStatePill state={host.state} className="max-w-full whitespace-normal" /></div>
      {data.admin && <HostDetails host={host} data={data} />}
      {data.admin && <div className="col-span-full flex flex-wrap gap-1 @5xl:col-span-1 @5xl:justify-end">
        <Button data-action="host-plugins" size="sm" variant="outline" aria-label={`Plugins on ${packageName(host)}`} aria-expanded={expanded}
          disabled={!local && (host.state !== 'connected' || !host.connectionId || !host.revision)} onClick={() => toggle(host)}>Plugins</Button>
        {!local && <ConnectionButtons host={host} actions={actions} />}
      </div>}
      {data.admin && expanded && <HostPlugins host={host} version={local ? data.version : host.remoteVersion} />}
      {data.admin && host.reason && <p className="col-span-full text-xs text-danger">{host.reason}</p>}
    </section>
  )
}

function Cell({ label, children }: { label: string; children: ReactNode }) {
  return <div><span className="block text-xs text-muted-foreground @5xl:sr-only">{label}</span>{children}</div>
}

function HostDetails({ host, data }: { host: HostSummary; data: Directory }) {
  const local = host === LOCAL
  const connected = host.state === 'connected'
  const signals = local ? data.signals?.local : data.signals?.hosts.find(h => h.id === host.id)
  const remote = data.projects?.hosts.find(h => h.id === host.id)
  const projects = local ? data.projects?.local.projects : remote?.projects
  const saved = !connected || remote?.projectsSaved || (!local && remote?.state !== 'connected')
  return (
    <>
      <Cell label="Version">{(local ? data.version : host.remoteVersion) ?? 'Unknown'}</Cell>
      <Cell label="In flight">{connected && signals?.known ? signals.inFlight ?? 'Unknown' : 'Unknown'}</Cell>
      {connected ? <Capacity host={host} /> : <><Cell label="CPU">—</Cell><Cell label="Memory">—</Cell></>}
      <div className="col-span-full @5xl:col-span-1"><Cell label="Projects">{projectNames(projects, saved)}</Cell></div>
    </>
  )
}

function projectNames(projects: ProjectListEntry[] | null | undefined, saved: boolean) {
  if (!projects?.length) return saved || !projects ? 'Unknown' : 'None'
  return `${projects.map(p => p.name).join(', ')}${saved ? ' (last known)' : ''}`
}

function Capacity({ host }: { host: HostSummary }) {
  const { cpu, memory } = useCapacity(host === LOCAL ? undefined : host.id, `${host.revision}:${host.connectedAt}`)
  return <><Cell label="CPU"><Metric value={cpu} /></Cell><Cell label="Memory"><Metric value={memory} /></Cell></>
}

function Metric({ value }: { value: WorkspaceCapacity['cpu'] }) {
  if (typeof value === 'string') return <span className="text-xs text-muted-foreground">{{ measuring: 'Measuring', unavailable: 'Unavailable', stale: 'Stale' }[value]}</span>
  return (
    <div className="flex flex-col gap-1">
      <span>{value.percent}%</span>
      <span aria-hidden="true" className="h-1 w-full max-w-16 overflow-clip rounded-full bg-border">
        <span className="block h-full rounded-full bg-accent-strong" style={{ inlineSize: `${value.percent}%` }} />
      </span>
      {value.scope === 'cgroup-v2' && <span className="text-xs text-muted-foreground">Container</span>}
    </div>
  )
}
