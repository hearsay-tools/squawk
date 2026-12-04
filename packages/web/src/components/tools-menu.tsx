import { SettingsIcon, WrenchIcon } from '@/components/design-icons'

import type { ReactNode } from 'react'
import { Link as RouterLink } from 'react-router'

import type { BackendCheck, HealthResponse } from '@open-mercato/cezar-api-client'
import type { RunnersResponse } from '@open-mercato/cezar-api-client/contract/runners'
import { runnerIds } from '@/api/runners'
import { StatusDot } from '@/components/status-dot'
import { FOOTER_ICON_ACTIVE_CLASS } from '@/components/nav-row-styles'
import { cn } from '@/lib/utils'
import { TOOL_SETTINGS_PATH, toolHint, toolRecovery } from '@/lib/tool-status'
import { toolAvailabilityPresentation } from '@/lib/status-semantics'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

/**
 * The sidebar footer's Tools dropdown (spec, "App shell & navigation" footer): one compact
 * trigger — aggregate status dot + "Tools" — opening a menu that lists every tool the server
 * probed (`/api/health` `checks[]`), each with its status dot and version, a setup link when
 * unavailable, and a cog row into global Settings → Agents.
 *
 * The rows are exactly `checks[]`, never a hardcoded tool list: what the menu claims is
 * installed is what the server actually probed, or the menu says nothing at all (no health
 * answer → no trigger — same honesty rule as the repo/version chips).
 */

/** The agent CLIs among `checks[]` — the tools a task actually needs one of. `gh` and `git` are
 *  the other rows; neither picks a runner. A runner is one the server's runners list names
 *  (`GET /api/v1/runners`), so a runner that registers is counted with no edit here. None until
 *  that list answers: the menu then claims nothing, as it claims nothing for an unprobed CLI. */
const isRunner = (check: BackendCheck, runners: RunnersResponse | undefined): boolean =>
  runnerIds(runners).includes(check.name)

/**
 * What (if anything) keeps the aggregate dot from green. Only two things do: having no agent
 * CLI at all, and the configured default runner being the missing one — those are what stop
 * a task from starting. An uninstalled *alternative* runner (or `gh`, "only needed for PR
 * creation") is a choice not taken, not a problem: the per-row red dot already says so.
 * Exported for the tests — the wording is a small contract of its own.
 */
export function toolsBlocker(health: HealthResponse, registered: RunnersResponse | undefined): string | null {
  const runners = health.checks.filter((check) => isRunner(check, registered))
  if (runners.length && !runners.some((check) => check.available)) {
    return 'no agent CLI found — install one to run tasks'
  }
  // Absent from `checks[]` (an older server) means unprobed, not broken: nothing to claim.
  const preferred = runners.find((check) => check.name === health.defaultRunner)
  if (preferred && !preferred.available) {
    return `default runner (${health.defaultRunner}) not found`
  }
  return null
}

/** The trigger's hover tooltip: the Squawk version, then the blocker if there is one — else
 *  the optional tools still worth knowing about. The version alone until the runners list
 *  answers. Exported for the tests. */
export function toolsTooltip(health: HealthResponse, runners: RunnersResponse | undefined): string {
  const base = `Squawk v${health.version}`
  // Until the runners list answers there is no telling a runner from another tool, so the tooltip
  // claims nothing beyond the version.
  if (runners === undefined) return base
  const blocker = toolsBlocker(health, runners)
  if (blocker) return `${base} · ${blocker}`
  const missing = health.checks.filter((check) => !check.available).map((check) => check.name)
  return missing.length ? `${base} · optional: ${missing.join(', ')} not installed` : base
}

/**
 * Why the GitHub tab is absent (R6 Step 1.1) — the env-chips popover is where the spec's
 * degradation table says the hint lives. Null while the forge works: a working forge needs
 * no explaining. Exported for the tests — the two sentences are a small contract.
 */
export function forgeNote(health: HealthResponse): string | null {
  if (health.forge?.available) return null
  if (!health.forge) {
    return 'No GitHub remote detected — the GitHub tab is hidden. Every plain-git feature still works.'
  }
  return `GitHub is unreachable — ${health.forge.reason ?? 'unknown reason'}. The GitHub tab is hidden until it comes back.`
}

