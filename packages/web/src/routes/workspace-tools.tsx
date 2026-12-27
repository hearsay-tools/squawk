import { ChevronRight, ExternalLink } from 'lucide-react'
import { useState, type ReactNode } from 'react'
import { useHealth, useProjects, useWorkspaceConfig } from '@/api/queries'
import { runnerEntry, useRunners } from '@/api/runners'
import type { FailedPluginHealthEntry } from '@open-mercato/cezar-api-client/contract/health'
import type { RunnersResponse } from '@open-mercato/cezar-api-client/contract/runners'
import { AddProjectDialog } from '@/components/add-project-dialog'
import { CloneProjectDialog } from '@/components/clone-project-dialog'
import { CreateProjectDialog } from '@/components/create-project-dialog'
import { Path } from '@/components/data-primitives'
import { FormPage, pageShellDensity } from '@/components/page-shell'
import { renderPluginError, skippedPluginKey } from '@/components/skipped-plugins-banner'
import { StatusDot, type StatusDotShape, type StatusDotTone } from '@/components/status-dot'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { toast } from '@/components/ui/toaster'
import { Link as RouterLink } from 'react-router'
import { forgeNote, probedToolNames, TOOL_SETTINGS_PATH, toolHint, toolRecovery, type ToolRecovery } from '@/lib/tool-status'
import { toolAvailabilityPresentation } from '@/lib/status-semantics'
import { PLUGINS_MARKETPLACE_PATH } from '@/routes/settings/plugins/plugins-tab'

type HealthQuery = ReturnType<typeof useHealth>
type ProjectAction = 'new' | 'local' | 'clone'

/** Render diagnostic hints with proper sentence capitalization for "Install" and inline `<code>`
 *  chips for backticked CLI commands (e.g. `gh auth login`) instead of literal backticks. */
function renderToolHint(raw: string): ReactNode {
  const normalized = raw.replace(/\binstall\b/g, (match, offset: number) => (offset === 0 ? 'Install' : match))
  return renderPluginError(normalized.includes('`') ? normalized : normalized.replace(/\bgh auth login\b/g, '`gh auth login`'))
}

/** Display label for a tool check: registered coding-agent runners show their canonical display
 *  name from `GET /api/v1/runners`; non-agent CLI tools stay raw monospace. */
function toolDisplayName(name: string, runners: RunnersResponse | undefined): { label: string; isAgent: boolean } {
  const entry = runnerEntry(runners, name)
  return entry ? { label: entry.displayName, isAgent: true } : { label: name, isAgent: false }
}

const TOOL_ROWS_CLASS = 'divide-y divide-border border-y border-border text-[13px] leading-[1.5] text-muted-foreground'
const TOOL_ROW_CLASS = 'grid grid-cols-1 gap-x-4 gap-y-1 py-3 sm:grid-cols-[160px_minmax(0,1fr)] sm:items-center'

function ToolName({ name, runners, tone, shape }: { name: string; runners: RunnersResponse | undefined; tone: StatusDotTone; shape: StatusDotShape }) {
  const tool = toolDisplayName(name, runners)
  return (
    <dt className="flex items-center gap-2.5">
      <StatusDot tone={tone} shape={shape} />
      {/* 14px semibold, as on the Settings agent cards: at 13px medium, Poppins merges the
          dot of "i" into its stem and "Pi" reads as "PI". */}
      <span className={tool.isAgent ? 'text-[14px] font-semibold text-foreground' : 'font-mono text-[13px] font-semibold text-foreground'}>{tool.label}</span>
    </dt>
  )
}

/** The rows before the probes answer: the same tools at the height of an installed row, so only
 *  the hint of a missing tool still moves the sections below. */
function PendingToolRows({ runners, checking }: { runners: RunnersResponse | undefined; checking: boolean }) {
  return (
    <dl aria-hidden="true" className={TOOL_ROWS_CLASS}>
      {probedToolNames(runners).map((name) => (
        <div key={name} data-slot="tool-row-pending" data-tool={name} className={TOOL_ROW_CLASS}>
          <ToolName name={name} runners={runners} tone="neutral" shape="ring" />
          <dd className="flex h-lh items-center"><Skeleton className={checking ? 'h-3 w-24' : 'h-3 w-24 animate-none'} /></dd>
        </div>
      ))}
    </dl>
  )
}

