import type { BackendCheck, HealthResponse } from '@open-mercato/cezar-api-client'
import type { RunnersResponse } from '@open-mercato/cezar-api-client/contract/runners'
import { runnerEntry, runnerIds } from '@/api/runners'
import type { StatusDotShape, StatusDotTone } from '@/components/status-dot'
import { toolAvailabilityPresentation } from '@/lib/status-semantics'
import { agentCardPath } from './agents-settings-path'

/**
 * One reading of a probed tool, for the /tools page: green when installed, neutral
 * ring with a separate Dry run mode badge when simulated, neutral when an optional CLI is missing,
 * and danger when a required tool (`git`) is missing.
 */
export const toolTone = (check: BackendCheck): StatusDotTone => toolAvailabilityPresentation(check).availability.tone

/** Dot shape for a probed tool: ring when simulated in dry-run mode, filled otherwise. */
export const toolShape = (check: BackendCheck): StatusDotShape => toolAvailabilityPresentation(check).availability.shape

/** The canonical state word printed beside the dot: `Installed`, `Simulated`, or `Not installed`. */
export const toolStateLabel = (check: BackendCheck): string => toolAvailabilityPresentation(check).availability.label

/** The server's hint for a missing tool, verbatim; null while the tool works or has none to give. */
export const toolHint = (check: BackendCheck): string | null => (check.available ? null : (check.hint ?? null))

/** Where tools are set up: global Settings → Agents. Link with the plain react-router `Link`. */
export { GLOBAL_AGENTS_PATH as TOOL_SETTINGS_PATH } from './agents-settings-path'

/** Install guides for the probed tools that are not runners, so Settings → Agents has no card
 *  for them. The server's hint still says what to run. */
const INSTALL_GUIDES: Readonly<Record<string, string>> = {
  git: 'https://git-scm.com/downloads',
  gh: 'https://cli.github.com/',
}

/** The tools `/health` will report, in its order (`detectEnvironment`): the runners, then `gh` and
 *  `git`. Lets the page draw their rows before the probes answer. */
export const probedToolNames = (runners: RunnersResponse | undefined): string[] => [...runnerIds(runners), 'gh', 'git']

/** Where a missing tool is fixed: a runner's card on global Settings → Agents (an in-app link),
 *  or the install guide of `git` and `gh` (an external link). */
export type ToolRecovery =
  | { kind: 'settings'; to: string; label: 'Set up' }
  | { kind: 'external'; href: string; label: 'Install guide' }

/** The recovery link for a missing tool. Null for a working tool, for a tool with no known fix, and
 *  for a runner until the runners list answers: no link is better than a link to a card that does
 *  not exist. */
export function toolRecovery(check: BackendCheck, runners: RunnersResponse | undefined): ToolRecovery | null {
  if (check.available) return null
  if (runnerEntry(runners, check.name)) return { kind: 'settings', to: agentCardPath(check.name), label: 'Set up' }
  const href = INSTALL_GUIDES[check.name]
  return href ? { kind: 'external', href, label: 'Install guide' } : null
}

/** Neutral link style for the touch-first surfaces: `--foreground`, underline on hover and
 *  keyboard focus, the app's focus ring, and a 44px target wherever there is no hover. */
export const TOOL_LINK_CLASS =
  'inline-flex items-center rounded-sm text-xs font-medium text-foreground hover:underline focus-visible:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-md:min-h-tap no-hover:min-h-tap'

/** The agent CLIs among `checks[]`: the tools a task needs one of. A runner is one the server's
 *  runners list names (`GET /api/v1/runners`), so a runner that registers is counted with no edit
 *  here. None until that list answers. */
const isRunner = (check: BackendCheck, runners: RunnersResponse | undefined): boolean =>
  runnerIds(runners).includes(check.name)

/**
 * What (if anything) puts the warning dot on the Tools row of the Ground menu. Only two things do,
 * because they stop a task from starting: no agent CLI at all, and a missing default runner. A
 * missing alternative runner (or `gh`) is a choice not taken, not a problem.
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

/** Why the GitHub page is absent (R6 Step 1.1), for the Tools page. Null while the forge works. */
export function forgeNote(health: HealthResponse): string | null {
  if (health.forge?.available) return null
  if (!health.forge) {
    return 'No GitHub remote detected — the GitHub page is hidden. Every plain-git feature still works.'
  }
  return `GitHub is unreachable — ${health.forge.reason ?? 'unknown reason'}. The GitHub page has no data until it comes back.`
}
