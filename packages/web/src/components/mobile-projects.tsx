import { Link as RouterLink } from 'react-router'

import type { ProjectListEntry } from '@open-mercato/cezar-api-client'
import { AddProjectMenu } from '@/components/add-project-menu'
import { CheckIcon, FolderPlusIcon, LayersIcon, Settings2Icon, SunMoonIcon, WrenchIcon, XIcon } from '@/components/design-icons'
import { ProjectMenu } from '@/components/sidebar-project-header'
import { ProjectStateWords } from '@/components/project-state-words'
import { DrawerHostsContent, DrawerHostsWarning, type RailHostsData } from '@/components/rail-hosts'
import { StatusDot } from '@/components/status-dot'
import { isNewerVersion } from '@open-mercato/cezar-api-client/contract/version'
import { AttentionBadge } from '@/components/signal-pill'
import { useTheme } from '@/components/theme-provider'
import { NEXT_THEME } from '@/components/theme-toggle'
import { Button } from '@/components/ui/button'
import { SheetClose } from '@/components/ui/sheet'
import { getActiveHostId } from '@/lib/host-context'
import { scopeTo } from '@/lib/project-router'
import { projectInitials, projectSignalParts, sumSignals, type ProjectSignal } from '@/lib/project-signal'
import { cn } from '@/lib/utils'

/**
 * The phone's answer to "which project needs me" (#620): the same `projectSignal` the desktop rail
 * paints, at the two places a phone has room for it. The menu button carries the OTHER projects'
 * total, and the drawer's Projects section carries one row per project. Presentational, like the
 * rail: the shell container reads the registry and the runs index once and passes the result down.
 */

export type MobileProjectNav = {
  projects: readonly ProjectListEntry[]
  /** Null while the runs index has not loaded: activity is then unknown, not idle. */
  signals: ReadonlyMap<string, ProjectSignal> | null
  /** Saved remote hosts from the main server, when any exist. */
  hostsData?: RailHostsData | undefined
}

/** Every project (local and connected non-stale remote hosts) except the current one, summed. Null while activity is unknown. */
export function elsewhereSignal(nav: MobileProjectNav | null | undefined, currentProjectId: string | null): ProjectSignal | null {
  if (!nav?.signals) return null
  const signals = nav.signals
  const parts: (ProjectSignal | undefined)[] = nav.projects
    .filter((project) => project.id !== currentProjectId)
    .map((project) => signals.get(project.id))
  const activeHostId = getActiveHostId()
  const hostSignals = nav.hostsData?.hostSignals
  if (hostSignals) {
    if (activeHostId !== null && hostSignals.local?.known) {
      for (const projectSignal of hostSignals.local.byProject.values()) parts.push(projectSignal)
    }
    for (const host of nav.hostsData?.hosts ?? []) {
      if (host.id === activeHostId) continue
      if (host.state !== 'connected' || !hostSignals.knownHosts.has(host.id)) continue
      const byProject = hostSignals.byHost.get(host.id)
      if (!byProject) continue
      for (const projectSignal of byProject.values()) parts.push(projectSignal)
    }
  }
  return sumSignals(parts)
}

/**
 * The phone's Tasks badge on a global route: the tasks All tasks lists, so a tap shows every task
 * it counts. At the root cockpit `/tasks` merges every local project and every connected host, the
 * same sum as the menu button with no current project. Under `/h/<hostId>/` it lists that host's
 * own projects only, so only they count. Null while activity is unknown.
 */
export function workspaceTasksSignal(nav: MobileProjectNav | null | undefined): ProjectSignal | null {
  if (getActiveHostId() === null) return elsewhereSignal(nav, null)
  if (!nav?.signals) return null
  const signals = nav.signals
  return sumSignals(nav.projects.map((project) => signals.get(project.id)))
}

/** `Open projects. Elsewhere: 1 needs you, 1 failed, 2 working, 1 finished`, or plain `Open projects`. */
export function menuButtonLabel(elsewhere: ProjectSignal | null): string {
  const parts = projectSignalParts(elsewhere ?? undefined).map((part) => part.text)
  return parts.length > 0 ? `Open projects. Elsewhere: ${parts.join(', ')}` : 'Open projects'
}

/** The menu button's badge: the other projects' most urgent count at the button's top-right and the
 *  next state's dot below it, both clear of the 20px menu icon at the left (hearsay-tools/squawk#4882). */
export function MenuButtonBadge({ elsewhere }: { elsewhere: ProjectSignal | null }) {
  return <AttentionBadge signal={elsewhere} ring="border-card" countClassName="top-[3px] right-[4px]" dotClassName="right-[8px] bottom-[6px]" />
}