function ToolVersion({ mode, version, rawVersion }: { mode: { label: string } | undefined; version: string | undefined; rawVersion: string | undefined }) {
  if (mode) {
    return (
      <span data-slot="tool-dry-run" title={rawVersion} className="shrink-0 rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground">
        {mode.label}
      </span>
    )
  }
  if (!version) return null
  return <span className="min-w-0 break-words">· {version}</span>
}

/** The compact outline button the page's links wear, so they read as the controls they are. */
const TOOL_ACTION_CLASS = 'text-xs font-medium'

/** Compact project onboarding below the diagnostics: the three ways to add a project, and the
 *  folder new clones go to. The page is about the workspace, so no single project's paths lead it. */
function ProjectsSection({ projectsDir, pending, home, onAction }: {
  projectsDir: string | undefined
  pending: boolean
  home: string | null
  onAction: (action: ProjectAction) => void
}) {
  return (
    <section className="space-y-3 rounded-xl border border-card-edge bg-card px-6 py-4 shadow-card max-md:px-4" aria-labelledby="projects-heading">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
        <div className="min-w-0">
          <h2 id="projects-heading" className="text-sm font-semibold text-foreground">Projects</h2>
          <p className="mt-0.5 text-[13px] leading-[1.5] text-muted-foreground">Start a repository, open a local folder, or clone from GitHub.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" size="sm" className={TOOL_ACTION_CLASS} data-action="new-project" onClick={() => onAction('new')}>New project</Button>
          <Button variant="outline" size="sm" className={TOOL_ACTION_CLASS} onClick={() => onAction('local')}>Open local folder</Button>
          <Button variant="outline" size="sm" className={TOOL_ACTION_CLASS} onClick={() => onAction('clone')}>Clone from GitHub</Button>
        </div>
      </div>
      {projectsDir ? (
        <p data-slot="projects-checkout" className="flex min-w-0 items-baseline gap-1.5 text-xs text-muted-foreground">
          <span className="shrink-0">New clones go to</span>
          <Path value={projectsDir} bases={{ home, root: null }} className="text-foreground" />
        </p>
      ) : pending ? <div aria-hidden="true" className="flex h-lh items-center text-xs"><Skeleton className="h-3 w-48" /></div> : null}
    </section>
  )
}

/** The way to the plugin page of this host. */
function PluginsSection() {
  return (
    <section className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-xl border border-card-edge bg-card px-6 py-4 shadow-card max-md:px-4" aria-labelledby="plugins-heading">
      <div className="min-w-0">
        <h2 id="plugins-heading" className="text-sm font-semibold text-foreground">Plugins</h2>
        <p className="mt-0.5 text-[13px] leading-[1.5] text-muted-foreground">Find plugins for Squawk on npm and GitHub.</p>
      </div>
      <Button asChild variant="outline" size="sm" className={TOOL_ACTION_CLASS}>
        <RouterLink to={PLUGINS_MARKETPLACE_PATH} data-slot="tools-plugins">Browse plugins<ChevronRight className="size-3.5 shrink-0" aria-hidden="true" /></RouterLink>
      </Button>
    </section>
  )
}

/** A missing tool's way back: an in-app link to its runner card, or a tool's install guide. */
function ToolRecoveryLink({ recovery }: { recovery: ToolRecovery }) {
  const className = `${TOOL_ACTION_CLASS} ml-auto`
  if (recovery.kind === 'settings') {
    return (
      <Button asChild variant="outline" size="sm" className={className}>
        <RouterLink to={recovery.to} data-slot="tool-setup">{recovery.label}<ChevronRight className="size-3.5 shrink-0" aria-hidden="true" /></RouterLink>
      </Button>
    )
  }
  return (
    <Button asChild variant="outline" size="sm" className={className}>
      <a href={recovery.href} target="_blank" rel="noreferrer" data-slot="tool-setup">
        {recovery.label}<ExternalLink className="size-3.5 shrink-0" aria-hidden="true" /><span className="sr-only"> (opens in a new tab)</span>
      </a>
    </Button>
  )
}

/** The probed tools, or undefined before the first probes end. A server that just started answers
 *  `/health` with an empty list and pushes the tools when its probes end. */
const reportedChecks = (health: HealthQuery) => (health.data?.checks.length ? health.data.checks : undefined)

