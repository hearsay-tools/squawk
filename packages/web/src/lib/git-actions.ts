import type { ForgeInfo, ProjectListEntry, RunRecord } from '@open-mercato/cezar-api-client'
import { engineOwnsRun } from '@open-mercato/cezar-api-client/contract/run-predicates'
import { isUsageLimitHold } from '@open-mercato/cezar-api-client/contract/waits'

/**
 * The git action policy object (spec §"Session git view — Changes & Files tabs (#390)",
 * borrowed from paseo): ONE pure function of git/forge/capability state deciding which
 * actions the Changes toolbar offers, in which slot, enabled or not — and every disabled
 * entry carries the human reason ("Push unavailable — no remote configured").
 *
 * The toolbar component renders WHATEVER this returns and nothing else — no inline
 * conditionals over git state in JSX. That is the whole point: the rules live here, where a
 * table test can pin every row, and the component stays a dumb projector.
 */

export interface GitActionState {
  /** The record facts that decide who owns the run: a usage-limit hold is `waiting` with
   *  `autoResumeAt` (hearsay-tools/squawk#1865). */
  run: Pick<RunRecord, 'status' | 'autoResumeAt'>
  /** The record names a worktree AND the server can still see it — a 409 "no worktree" from
   *  `/changes` must flip this false even when `worktreePath` is set. */
  hasWorktree: boolean
  /** True when `/changes` returned 409 because the worktree was reclaimed or removed (stored-diff
   *  mode): disables live-worktree actions including Open in terminal without changing
   *  `--no-worktree` tasks (which return 200 from `/changes`). */
  worktreeUnavailable?: boolean | undefined
  /** The run's branch (absent on worktree-less runs). */
  branch?: string | undefined
  /** `stat.files` from `/changes`; undefined while the answer is still loading/unknown. */
  changedFiles?: number | undefined
  /** The repo's remote from `/api/health` (`repo.remote`); undefined when none configured. */
  remote?: string | undefined
  /** The forge of the task's OWN project, from `projectForgeInfo` — null means no supported
   *  forge remote (plain-git features only); undefined means not known yet, and the server's
   *  refusal on click explains it. `available` is OPTIONAL in the DTO (absent until a probe
   *  answers), and absent is not `false`. */
  forge: ForgeInfo | null | undefined
  /** `/api/health` `capabilities.localHandoff`. False (or unknown) = hosted mode: local-
   *  machine actions are HIDDEN entirely, never shown disabled. */
  cliHandoff?: false | undefined
  localHandoff: boolean
  /** Whether any step recorded an agent session — the terminal handoff resumes it. */
  hasSession: boolean
  /** The run's PR, once known — flips Draft PR into View PR. */
  prUrl?: string | undefined
  /** The review strip shows on this page: it holds Draft PR, so the toolbar leaves it out and
   *  the page shows one Draft PR control (hearsay-tools/squawk#4665). */
  reviewStrip?: boolean | undefined
}

export type GitActionId = 'commit' | 'push' | 'create-pr' | 'view-pr' | 'open-terminal'

export interface GitAction {
  id: GitActionId
  label: string
  enabled: boolean
  /** Present exactly when disabled — the human sentence the button shows as its tooltip. */
  reason?: string | undefined
  /** `view-pr` only: the PR's web URL. */
  href?: string
}

export interface GitActionBar {
  /** The one accent CTA. */
  primary: GitAction
  /** `outline` while the run waits at its review gate: the review strip's Accept is then the
   *  only gold button on the page (hearsay-tools/squawk#4375). */
  primaryVariant: 'primary' | 'outline'
  /** Outline/ghost buttons next to it, in order. */
  secondary: GitAction[]
  /** Overflow entries (kebab). Empty array = no menu at all. */
  menu: GitAction[]
}

const NO_WORKTREE_REASON = 'no worktree — this task ran directly in the repo working tree'

function commitAction(state: GitActionState): GitAction {
  const disabled = (reason: string): GitAction => ({ id: 'commit', label: 'Commit', enabled: false, reason })
  if (!state.hasWorktree) return disabled(`Commit unavailable — ${NO_WORKTREE_REASON}`)
  if (state.run.status === 'running') return disabled('Commit unavailable — the agent is still working in this worktree')
  if (state.changedFiles === undefined) return disabled('Commit unavailable — changes are still loading')
  if (state.changedFiles === 0) return disabled('Commit unavailable — no changes to commit')
  return { id: 'commit', label: 'Commit', enabled: true }
}

function pushAction(state: GitActionState): GitAction {
  const disabled = (reason: string): GitAction => ({ id: 'push', label: 'Push', enabled: false, reason })
  if (!state.hasWorktree) return disabled(`Push unavailable — ${NO_WORKTREE_REASON}`)
  if (state.remote === undefined) return disabled('Push unavailable — no remote configured')
  if (state.branch === undefined) return disabled('Push unavailable — the run has no branch to push')
  if (state.run.status === 'running') return disabled('Push unavailable — the agent is still working in this worktree')
  return { id: 'push', label: 'Push', enabled: true }
}

