import { AlertCircleIcon, ServerIcon } from 'lucide-react'
import * as React from 'react'
import { Link as RouterLink } from 'react-router'

import type { HostProjectsEntry, ProjectListEntry } from '@open-mercato/cezar-api-client'
import { HostStatePill } from '@/components/host-state-pill'
import { ProjectStateWords } from '@/components/project-state-words'
import { SignalPill, signalPillSegments } from '@/components/signal-pill'
import { StatusDot } from '@/components/status-dot'
import { getActiveHostId, hostHomeHref, hostProjectHref } from '@/lib/host-context'
import type { HostSignalsSnapshot } from '@/lib/host-signals'
import { hostStatePresentation, orderHosts } from '@/lib/host-state'
import { projectInitials, projectSignalLabel, type ProjectSignal } from '@/lib/project-signal'
import { cn } from '@/lib/utils'

/**
 * Multi-host sections for the desktop project rail and the mobile navigation drawer
 * (spec § Architecture 4, hearsay-tools/squawk#4540).
 *
 * Uses existing primitives: `HostStatePill` (`Pill` + `StatusDot`), the rail's `size-9` / `52px`
 * project marks, and the drawer's `44px+` row grammar. Links to another host are plain `<a>` tags
 * (full page load, Decision 11); links within the active host are rendered by the caller's
 * router-driven section so SPA navigation, project order, and live signals stay intact.
 */
export interface RailHostsData {
  localProjects: readonly ProjectListEntry[]
  hosts: readonly HostProjectsEntry[]
  warning?: string | undefined
  /** Per-host project signals at the root cockpit (`null` while loading, `undefined` when absent). */
  hostSignals?: HostSignalsSnapshot | null | undefined
}

const TEXT_IN = 'motion-safe:rail-text-in'
const FOCUS_RING = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring'

function resolveRemoteProjectSignal(
  hostId: string | null,
  projectId: string,
  hostSignals: HostSignalsSnapshot | null | undefined,
): { showSignal: boolean; signal: ProjectSignal | undefined; known: boolean } {
  if (hostSignals === undefined) return { showSignal: false, signal: undefined, known: false }
  if (hostId === null) {
    if (hostSignals === null) return { showSignal: true, signal: undefined, known: false }
    if (!hostSignals.local) return { showSignal: false, signal: undefined, known: false }
    const known = hostSignals.local.known
    return { showSignal: true, signal: known ? hostSignals.local.byProject.get(projectId) : undefined, known }
  }
  const known = hostSignals !== null && hostSignals.knownHosts.has(hostId)
  const signal = known ? hostSignals.byHost.get(hostId)?.get(projectId) : undefined
  return { showSignal: true, signal, known }
}

function buildRemoteProjectDisplay(
  hostId: string | null,
  hostLabel: string,
  project: ProjectListEntry,
  hostSignals?: HostSignalsSnapshot | null | undefined,
) {
  const { showSignal, signal, known } = resolveRemoteProjectSignal(hostId, project.id, hostSignals)
  const baseLabel = `${project.name} (${hostLabel})`
  return {
    showSignal,
    signal,
    known,
    label: showSignal ? projectSignalLabel(baseLabel, signal, { unknown: !known }) : baseLabel,
    href: hostProjectHref(hostId, project.id),
    initials: projectInitials(project.name),
    ...signalPillSegments(signal),
  }
}