export function ToolsMenu({
  health,
  runners,
  sessionScope,
  active = false,
}: {
  health: HealthResponse | undefined
  runners: RunnersResponse | undefined
  sessionScope?: ReactNode
  /** On `/tools`: the trigger wears the selected fill, the global page's place in the sidebar
   *  (hearsay-tools/squawk#4881). */
  active?: boolean
}) {
  if (!health) return null

  // Green when cez can actually work: at least one agent CLI is present and the default runner
  // is among them. `pending` (amber), not `danger`, otherwise — per-row dots are where red lives.
  const blocker = toolsBlocker(health, runners)

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-slot="tools-menu-trigger"
          aria-label="Tools"
          aria-current={active ? 'page' : undefined}
          title={toolsTooltip(health, runners)}
          className={cn('relative flex items-center gap-1.5 rounded-[6px] px-2 py-1.5 text-[12px] font-normal text-soft-foreground transition-colors hover:bg-sidebar-row-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring data-[state=open]:bg-sidebar-row-selected data-[state=open]:text-foreground', active && FOOTER_ICON_ACTIVE_CLASS)}
        >
          <WrenchIcon className="size-[15px]" aria-hidden="true" />
          {blocker ? <StatusDot tone="pending" className="absolute top-1 left-5 size-1.5" /> : null}
          Tools
        </button>
      </DropdownMenuTrigger>

      {/* Anchored above the trigger — the trigger sits in the shell's bottom edge. */}
      <DropdownMenuContent
        side="top"
        align="start"
        data-slot="tools-menu-content"
        className="w-[240px]"
      >
        {sessionScope ? <div className="px-2 py-2">{sessionScope}</div> : null}
        <DropdownMenuLabel className="text-xs font-semibold tracking-[.04em] text-soft-foreground uppercase">
          Installed tools
        </DropdownMenuLabel>
        {health.checks.map((check) =>
          check.available ? <AvailableToolRow key={check.name} check={check} /> : <UnavailableToolRow key={check.name} check={check} runners={runners} />
        )}
        {forgeNote(health) ? (
          <>
            <DropdownMenuSeparator />
            <p data-slot="forge-note" className="px-2 py-1.5 text-xs leading-snug text-muted-foreground">
              {forgeNote(health)}
            </p>
          </>
        ) : null}
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <RouterLink to="/tools">Tools diagnostics</RouterLink>
        </DropdownMenuItem>
        <DropdownMenuItem asChild>
          <RouterLink
            to={TOOL_SETTINGS_PATH}
            data-slot="tools-settings"
            className="gap-2 text-[13px] text-muted-foreground"
          >
            <SettingsIcon className="size-3.5" aria-hidden="true" />
            Tool settings
          </RouterLink>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A present tool: dot, mono name, right-aligned version. Informational, not interactive —
 *  there is nothing to do to a tool that works. */
function AvailableToolRow({ check }: { check: BackendCheck }) {
  const status = toolAvailabilityPresentation(check)
  return (
    <div
      data-slot="tool-row"
      data-tool={check.name}
      data-available="true"
      className="flex items-center gap-2 rounded-sm px-2 py-1.5"
    >
      <StatusDot tone={status.availability.tone} shape={status.availability.shape} />
      <span className="font-mono text-[13px] font-medium">{check.name}</span>
      {status.mode ? (
        <span
          data-slot="tool-dry-run"
          title={status.rawVersion}
          className="ml-auto shrink-0 rounded-full border border-border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
        >
          {status.mode.label}
        </span>
      ) : (
        <span
          data-slot="tool-version"
          className="ml-auto font-mono text-xs font-medium text-muted-foreground tabular-nums"
        >
          {status.version ?? status.availability.label}
        </span>
      )}
    </div>
  )
}

/**
 * A missing tool: canonical availability dot + "Not installed", the server's `hint` verbatim as
 * the secondary line (degradation doctrine — the server writes those for people), and the row's
 * recovery link (`toolRecovery`): "Set up →" into a runner's card on global Settings → Agents, or
 * "Install guide ↗" for `git` and `gh` in a new tab. A tool with no known fix is a plain row.
 */
function UnavailableToolRow({ check, runners }: { check: BackendCheck; runners: RunnersResponse | undefined }) {
  const hint = toolHint(check)
  const status = toolAvailabilityPresentation(check)
  const recovery = toolRecovery(check, runners)
  const rowProps = { 'data-slot': 'tool-row', 'data-tool': check.name, 'data-available': 'false' } as const
  const body = (
    <>
      <span className="flex items-center gap-2">
        <StatusDot tone={status.availability.tone} shape={status.availability.shape} />
        <span className="font-mono text-[13px] font-medium">{check.name}</span>
        <span
          data-slot="tool-version"
          className="ml-auto text-xs font-medium text-muted-foreground"
        >
          {status.availability.label}
        </span>
      </span>
      <span className="flex items-end justify-between gap-3 pl-[15px]">
        {hint ? (
          <span data-slot="tool-hint" className="min-w-0 text-xs leading-snug text-muted-foreground">
            {hint}
          </span>
        ) : null}
        {recovery ? (
          <span data-slot="tool-setup" className="ml-auto shrink-0 text-xs font-semibold text-accent-text">
            {recovery.label} {recovery.kind === 'external' ? '↗' : '→'}
          </span>
        ) : null}
      </span>
    </>
  )
  if (!recovery) {
    return <div {...rowProps} className="flex flex-col items-stretch gap-1 rounded-sm px-2 py-1.5 text-sm">{body}</div>
  }
  return (
    <DropdownMenuItem asChild>
      {recovery.kind === 'settings' ? (
        <RouterLink to={recovery.to} {...rowProps} className="flex-col items-stretch gap-1">{body}</RouterLink>
      ) : (
        <a href={recovery.href} target="_blank" rel="noreferrer" {...rowProps} className="flex-col items-stretch gap-1">{body}</a>
      )}
    </DropdownMenuItem>
  )
}