/**
 * The forge state of one project (hearsay-tools/squawk#4684). The project list entry names the
 * forge of every registered project; `/api/v1/health` `forge` describes only the boot project,
 * so its availability applies to a task in the boot project alone. A boot project the server
 * serves without registering it (a task worktree, hearsay-tools/squawk#4516) has no list entry:
 * health alone describes it. Undefined while the project is unknown (list or health not
 * loaded, a non-boot project that is not registered, or a non-boot project whose remote `git`
 * has not named yet).
 */
export function projectForgeInfo(
  projectId: string | null | undefined,
  projects: readonly Pick<ProjectListEntry, 'id' | 'forge' | 'detailsPending'>[] | undefined,
  bootProject: string | null | undefined,
  healthForge: ForgeInfo | null | undefined,
): ForgeInfo | null | undefined {
  if (projectId === null || projectId === undefined || projects === undefined) return undefined
  const project = projects.find((entry) => entry.id === projectId)
  if (project === undefined) return projectId === bootProject ? healthForge : undefined
  if (project.detailsPending) return (projectId === bootProject && healthForge) || undefined
  if (project.forge === undefined) return null
  if (project.id === bootProject && healthForge?.kind === project.forge) return healthForge
  return { kind: project.forge }
}

/** Why the forge cannot open a draft PR, or undefined when it can or when that is not known yet
 *  (the server's refusal then says why). The review strip's Draft PR reads it too, so both
 *  explain the same refusal before the click (hearsay-tools/squawk#4665). */
export function draftPrForgeReason(forge: ForgeInfo | null | undefined): string | undefined {
  if (forge === null) return 'Draft PR unavailable — no supported forge remote (GitHub) detected'
  if (forge?.available === false) return `Draft PR unavailable — ${forge.reason ?? 'the forge is unreachable'}`
  return undefined
}

function createPrAction(state: GitActionState): GitAction {
  const disabled = (reason: string): GitAction => ({
    id: 'create-pr',
    label: 'Draft PR',
    enabled: false,
    reason,
  })
  if (!state.hasWorktree || state.branch === undefined) {
    return disabled(`Draft PR unavailable — ${NO_WORKTREE_REASON}`)
  }
  const forgeReason = draftPrForgeReason(state.forge)
  if (forgeReason !== undefined) return disabled(forgeReason)
  // The server refuses `POST /pr` while the engine owns the run and on a usage-limit hold —
  // mirror both here rather than letting the click discover the 409.
  if (isUsageLimitHold(state.run)) {
    return disabled('Draft PR unavailable — the run is waiting on a usage-limit hold; choose Don’t resume first')
  }
  if (engineOwnsRun(state.run)) {
    return disabled('Draft PR unavailable — the run is still active; wait for the review gate')
  }
  return { id: 'create-pr', label: 'Draft PR', enabled: true }
}

/**
 * The policy. Slots:
 *  - primary: **View PR** once a PR URL is known and no review strip holds it, otherwise **Commit** (the workhorse). It is
 *    drawn as an outline button while the run is at `review`, where Accept is the page's CTA.
 *  - secondary: **Push**, then **Draft PR** while there is no PR yet and the review strip,
 *    which then holds Draft PR, is not on the page.
 *  - menu: **Open in terminal** (the open-in-cli session handoff) — present ONLY in local
 *    mode; hosted mode (`localHandoff: false`) hides it entirely, per the deployment-modes
 *    doctrine (hidden, not disabled — there is no "my machine" to explain a disable with).
 */
export function gitActionPolicy(state: GitActionState): GitActionBar {
  const toolbarPr = state.reviewStrip ? undefined : state.prUrl
  const primary: GitAction = toolbarPr
    ? { id: 'view-pr', label: 'View PR', enabled: true, href: toolbarPr }
    : commitAction(state)

  const secondary: GitAction[] = toolbarPr
    ? [commitAction(state), pushAction(state)]
    : state.reviewStrip
      ? [pushAction(state)]
      : [pushAction(state), createPrAction(state)]

  const menu: GitAction[] = []
  if (state.localHandoff && state.cliHandoff !== false) {
    // Same gate as the header's Terminal button (run-actions.ts): the engine must have let
    // go of the session, and there must be one to resume. When the worktree is gone (409 from
    // `/changes`, stored-diff mode), terminal handoff stays disabled alongside Commit/Push/PR.
    const terminal: GitAction = state.worktreeUnavailable
      ? {
          id: 'open-terminal',
          label: 'Open in terminal',
          enabled: false,
          reason: `Terminal unavailable — ${NO_WORKTREE_REASON}`,
        }
      : !state.hasSession
        ? {
            id: 'open-terminal',
            label: 'Open in terminal',
            enabled: false,
            reason: 'Terminal unavailable — no agent session to resume',
          }
        : engineOwnsRun(state.run)
          ? {
              id: 'open-terminal',
              label: 'Open in terminal',
              enabled: false,
              reason: 'Terminal unavailable — the session is still active in the engine',
            }
          : { id: 'open-terminal', label: 'Open in terminal', enabled: true }
    menu.push(terminal)
  }

  return { primary, primaryVariant: state.run.status === 'review' ? 'outline' : 'primary', secondary, menu }
}