function RemoteRailProjectItem({
  hostId,
  hostLabel,
  project,
  expanded,
  hostSignals,
}: {
  hostId: string | null
  hostLabel: string
  project: ProjectListEntry
  expanded: boolean
  hostSignals?: HostSignalsSnapshot | null | undefined
}) {
  const { showSignal, signal, known, label, href, initials, top, bottom } = buildRemoteProjectDisplay(
    hostId,
    hostLabel,
    project,
    hostSignals,
  )
  const markClass = 'flex size-9 shrink-0 items-center justify-center rounded-[9px] border border-transparent bg-muted text-[12px] leading-none font-semibold text-muted-foreground'

  return (
    <div
      data-slot="rail-project"
      data-host-id={hostId ?? 'local'}
      data-project-id={project.id}
      className={expanded ? 'relative w-full shrink-0' : 'relative flex h-[52px] w-full shrink-0 items-center justify-center'}
    >
      {expanded ? (
        <a
          href={href}
          aria-label={label}
          className={cn('group flex h-[52px] w-full items-center gap-[10px] rounded-[8px] px-[6px] hover:bg-sidebar-row-hover', FOCUS_RING)}
        >
          <span aria-hidden="true" data-slot="rail-mark" className={cn('relative', markClass)}>
            {initials}
            {showSignal ? (
              <>
                <SignalPill position="top" segments={top} className="border-background group-hover:border-sidebar-row-hover" />
                <SignalPill position="bottom" segments={bottom} className="border-background group-hover:border-sidebar-row-hover" />
              </>
            ) : null}
          </span>
          <span className={cn('flex min-w-0 flex-1 flex-col gap-px', TEXT_IN)}>
            <span data-slot="rail-project-name" className="truncate text-[13.5px] leading-[18px] font-semibold text-muted-foreground group-hover:text-foreground">
              {project.name}
            </span>
            {showSignal ? (
              <ProjectStateWords
                signal={signal}
                known={known}
                current={false}
                maxParts={2}
                slot="rail-project-state"
                className="h-4 gap-x-[4px] overflow-hidden text-xs leading-4 whitespace-nowrap"
              />
            ) : null}
          </span>
        </a>
      ) : (
        <div className="relative size-9">
          <a href={href} aria-label={label} title={label} className={cn(markClass, 'size-full hover:text-foreground', FOCUS_RING)}>
            {initials}
          </a>
          {showSignal ? (
            <>
              <SignalPill position="top" segments={top} />
              <SignalPill position="bottom" segments={bottom} />
            </>
          ) : null}
        </div>
      )}
    </div>
  )
}

function CollapsedHostHeader({
  hostId,
  label,
  active,
  host,
}: {
  hostId: string | null
  label: string
  active: boolean
  host?: HostProjectsEntry
}) {
  const presentation = host ? hostStatePresentation(host.state) : null
  const projectsFailed = host !== undefined && host.state === 'connected' && host.projects === null
  const title = host
    ? projectsFailed
      ? `${label} — Could not load projects`
      : `${label} — ${presentation!.label}`
    : label

  const inner = (
    <>
      <ServerIcon className="size-3.5 shrink-0" aria-hidden="true" />
      {presentation ? (
        <StatusDot
          tone={presentation.dotTone}
          shape={presentation.dotShape}
          pulse={presentation.dotPulse}
          className="absolute right-1 bottom-1 ring-[1.5px] ring-background"
        />
      ) : null}
      {projectsFailed ? (
        <AlertCircleIcon
          aria-hidden="true"
          data-slot="rail-host-projects-error-icon"
          className="absolute top-0.5 right-0.5 size-3 text-muted-foreground"
        />
      ) : null}
    </>
  )

  const className = cn(
    'relative flex size-9 shrink-0 items-center justify-center rounded-[8px] border text-soft-foreground hover:bg-sidebar-row-hover hover:text-foreground',
    active ? 'border-soft-foreground bg-sidebar-row-selected text-foreground' : 'border-transparent',
    FOCUS_RING,
  )

  if (active) {
    return (
      <RouterLink
        to="/"
        data-slot="rail-host-header"
        data-host-id={hostId ?? 'local'}
        data-host-state={host?.state}
        data-projects-error={projectsFailed ? 'true' : undefined}
        aria-label={title}
        title={title}
        className={className}
      >
        {inner}
      </RouterLink>
    )
  }

  return (
    <a
      href={hostHomeHref(hostId)}
      data-slot="rail-host-header"
      data-host-id={hostId ?? 'local'}
      data-host-state={host?.state}
      data-projects-error={projectsFailed ? 'true' : undefined}
      aria-label={title}
      title={title}
      className={className}
    >
      {inner}
    </a>
  )
}