/** Brand row: app mark, name, version and the close button. The brand lives here and on the rail. */
export function DrawerIdentity({ version, latestVersion = null }: { version: string | null; latestVersion?: string | null }) {
  const { resolvedTheme } = useTheme()
  const updateAvailable = Boolean(version && latestVersion && isNewerVersion(latestVersion, version))
  return (
    <div data-slot="drawer-identity" className="flex shrink-0 items-center gap-[12px] border-b border-border pt-[env(safe-area-inset-top)] pr-[14px] pb-[14px] pl-[18px]">
      <img src={`/cezarion-mark-${resolvedTheme}.svg`} alt="" aria-hidden="true" className="mt-[14px] size-[32px] rounded-lg" />
      <span data-slot="drawer-wordmark" className="mt-[14px] text-[18px] leading-none font-bold tracking-[-0.02em] text-foreground">Squawk</span>
      {/* A nightly or preview build's version is long: it truncates (full text on hover) instead of
          pushing the Close button out of the row. */}
      {version ? <span data-slot="drawer-version" data-update-available={updateAvailable ? 'true' : undefined}
        title={updateAvailable ? `v${version} — update available: v${latestVersion}` : `v${version}`}
        className="mt-[14px] min-w-0 truncate text-xs leading-none text-soft-foreground">
        {updateAvailable ? <StatusDot tone="pending" className="mr-1 inline-block size-[5px] align-middle" /> : null}
        v{version}
      </span> : null}
      <SheetClose asChild>
        {/* 44px, not the mock's 40: the spec's mobile touch-target floor wins. */}
        <Button variant="ghost" size="icon" aria-label="Close menu" className="mt-[14px] ml-auto text-foreground">
          <XIcon className="size-[19px]" aria-hidden="true" />
        </Button>
      </SheetClose>
    </div>
  )
}

function DrawerProjectRow({ project, signal, known, current, onNavigate }: {
  project: ProjectListEntry
  signal: ProjectSignal | undefined
  known: boolean
  current: boolean
  onNavigate: () => void
}) {
  // The badge's ring is the surface it sits on, so it still reads as a cut-out on the current row.
  const ring = current ? 'border-sidebar-row-selected' : 'border-sidebar'
  const link = (
    <RouterLink
      to={scopeTo(project.id, '/')}
      onClick={onNavigate}
      data-slot="drawer-project"
      data-project-id={project.id}
      aria-current={current ? 'page' : undefined}
      className={cn(
        'flex h-[64px] min-w-0 items-center gap-[12px] rounded-[10px] px-[10px] text-foreground hover:bg-sidebar-row-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
        // With the menu button beside it the row's fill moves to the wrapper, so it runs under both.
        // `flex-1` only there: in the plain rows' column it would shrink the 64px height to content.
        current && 'flex-1 hover:bg-sidebar-row-selected',
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          'relative flex size-[40px] shrink-0 items-center justify-center rounded-[10px] border text-[13px] leading-none font-semibold',
          current ? 'border-soft-foreground bg-sidebar text-foreground' : 'border-transparent bg-muted text-muted-foreground',
        )}
      >
        {projectInitials(project.name)}
        <AttentionBadge signal={signal} ring={ring} />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-[2px]">
        <span className="truncate text-[14.5px] leading-tight font-semibold">{project.name}</span>
        <ProjectStateWords signal={signal} known={known} current={current} slot="drawer-project-state" className="flex-wrap gap-x-[6px] text-xs leading-tight" />
      </span>
      {current ? <CheckIcon aria-hidden="true" className="size-[16px] shrink-0 text-foreground" /> : null}
    </RouterLink>
  )
  if (!current) return link
  // The `…` is a sibling of the link, never nested in the <a>: a button inside an anchor is
  // invalid and would make one tap do both. 44px, and the same menu the desktop header opens.
  return (
    <div data-slot="drawer-project-current" className="flex items-center rounded-[10px] bg-sidebar-row-selected pr-[4px]">
      {link}
      <ProjectMenu projectId={project.id} onNavigate={onNavigate} triggerClassName="size-[44px]" align="end" />
    </div>
  )
}

/** What the drawer's Tools row needs from health: whether something blocks starting a task (the
 *  amber dot) and the forge note, both derived by the container from `toolsBlocker`/`forgeNote`. */
export type DrawerTools = { blocked: boolean; note: string | null }

const ROW_CLASS = 'flex h-[48px] w-full items-center gap-[12px] rounded-[10px] px-[10px] text-[14.5px] font-normal text-foreground hover:bg-sidebar-row-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&_svg]:size-[18px] [&_svg]:shrink-0 [&_svg]:text-soft-foreground'