/** The tools diagnostics panel: one row per check in an aligned fixed-tool-column grid, plus recheck and copy. */
function ToolsDiagnosticsSection({ health, runners, copying, onCopy, recheckStatus, onRecheck }: {
  health: HealthQuery
  runners: RunnersResponse | undefined
  copying: boolean
  onCopy: () => Promise<void>
  recheckStatus: string | null
  onRecheck: () => Promise<void>
}) {
  const forgeAbsence = health.data ? forgeNote(health.data) : null
  const checks = reportedChecks(health)
  return (
    <section className="space-y-4 rounded-xl border border-card-edge bg-card p-6 shadow-card max-md:p-4" aria-labelledby="tools-heading">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 id="tools-heading" className="text-base font-semibold text-foreground">Tools diagnostics</h2>
          <p className="mt-1 text-[13px] leading-[1.5] text-muted-foreground">Check the tools available to this local workspace.</p>
        </div>
        <Button asChild variant="outline" size="sm" className={TOOL_ACTION_CLASS}>
          <RouterLink to={TOOL_SETTINGS_PATH} data-slot="tools-settings">Tool settings<ChevronRight className="size-3.5 shrink-0" aria-hidden="true" /></RouterLink>
        </Button>
      </div>
      {health.isError ? <p role="alert" className="text-sm text-semantic-red">Could not refresh tool diagnostics. Recheck to retry.</p> : null}
      {!checks && !health.isError ? <>
        {recheckStatus ? null : <p role="status" className="sr-only">Checking installed tools…</p>}
        <PendingToolRows runners={runners} checking={!recheckStatus} />
      </> : null}
      {checks ? <dl className={TOOL_ROWS_CLASS}>
        {checks.map((check) => {
          const hint = toolHint(check)
          const status = toolAvailabilityPresentation(check)
          const recovery = toolRecovery(check, runners)
          return <div key={check.name} data-slot="tool-row" data-tool={check.name} data-available={check.available} className={TOOL_ROW_CLASS}>
            <ToolName name={check.name} runners={runners} tone={status.availability.tone} shape={status.availability.shape} />
            <dd className="flex min-w-0 items-center gap-x-1.5 text-muted-foreground">
              <span className="shrink-0">{status.availability.label}</span>
              <ToolVersion mode={status.mode} version={status.version} rawVersion={status.rawVersion} />
              {recovery ? <ToolRecoveryLink recovery={recovery} /> : null}
            </dd>
            {hint ? <dd data-slot="tool-hint" className="min-w-0 break-words text-xs leading-relaxed text-muted-foreground sm:col-start-2">{renderToolHint(hint)}</dd> : null}
          </div>
        })}
      </dl> : null}
      {forgeAbsence ? <p data-slot="forge-note" className="text-xs leading-relaxed text-muted-foreground">{forgeAbsence}</p> : null}
      <div className="flex flex-wrap items-center gap-2.5">
        <Button variant="outline" className="rounded-lg px-3.5 text-xs font-medium" disabled={health.isFetching} onClick={() => void onRecheck()}>{health.isFetching ? 'Checking tools…' : 'Recheck tools'}</Button>
        <Button variant="outline" className="rounded-lg px-3.5 text-xs font-medium" disabled={!health.data || copying} onClick={() => void onCopy()}>{copying ? 'Copying…' : 'Copy diagnostics'}</Button>
        {/* Always mounted, so a screen reader announces the line when a recheck fills it. */}
        <span role="status" aria-live="polite" className="text-xs text-muted-foreground">
          {recheckStatus ? <span data-slot="recheck-status">{recheckStatus}</span> : null}
        </span>
      </div>
    </section>
  )
}