function ExpandedHostHeader({
  hostId,
  label,
  active,
  host,
}: {
  hostId: string | null
  label: string
  active: boolean
  host?: HostProjectsEntry
}) {
  const inner = (
    <>
      <span className={cn('min-w-0 flex-1 truncate text-xs font-medium', active ? 'text-foreground' : 'text-soft-foreground group-hover:text-foreground')}>
        {label}
      </span>
      {host ? <HostStatePill state={host.state} className="shrink-0 px-2 py-px" /> : null}
    </>
  )
  const className = cn(
    'group flex min-h-8 w-full items-center gap-1.5 rounded-[7px] px-1.5 py-1 text-left hover:bg-sidebar-row-hover',
    FOCUS_RING,
    TEXT_IN,
  )

  if (active) {
    return (
      <RouterLink
        to="/"
        data-slot="rail-host-header"
        data-host-id={hostId ?? 'local'}
        data-host-state={host?.state}
        className={className}
      >
        {inner}
      </RouterLink>
    )
  }

  return (
    <a
      href={hostHomeHref(hostId)}
      data-slot="rail-host-header"
      data-host-id={hostId ?? 'local'}
      data-host-state={host?.state}
      className={className}
    >
      {inner}
    </a>
  )
}

function RemoteHostProjectsList({
  host,
  expanded,
  hostSignals,
}: {
  host: HostProjectsEntry
  expanded: boolean
  hostSignals?: HostSignalsSnapshot | null | undefined
}) {
  if (host.state !== 'connected') return null
  if (host.projects === null) {
    return expanded ? (
      <p data-slot="rail-host-projects-error" data-host-id={host.id} className={cn('px-1.5 py-1 text-xs text-muted-foreground', TEXT_IN)}>
        Could not load projects
      </p>
    ) : null
  }
  if (host.projects.length === 0) {
    return expanded ? (
      <p data-slot="rail-host-empty" data-host-id={host.id} className={cn('px-1.5 py-1 text-xs text-soft-foreground', TEXT_IN)}>
        No projects
      </p>
    ) : null
  }
  return (
    <>
      {host.projects.map((project) => (
        <RemoteRailProjectItem
          key={project.id}
          hostId={host.id}
          hostLabel={host.label}
          project={project}
          expanded={expanded}
          hostSignals={hostSignals}
        />
      ))}
    </>
  )
}

/** Warning indicator when `<config>/hosts.json` cannot be parsed (shown with or without hosts). */
export function RailHostsWarning({ warning, expanded }: { warning?: string | undefined; expanded: boolean }) {
  if (!warning) return null
  if (expanded) {
    return (
      <p data-slot="rail-hosts-warning" role="alert" className={cn('mt-1 px-1.5 py-1 text-xs text-muted-foreground', TEXT_IN)}>
        {warning}
      </p>
    )
  }
  return (
    <span
      data-slot="rail-hosts-warning"
      role="status"
      aria-label={warning}
      title={warning}
      className="mt-1 flex size-9 shrink-0 items-center justify-center rounded-[8px] text-muted-foreground"
    >
      <AlertCircleIcon className="size-4" aria-hidden="true" />
    </span>
  )
}

/** Warning notice for mobile drawer when `<config>/hosts.json` cannot be parsed. */
export function DrawerHostsWarning({ warning }: { warning?: string | undefined }) {
  if (!warning) return null
  return (
    <p data-slot="drawer-hosts-warning" role="alert" className="px-[10px] py-1 text-xs text-muted-foreground">
      {warning}
    </p>
  )
}

/**
 * Multi-host project list for the desktop rail when at least one remote host is saved.
 * Renders "This server" first, then each saved host in alphabetical order.
 */