/** The Projects section and, below a divider, the workspace links. Scrolls with the drawer. */
export function DrawerProjects({ nav, currentProjectId, onNavigate }: {
  nav: MobileProjectNav
  currentProjectId: string | null
  onNavigate: () => void
}) {
  const activeRows = nav.projects.map((project) => (
    <DrawerProjectRow
      key={project.id}
      project={project}
      signal={nav.signals?.get(project.id)}
      known={nav.signals !== null}
      current={project.id === currentProjectId}
      onNavigate={onNavigate}
    />
  ))
  const hasRemoteHosts = nav.hostsData !== undefined && nav.hostsData.hosts.length > 0

  return (
    <div data-slot="drawer-projects" className="shrink-0">
      <div className="px-[18px] pt-[14px] pb-[6px] text-[12px] font-medium text-soft-foreground" id="drawer-projects-label">Projects</div>
      {/* A group, not a `nav`: the drawer has no navigation landmark of its own. */}
      {hasRemoteHosts ? (
        <div role="group" data-slot="drawer-projects-group" aria-labelledby="drawer-projects-label">
          <DrawerHostsContent hostsData={nav.hostsData!} activeProjects={activeRows} onNavigate={onNavigate} />
        </div>
      ) : (
        <div role="group" data-slot="drawer-projects-group" aria-labelledby="drawer-projects-label" className="flex flex-col gap-[2px] px-[8px] pb-[8px]">
          {activeRows}
          <DrawerHostsWarning warning={nav.hostsData?.warning} />
        </div>
      )}
      <div data-slot="drawer-workspace" className="flex flex-col gap-[2px] border-t border-border px-[8px] py-[8px]">
        <RouterLink to="/tasks" onClick={onNavigate} data-slot="drawer-all-projects" className={ROW_CLASS}>
          <LayersIcon aria-hidden="true" />
          All projects · task overview
        </RouterLink>
        <AddProjectMenu
          origin="mobile"
          icon={FolderPlusIcon}
          iconClassName="size-[18px]"
          label="Add project"
          triggerClassName={cn(ROW_CLASS, 'h-[48px] justify-start p-0 px-[10px] text-foreground')}
        />
      </div>
    </div>
  )
}

/** The bottom rows: Tools, Global settings and the theme cycle. Pinned below the scroll; the home
 *  indicator's inset is theirs, since the drawer runs under it. */
export function DrawerGlobal({ onNavigate, tools }: { onNavigate: () => void; tools?: DrawerTools | null | undefined }) {
  const { theme, setTheme } = useTheme()
  const next = NEXT_THEME[theme]
  const label = theme.charAt(0).toUpperCase() + theme.slice(1)
  return (
    <div data-slot="drawer-global" className="flex shrink-0 flex-col gap-[2px] border-t border-border px-[8px] pt-[8px] pb-[max(8px,env(safe-area-inset-bottom))]">
      {tools ? (
        // The desktop footer's Tools dropdown, as a plain row to the page that lists the same
        // probes. /tools does not itself explain a hidden GitHub tab, so the note rides here.
        <RouterLink to="/tools" onClick={onNavigate} data-slot="drawer-tools" aria-label={tools.blocked ? 'Tools, needs setup' : undefined} aria-describedby={tools.blocked && tools.note ? 'drawer-tools-note' : undefined} className={cn(ROW_CLASS, tools.note && 'h-auto min-h-[48px] py-[6px]')}>
          <span className="relative flex shrink-0">
            <WrenchIcon aria-hidden="true" />
            {tools.blocked ? <StatusDot tone="pending" data-slot="drawer-tools-dot" className="absolute -top-[2px] -right-[3px] ring-[1.5px] ring-sidebar" /> : null}
          </span>
          <span className="flex min-w-0 flex-col">
            <span>Tools</span>
            {tools.note ? <span id="drawer-tools-note" data-slot="drawer-tools-note" className="text-xs leading-tight text-soft-foreground">{tools.note}</span> : null}
          </span>
        </RouterLink>
      ) : null}
      <RouterLink to="/settings/global/appearance" onClick={onNavigate} data-slot="drawer-global-settings" className={ROW_CLASS}>
        <Settings2Icon aria-hidden="true" />
        Global settings
      </RouterLink>
      <button
        type="button"
        data-slot="theme-toggle"
        data-theme-pref={theme}
        aria-label={`Theme: ${theme.toLowerCase()}. Switch to ${next}.`}
        onClick={() => setTheme(next)}
        className={ROW_CLASS}
      >
        <SunMoonIcon aria-hidden="true" />
        Theme · {label}
      </button>
    </div>
  )
}