/** Plugins skipped at boot: shown only when `health.plugins.failed` is non-empty. */
function SkippedPluginsSection({ failed }: { failed: readonly FailedPluginHealthEntry[] }) {
  if (failed.length === 0) return null
  return (
    <section
      data-slot="skipped-plugins-section"
      className="space-y-4 rounded-xl border border-card-edge bg-card p-6 shadow-card max-md:p-4"
      aria-labelledby="skipped-plugins-heading"
    >
      <div>
        <h2 id="skipped-plugins-heading" className="text-base font-semibold text-foreground">Skipped plugins</h2>
        <p className="mt-1 text-[13px] leading-[1.5] text-muted-foreground">
          These plugins did not load at boot. Run{' '}
          <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground">hsq plugins</code>{' '}
          on the host for the full error.
        </p>
      </div>
      <dl className="divide-y divide-border border-y border-border text-[13px] leading-[1.5] text-muted-foreground">
        {failed.map((plugin, index) => (
          <div
            key={`${skippedPluginKey(plugin)}:${index}`}
            data-slot="skipped-plugin-row"
            data-plugin={plugin.name}
            className="grid grid-cols-1 gap-x-4 gap-y-1 py-3 sm:grid-cols-[160px_minmax(0,1fr)] sm:items-baseline"
          >
            <dt className="flex min-w-0 items-center gap-2.5">
              <StatusDot tone="danger" className="shrink-0" />
              <span className="truncate font-mono text-[13px] font-semibold text-foreground">{plugin.name}</span>
            </dt>
            <dd className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 text-muted-foreground">
              <span className="shrink-0 capitalize">{plugin.source}</span>
              {plugin.version ? <span className="font-mono text-xs">· v{plugin.version}</span> : null}
            </dd>
            <dd data-slot="skipped-plugin-error" className="min-w-0 [overflow-wrap:break-word] text-xs leading-relaxed text-foreground sm:col-start-2">
              {renderPluginError(plugin.error)}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}

/** The line a finished recheck leaves: when it finished and how many tools answered. */
function recheckSummary(checks: ReadonlyArray<{ available: boolean }>, at: Date): string {
  const available = checks.filter((check) => check.available).length
  const time = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  if (checks.length === 0) return `Rechecked at ${time} — the server has not reported any tools yet.`
  return `Rechecked at ${time} — ${available} of ${checks.length} ${checks.length === 1 ? 'tool' : 'tools'} available.`
}

/** Shared navigation frame 24: existing project launchers and live tool diagnostics. */
export function WorkspaceToolsRoute() {
  const health = useHealth()
  const projects = useProjects()
  const home = useWorkspaceConfig().data?.homeDir ?? null
  const registered = useRunners()
  const runners = registered.data
  const [projectAction, setProjectAction] = useState<ProjectAction | null>(null)
  const [copying, setCopying] = useState(false)
  const [recheck, setRecheck] = useState<{ checks: ReadonlyArray<{ available: boolean }>; at: Date } | null>(null)
  const recheckTools = async () => {
    setRecheck(null)
    const result = await health.refetch()
    // A failed recheck keeps the section's error alert and says nothing here.
    if (result.isError || !result.data) return
    setRecheck({ checks: result.data.checks, at: new Date() })
  }
  const copyDiagnostics = async () => {
    if (!health.data || copying) return
    setCopying(true)
    try {
      await navigator.clipboard.writeText(JSON.stringify({
        version: health.data.version,
        checks: health.data.checks,
        ...(health.data.plugins ? { plugins: health.data.plugins } : {}),
      }, null, 2))
      toast('Diagnostics copied')
    } catch {
      toast('Could not copy diagnostics. Please try again.', { tone: 'danger' })
    } finally {
      setCopying(false)
    }
  }

  const checks = reportedChecks(health)
  // The server can push its tools after an empty recheck, or start over with none after a full one:
  // the recheck is then old news.
  const recheckStatus = recheck && recheck.checks.length > 0 === Boolean(checks) ? recheckSummary(recheck.checks, recheck.at) : null
  return (
    <FormPage
      route="workspace-tools"
      density={checks ? pageShellDensity(checks.length) : 'full'}
      bodyClassName="gap-5"
      header={{
        title: 'Workspace tools',
        subtitle: 'Check local CLI tools, then add projects.',
      }}
    >
      <ToolsDiagnosticsSection health={health} runners={runners} copying={copying} onCopy={copyDiagnostics} recheckStatus={recheckStatus} onRecheck={recheckTools} />
      <SkippedPluginsSection failed={health.data?.plugins?.failed ?? []} />
      {/* The runners name the rows above: before they answer, these sections have no fixed place. */}
      {registered.isPending ? null : <>
        <ProjectsSection projectsDir={projects.data?.projectsDir} pending={projects.isPending} home={home} onAction={setProjectAction} />
        <PluginsSection />
      </>}
      {projectAction === 'new' ? <CreateProjectDialog open onOpenChange={(open) => { if (!open) setProjectAction(null) }} /> : null}
      {projectAction === 'local' ? <AddProjectDialog open onOpenChange={(open) => { if (!open) setProjectAction(null) }} /> : null}
      {projectAction === 'clone' ? <CloneProjectDialog open onOpenChange={(open) => { if (!open) setProjectAction(null) }} /> : null}
    </FormPage>
  )
}
