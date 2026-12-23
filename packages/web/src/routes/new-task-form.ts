import type { RunnerSkill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import type { RunnersResponse } from '@open-mercato/cezar-api-client/contract/runners'
import type { WakeLimit } from '@open-mercato/cezar-api-client/contract/task-options'
import type {
  BackendCheck,
  CreateRunInput,
  CreateRunResponse,
  AttachmentInput,
  Runner,
  RunnerModelCatalogResponse,
  UiState,
  WorkflowDef,
} from '@open-mercato/cezar-api-client'
import type { RunnerAvailability } from '@/api/agent-accounts'
import { runnerIds, runnerModelListName } from '@/api/runners'
import { modelsForRunner } from '@/lib/runner-models'
export { modelsForRunner, modelConflictsWithRunner, type ModelPreset } from '@/lib/runner-models'
import { RUNNER_DEFAULT_LABEL } from '@/lib/default-labels'

/**
 * The new-task form's picker rules and its POST body, as pure functions — the exact semantics
 * of the legacy form (web/app.js: `renderChrome`,
 * `defaultTaskSource`, the submit handler), kept apart from the component so every rule is
 * table-testable and so drift from legacy is a diff in ONE file, not a scavenger hunt.
 */

/** What the composer runs: a named workflow or a single skill. The same shape the server's
 *  `ui-state.json` stores as `lastTask`, so persistence needs no mapping. */
export type TaskSource = NonNullable<UiState['lastTask']>

/** Browser draft only. Server ui-state deliberately stores the id alone. */
export type DraftTaskSource = { source: 'workflow'; ref: string } | {
  source: 'skill'; ref: string; path?: string; typed?: true
}

/** The zero-config built-in: one agent step that runs the prompt. It is what a task with NO
 *  source picked runs as, which is why the composer's picker does not also offer it as a
 *  workflow row — "No skill" and "quick-task" would be two names for one run. */
export const QUICK_TASK = 'quick-task'

/** Prepend `source` to the recency list (newest first), dropping any earlier occurrence of the
 *  same source+ref, and cap the length. Pure so the picker's recency sort is table-testable. */
export function pushRecentSource(
  recent: readonly TaskSource[] | undefined,
  source: TaskSource,
  cap = 24,
): TaskSource[] {
  const rest = (recent ?? []).filter((s) => !(s.source === source.source && s.ref === source.ref))
  return [source, ...rest].slice(0, cap)
}

/** Shared effort catalog (#45). `value: ''` is auto — omitted on the wire, harness default.
 * Model discovery may select an ordered subset; missing metadata keeps this complete fallback. */
export const EFFORT_OPTIONS = [
  { value: '', label: RUNNER_DEFAULT_LABEL, desc: 'Harness default' },
  { value: 'low', label: 'low', desc: 'Less reasoning, faster replies' },
  { value: 'medium', label: 'medium', desc: 'Balanced reasoning' },
  { value: 'high', label: 'high', desc: 'More reasoning for hard tasks' },
  { value: 'xhigh', label: 'xhigh', desc: 'Extra-high reasoning' },
  { value: 'max', label: 'max', desc: 'Maximum reasoning' },
] as const

export type EffortOption = (typeof EFFORT_OPTIONS)[number]

/** Auto plus advertised levels; without model metadata, auto plus every generic level. */
export function effortOptionsForModel(
  model: string,
  catalog?: RunnerModelCatalogResponse,
): readonly EffortOption[] {
  const fallback = EFFORT_OPTIONS
  const levels = catalog?.models.find((entry) => entry.id === model)?.effortLevels
  if (levels === undefined) return fallback

  const options: EffortOption[] = [EFFORT_OPTIONS[0]]
  const seen = new Set<string>()
  for (const level of levels) {
    if (seen.has(level)) continue
    const option = EFFORT_OPTIONS.find((candidate) => candidate.value === level)
    if (!option) continue
    seen.add(level)
    options.push(option)
  }
  return options
}

/** Resolve stale or inherited effort through the same options the picker displays. */
export function resolveEffort(
  effort: string | null | undefined,
  options: readonly EffortOption[],
): string {
  const value = effort ?? ''
  return options.some((option) => option.value === value) ? value : ''
}

/** The model picker's status line. None until the runners list names `runner`. */
export function modelCatalogStatus(
  runner: Runner,
  runners: RunnersResponse | undefined,
  catalog: RunnerModelCatalogResponse | undefined,
  failed = false,
  fetching = false,
): string | undefined {
  const name = runnerModelListName(runners, runner)
  if (name === undefined) return undefined
  if (catalog?.stale) return `Using cached ${name} model list`
  if (failed || catalog?.source === 'unavailable') {
    const reason = catalog?.reason?.trim()
    const detail = reason
      ? `Latest ${name} models unavailable: ${/[.!?]$/.test(reason) ? reason : `${reason}.`}`
      : `Latest ${name} models unavailable.`
    return `${detail} Check ${name} status and sign-in in Settings → Agents.`
  }
  if (fetching && !catalog) return `Loading ${name} models…`
  return undefined
}

/** The value of the disabled option that shows {@link catalogQueryStatus} inside a model select. */
export const CATALOG_STATUS_VALUE = '__catalog-status'

/** {@link modelCatalogStatus} for a runner's catalog query. */
export function catalogQueryStatus(
  runner: Runner,
  runners: RunnersResponse | undefined,
  query: { data?: RunnerModelCatalogResponse | undefined; isError?: boolean; isFetching?: boolean } | undefined,
): string | undefined {
  return modelCatalogStatus(runner, runners, query?.data, query?.isError, query?.isFetching)
}

/** Which runners the pill offers, from the health checks (legacy `renderChrome`). The `claude`
 *  fallback when nothing is detected is deliberate legacy behavior: the form must always have
 *  a runner, and claude is the default engine. */
export function availableRunners(checks: readonly BackendCheck[], runners: RunnersResponse | undefined): Runner[] {
  const available = runnerIds(runners).filter((id) =>
    checks.some((c) => c.name === id && c.available),
  )
  return available.length > 0 ? available : ['claude']
}

/** The effective runner: the user's pick when still installed, else the configured default
 *  when installed, else the first available (legacy preselection order). */
export function resolveRunner(
  picked: Runner | null,
  available: readonly Runner[],
  preferred: Runner,
): Runner {
  if (picked !== null && available.includes(picked)) return picked
  if (available.includes(preferred)) return preferred
  return available[0] ?? 'claude'
}

/** Keep a failed login on its runner so a start cannot silently switch to another provider. */
export function resolveStartRunner(
  picked: Runner | null,
  account: string | null,
  preferred: Runner,
  availability: Pick<RunnerAvailability, 'runners' | 'signedOut' | 'repoAccount'>,
): Runner {
  const intended = picked ?? preferred
  if ((account || availability.repoAccount?.[intended]) && availability.signedOut.includes(intended)) return intended
  return resolveRunner(picked, availability.runners, preferred)
}

/** The runner field shared by every NEW-run surface. Explicit/sticky intent always rides the
 * request; only an untouched pick matching the active project's known default may be omitted. */
export function runnerOverride(
  runner: Runner,
  defaultRunner: Runner | undefined,
  explicit = false,
): Runner | undefined {
  return !explicit && runner === defaultRunner ? undefined : runner
}

/** The effective model: the user's pick when it exists in the selected runner's presets, else
 *  the configured per-runner default (Settings → Agent defaults `defaultModels`, R6 1.5) when IT is a
 *  known preset, else auto (`''`). An explicit pick — including picking auto — always beats
 *  the configured default (`picked: ''` is a pick; only `null` means "never touched").
 *  Deliberately STRICTER than legacy, which kept a stale `taskModel` in state while displaying
 *  auto — here what is displayed is what is sent. */
export function resolveModel(
  picked: string | null,
  runner: Runner,
  runners: RunnersResponse | undefined,
  defaults?: Partial<Record<Runner, string | undefined>>,
  catalog?: RunnerModelCatalogResponse,
): string {
  const models = modelsForRunner(runner, runners, catalog, [picked, defaults?.[runner]])
  if (picked !== null && models.some((m) => m.id === picked)) return picked
  const preset = defaults?.[runner]
  if (preset !== undefined && models.some((m) => m.id === preset)) return preset
  return ''
}

export function sourceExists(
  source: DraftTaskSource,
  skills: readonly RunnerSkill[],
  workflows: readonly WorkflowDef[],
): boolean {
  return source.source === 'skill'
    ? skills.some((s) => s.id === source.ref && (source.path === undefined || s.path === source.path))
    : workflows.some((w) => w.name === source.ref)
}

/**
 * The effective source: the draft's own pick when the catalog still has it, else NOTHING.
 *
 * `null` is the composer's empty state — no skill and no workflow — and it is what `/new` now
 * opens on. Two mechanisms were removed here, both deliberately:
 *
 *  - the persisted `lastTask` no longer preselects. It was load-bearing for one thing: the
 *    picker remembering a way of working across visits. It also meant a skill picked once sat
 *    in the pill for every task afterwards, with no way out that reads as one (the composer
 *    offered no deselect at all — the only exit was picking the `quick-task` WORKFLOW, which
 *    is what this change is a fix for). `lastTask` is still WRITTEN, so an older cockpit reading
 *    the same `ui-state.json` behaves exactly as it always did.
 *  - the cold quick-task/first-skill fallback chain is gone with it: `null` says "nothing is
 *    selected" honestly, and `buildCreateRunBody` is the one place that turns that into the
 *    plain built-in run the server performs.
 *
 * The existence check stays: a skill deleted since it was drafted must not stay in the pill.
 */
export function resolveSource(
  candidate: DraftTaskSource | null | undefined,
  skills: readonly RunnerSkill[],
  workflows: readonly WorkflowDef[],
  unavailable = false,
): DraftTaskSource | null {
  if (candidate?.source === 'skill' && (unavailable || candidate.typed)) return candidate
  return candidate && sourceExists(candidate, skills, workflows) ? candidate : null
}

/**
 * The exact `POST /api/runs` body the legacy form sends:
 *  - a skill runs as a one-step inline chain (spec 008's API): `steps: [{ id: 'task', name, skill, prompt: '{{task}}' }]`;
 *  - a workflow goes by name;
 *  - NO source (`null` — the composer's empty state) goes by the built-in `quick-task` name,
 *    because `POST /runs` requires exactly one of `workflow`/`steps`. That name is also what
 *    the server resolves a sourceless run to, so "nothing selected" and "quick-task
 *    selected" are the same run, which is exactly why the picker offers only one of them;
 *  - an explicit/sticky `runner` always rides the request; an untouched runner is omitted only
 *    when it equals the active project's known default (unknown defaults and connected fallbacks
 *    stay explicit);
 *  - `model`/`images` only when they say something (`''`/empty mean "default").
 */
export function buildCreateRunBody(opts: {
  task: string
  /** `null` — nothing picked — runs the built-in `quick-task`. */
  source: DraftTaskSource | null
  model: string
  /** Native coding-agent settings stay visible, but a locked model is never a request override. */
  modelsLocked?: boolean
  /** Reasoning-effort pin (#45). `''` = auto, omitted on the wire. Locked with `modelsLocked`. */
  effort?: string | undefined
  runner: Runner
  /** True when the draft contains a sticky/user runner choice rather than an untouched default. */
  runnerExplicit?: boolean
  defaultRunner?: Runner | undefined
  /** Per-task agent account (spec 2026-07-29-agent-profiles) — the composer's override of the
   *  project's own selection, applying to `runner`. Absent/empty follows the project. */
  agentProfile?: string | null | undefined
  images: readonly AttachmentInput[]
  /** false → run in the repo working tree, no worktree (single runs only). Sent only when
   *  explicitly off; the default (isolated worktree) stays implicit. */
  worktree?: boolean | undefined
  /** true → autonomous run (never pauses for the user). Sent only when on. */
  autonomous?: boolean
  archiveWhenDone?: boolean
  autoMergePr?: boolean
  /** Task access: sent only when it differs from the project default. */
  allowWorkers?: boolean | null
  allowMessaging?: boolean | null
  wakeLimit?: WakeLimit | null
}): CreateRunInput {
  const {
    task,
    source,
    model,
    modelsLocked,
    effort,
    runner,
    runnerExplicit,
    defaultRunner,
    agentProfile,
    images,
    worktree,
    autonomous,
    archiveWhenDone,
    autoMergePr,
    allowWorkers,
    allowMessaging,
    wakeLimit,
  } = opts
  return {
    task,
    ...(source?.source === 'skill'
      ? { steps: [{ id: 'task', name: source.ref, skill: source.ref, ...(source.path !== undefined ? { skillPath: source.path } : {}), prompt: '{{task}}' }] }
      : { workflow: source?.ref ?? QUICK_TASK }),
    model: modelsLocked ? undefined : model || undefined,
    effort: modelsLocked ? undefined : effort || undefined,
    runner: runnerOverride(runner, defaultRunner, runnerExplicit),
    // Sent only when the user picked one — an absent key is "follow the project", which is what
    // every launch that never touched the control means.
    agentProfile: agentProfile || undefined,
    images: images.length > 0 ? [...images] : undefined,
    worktree: worktree === false ? false : undefined,
    autonomous: autonomous === true ? true : undefined,
    ...taskOptionFields({ archiveWhenDone, autoMergePr, allowWorkers, allowMessaging, wakeLimit }),
  }
}

/** The completion, task access and wake-up limit keys of a start body (hearsay-tools/cezarion#2784). Untouched
 *  (`null`/omitted) access choices are omitted so the server applies live project defaults;
 *  explicit booleans are always sent so stale browser config never drops a user choice. */
export function taskOptionFields(options: {
  archiveWhenDone?: boolean | undefined
  autoMergePr?: boolean | undefined
  allowWorkers?: boolean | null | undefined
  allowMessaging?: boolean | null | undefined
  wakeLimit?: WakeLimit | null | undefined
}) {
  return {
    ...(options.archiveWhenDone ? { archiveWhenDone: true } : {}),
    ...(options.autoMergePr ? { autoMergePr: true } : {}),
    ...(typeof options.allowWorkers === 'boolean' ? { allowWorkers: options.allowWorkers } : {}),
    ...(typeof options.allowMessaging === 'boolean' ? { allowMessaging: options.allowMessaging } : {}),
    ...(options.wakeLimit != null ? { wakeLimit: options.wakeLimit } : {}),
  }
}

/** Add choices only to manual starts, never the shared automation task definition. */
export function withPluginOptions(body: CreateRunInput, pluginOptions: Record<string, boolean>): CreateRunInput {
  return Object.keys(pluginOptions).length ? { ...body, pluginOptions } : body
}

/** Open the newly created task. */
export function startedRunPath(response: CreateRunResponse): string {
  return `/tasks/${response.id}`
}