export function RailHostsContent({
  hostsData,
  expanded,
  activeSection,
}: {
  hostsData: RailHostsData
  expanded: boolean
  activeSection: React.ReactNode
}) {
  const activeHostId = getActiveHostId()
  const orderedHosts = orderHosts(hostsData.hosts)
  const localActive = activeHostId === null

  return (
    <>
      <div
        data-slot="rail-host-group"
        data-host-id="local"
        className={cn('flex w-full shrink-0 flex-col gap-0.5', expanded ? 'items-stretch' : 'items-center')}
      >
        {expanded ? (
          <ExpandedHostHeader hostId={null} label="This server" active={localActive} />
        ) : (
          <CollapsedHostHeader hostId={null} label="This server" active={localActive} />
        )}
        {localActive ? (
          activeSection
        ) : hostsData.localProjects.length > 0 ? (
          hostsData.localProjects.map((project) => (
            <RemoteRailProjectItem
              key={project.id}
              hostId={null}
              hostLabel="This server"
              project={project}
              expanded={expanded}
              hostSignals={hostsData.hostSignals}
            />
          ))
        ) : expanded ? (
          <p data-slot="rail-host-empty" data-host-id="local" className={cn('px-1.5 py-1 text-xs text-soft-foreground', TEXT_IN)}>
            No projects
          </p>
        ) : null}
      </div>

      {orderedHosts.map((host) => {
        const active = activeHostId === host.id
        return (
          <div
            key={host.id}
            data-slot="rail-host-group"
            data-host-id={host.id}
            data-host-state={host.state}
            className={cn('flex w-full shrink-0 flex-col gap-0.5', expanded ? 'items-stretch' : 'items-center')}
          >
            <div aria-hidden="true" className={cn('my-1.5 h-px bg-border', expanded ? 'w-full' : 'w-6')} />
            {expanded ? (
              <ExpandedHostHeader hostId={host.id} label={host.label} active={active} host={host} />
            ) : (
              <CollapsedHostHeader hostId={host.id} label={host.label} active={active} host={host} />
            )}
            {active ? activeSection : <RemoteHostProjectsList host={host} expanded={expanded} hostSignals={hostsData.hostSignals} />}
          </div>
        )
      })}

      <RailHostsWarning warning={hostsData.warning} expanded={expanded} />
    </>
  )
}

function DrawerRemoteProjectRow({
  hostId,
  hostLabel,
  project,
  hostSignals,
}: {
  hostId: string | null
  hostLabel: string
  project: ProjectListEntry
  hostSignals?: HostSignalsSnapshot | null | undefined
}) {
  const { showSignal, signal, known, label, href, initials, top, bottom } = buildRemoteProjectDisplay(
    hostId,
    hostLabel,
    project,
    hostSignals,
  )
  return (
    <a
      href={href}
      data-slot="drawer-project"
      data-host-id={hostId ?? 'local'}
      data-project-id={project.id}
      aria-label={label}
      className={cn(
        'flex h-[64px] min-w-0 items-center gap-[12px] rounded-[10px] px-[10px] text-foreground hover:bg-sidebar-row-hover',
        FOCUS_RING,
      )}
    >
      <span
        aria-hidden="true"
        className="relative flex size-[40px] shrink-0 items-center justify-center rounded-[10px] border border-transparent bg-muted text-[13px] leading-none font-semibold text-muted-foreground"
      >
        {initials}
        {showSignal ? (
          <>
            <SignalPill position="top" segments={top} className="right-[-4px] border-sidebar" />
            <SignalPill position="bottom" segments={bottom} className="right-[-4px] border-sidebar top-[29px]" />
          </>
        ) : null}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-[2px]">
        <span className="truncate text-[14.5px] leading-tight font-semibold">{project.name}</span>
        {showSignal ? (
          <ProjectStateWords
            signal={signal}
            known={known}
            current={false}
            slot="drawer-project-state"
            className="flex-wrap gap-x-[6px] text-xs leading-tight"
          />
        ) : null}
      </span>
    </a>
  )
}

function DrawerHostHeader({
  hostId,
  label,
  active,
  host,
  onNavigate,
}: {
  hostId: string | null
  label: string
  active: boolean
  host?: HostProjectsEntry
  onNavigate: () => void
}) {
  const inner = (
    <>
      <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-soft-foreground">{label}</span>
      {host ? <HostStatePill state={host.state} className="shrink-0" /> : null}
    </>
  )
  const className = cn(
    'flex min-h-[44px] w-full items-center gap-2 rounded-[8px] px-[10px] hover:bg-sidebar-row-hover',
    FOCUS_RING,
  )
  if (active) {
    return (
      <RouterLink
        to="/"
        onClick={onNavigate}
        data-slot="drawer-host-header"
        data-host-id={hostId ?? 'local'}
        data-host-state={host?.state}
        className={className}
      >
        {inner}
      </RouterLink>
    )
  }
  return (
    <a
      href={hostHomeHref(hostId)}
      data-slot="drawer-host-header"
      data-host-id={hostId ?? 'local'}
      data-host-state={host?.state}
      className={className}
    >
      {inner}
    </a>
  )
}

/** Mobile drawer multi-host project groups (44px+ touch targets, plain `<a>` across hosts). */
export function DrawerHostsContent({
  hostsData,
  activeProjects,
  onNavigate,
}: {
  hostsData: RailHostsData
  activeProjects: React.ReactNode
  onNavigate: () => void
}) {
  const activeHostId = getActiveHostId()
  const orderedHosts = orderHosts(hostsData.hosts)
  const localActive = activeHostId === null

  return (
    <div data-slot="drawer-hosts" className="flex flex-col gap-1 px-[8px] pb-[8px]">
      <div data-slot="drawer-host-group" data-host-id="local" className="flex flex-col gap-[2px]">
        <DrawerHostHeader hostId={null} label="This server" active={localActive} onNavigate={onNavigate} />
        {localActive ? (
          activeProjects
        ) : hostsData.localProjects.length > 0 ? (
          hostsData.localProjects.map((project) => (
            <DrawerRemoteProjectRow
              key={project.id}
              hostId={null}
              hostLabel="This server"
              project={project}
              hostSignals={hostsData.hostSignals}
            />
          ))
        ) : (
          <p data-slot="drawer-host-empty" data-host-id="local" className="px-[10px] py-1 text-xs text-soft-foreground">
            No projects
          </p>
        )}
      </div>

      {orderedHosts.map((host) => {
        const active = activeHostId === host.id
        return (
          <div
            key={host.id}
            data-slot="drawer-host-group"
            data-host-id={host.id}
            data-host-state={host.state}
            className="flex flex-col gap-[2px] border-t border-border pt-1"
          >
            <DrawerHostHeader hostId={host.id} label={host.label} active={active} host={host} onNavigate={onNavigate} />
            {active ? (
              activeProjects
            ) : host.state !== 'connected' ? null : host.projects === null ? (
              <p data-slot="drawer-host-projects-error" data-host-id={host.id} className="px-[10px] py-1 text-xs text-muted-foreground">
                Could not load projects
              </p>
            ) : host.projects.length === 0 ? (
              <p data-slot="drawer-host-empty" data-host-id={host.id} className="px-[10px] py-1 text-xs text-soft-foreground">
                No projects
              </p>
            ) : (
              host.projects.map((project) => (
                <DrawerRemoteProjectRow
                  key={project.id}
                  hostId={host.id}
                  hostLabel={host.label}
                  project={project}
                  hostSignals={hostsData.hostSignals}
                />
              ))
            )}
          </div>
        )
      })}
      <DrawerHostsWarning warning={hostsData.warning} />
    </div>
  )
}
