import type { RunnerSkill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from 'react'

import { createRun, postPlan, putUiState } from '@/api/client'
import { useRunnerAvailability } from '@/api/agent-accounts'
import { planRunner, runnerIds, useResolvedRunner, useRunners } from '@/api/runners'
import {
  queryKeys,
  useConfig,
  useProviderStatus,
  useProjects,
  useRunnerModels,
  useRunnerSkills,
  useAgentProfiles,
  useUiState,
  useWorkflows,
  useWorkspaceConfig,
} from '@/api/queries'
import type { AttachmentInput, Runner } from '@open-mercato/cezar-api-client'
import { toast } from '@/components/ui/toaster'
import { openNewTaskPanel } from '@/lib/new-task-panel-events'
import { claimPanelStart, finishPanelStart, readNewTaskPanel, subscribeNewTaskPanel, updateNewTaskPanel, type NewTaskPanelScope, type PanelPluginChoice } from '@/lib/new-task-panel-state'
import {
  autoApplyText,
  normalizePromptTemplates,
  resolveAutoApply,
} from '@/lib/prompt-templates'
import { useNewTaskOptions } from '@/api/cockpit-new-task-options'
import { getActiveHostId, hostNewTaskHref } from '@/lib/host-context'
import { bumpSkillUsage, orderSkillsByUsage } from '@/lib/skills'
import { useNavigate } from '@/lib/project-router'

import { prefillToast, unknownSkillPrefillText } from './new-task-prefill'
import {
  claimMountedDraft,
  clearForeignHostDraftHandoffs,
  clearHostDraftHandoff,
  clearRootDraftIfUnchanged,
  clearStartedDraft,
  draftRevision,
  draftStored,
  isHostDraftHandoffClaimed,
  markHostDraftHandoffClaimed,
  onDraftMigrated,
  peekHostDraftHandoff,
  persistDraft,
  readDraft,
  readFreshDraft,
  resolveComposerRunMode,
  writeDraft,
  type HostDraftHandoff,
  type HostDraftHandoffMode,
  type NewTaskDraft,
} from './new-task-draft'
import { navigateBackToRoot } from './new-task-run-on'
import {
  QUICK_TASK,
  buildCreateRunBody,
  withPluginOptions,
  effortOptionsForModel,
  modelsForRunner,
  pushRecentSource,
  resolveEffort,
  resolveModel,
  resolveStartRunner,
  resolveSource,
  sourceExists,
  startedRunPath,
  type DraftTaskSource as TaskSource,
} from './new-task-form'
import type { NewTaskParams } from './new-task-params'
import { buildPlannedRunBody, pendingPlanOf, type PendingPlan } from './new-task-plan'

/**
 * The `/new` route's state and side effects (hearsay-tools/cezarion#1598), split out of
 * `NewTaskRoute` one concern per hook. Each hook takes what it reads as explicit input, so
 * the route body shows the data flow from draft to submit in one place.
 */

type Navigate = ReturnType<typeof useNavigate>
type DraftUpdate = (patch: Partial<NewTaskDraft>) => void
type ProviderStatusQuery = ReturnType<typeof useProviderStatus>
type ConfigQuery = ReturnType<typeof useConfig>
type WorkspaceConfigQuery = ReturnType<typeof useWorkspaceConfig>
type UiStateQuery = ReturnType<typeof useUiState>
type MountedRef = RefObject<boolean>

/** A picker with its own runner must not inherit a different draft identity. */
function linkedRunnerPatch(runner: Runner, account: string | undefined, stored: Runner | null): Partial<NewTaskDraft> {
  return { runner, agentProfile: account || null, ...(runner !== stored ? { model: null, effort: null } : {}) }
}

export interface PendingHostArrival {
  hostId: string
  projectId: string
  handoff: HostDraftHandoff
}

const ARRIVAL_STORAGE_ERROR =
  'Could not save the moved draft in browser storage. Your draft is still kept on the main server.'

function applyArrivalMode(existing: NewTaskDraft, handoff: HostDraftHandoff, mode: HostDraftHandoffMode): NewTaskDraft {
  if (mode === 'append') {
    const text = existing.text.trim() === '' ? handoff.text : `${existing.text}\n\n${handoff.text}`
    return { ...existing, text }
  }
  return { ...existing, text: handoff.text, source: null }
}

function finalizeHandoff(arrival: PendingHostArrival): void {
  clearHostDraftHandoff(arrival.hostId, arrival.projectId)
  clearRootDraftIfUnchanged(arrival.handoff.rootProjectId, arrival.handoff.text)
}

function discardStaleArrival(arrival: PendingHostArrival | null): void {
  if (arrival !== null) clearHostDraftHandoff(arrival.hostId, arrival.projectId)
}

function resolveInitialArrival(
  draftProjectId: string | null,
  urlProjectId: string | undefined,
  hasDeepLinkRef: boolean,
): {
  base: NewTaskDraft
  autoTake: PendingHostArrival | null
  claimedArrival: PendingHostArrival | null
  pendingArrival: PendingHostArrival | null
  discardArrival: PendingHostArrival | null
} {
  const activeHostId = getActiveHostId()
  const handoff = activeHostId !== null && urlProjectId !== undefined
    ? peekHostDraftHandoff(activeHostId, urlProjectId)
    : null
  if (!handoff || activeHostId === null || urlProjectId === undefined) {
    return { base: readDraft(draftProjectId), autoTake: null, claimedArrival: null, pendingArrival: null, discardArrival: null }
  }
  const arrival: PendingHostArrival = { hostId: activeHostId, projectId: urlProjectId, handoff }
  if (hasDeepLinkRef) {
    return { base: readDraft(draftProjectId), autoTake: null, claimedArrival: null, pendingArrival: null, discardArrival: arrival }
  }
  if (isHostDraftHandoffClaimed(arrival.hostId, arrival.projectId)) {
    return { base: readDraft(draftProjectId), autoTake: null, claimedArrival: arrival, pendingArrival: null, discardArrival: null }
  }
  const stored = readFreshDraft(draftProjectId)
  if (stored.text.trim() === '') {
    return { base: applyArrivalMode(stored, handoff, 'replace'), autoTake: arrival, claimedArrival: null, pendingArrival: null, discardArrival: null }
  }
  return { base: stored, autoTake: null, claimedArrival: null, pendingArrival: arrival, discardArrival: null }
}

function applyDeepLinkOverlay(
  base: NewTaskDraft,
  deepLink: NewTaskParams,
  linkedRunner?: Runner,
): NewTaskDraft {
  const runner = deepLink.runner ?? linkedRunner
  return {
    ...base,
    ...(runner !== undefined ? linkedRunnerPatch(runner, deepLink.account, base.runner) : {}),
    ...(deepLink.ref !== '' ? { text: deepLink.ref } : {}),
    ...(deepLink.skill !== ''
      ? { source: { source: 'skill', ref: deepLink.skill, ...(deepLink.skillPath !== undefined ? { path: deepLink.skillPath } : {}) } as TaskSource }
      : {}),
  }
}

function initialDraft(
  draftProjectId: string | null,
  urlProjectId: string | undefined,
  deepLink: NewTaskParams,
): {
  draft: NewTaskDraft
  autoTake: PendingHostArrival | null
  claimedArrival: PendingHostArrival | null
  pendingArrival: PendingHostArrival | null
  discardArrival: PendingHostArrival | null
} {
  const { base, autoTake, claimedArrival, pendingArrival, discardArrival } = resolveInitialArrival(
    draftProjectId,
    urlProjectId,
    deepLink.ref !== '',
  )
  return {
    draft: applyDeepLinkOverlay(base, deepLink),
    autoTake,
    claimedArrival,
    pendingArrival,
    discardArrival,
  }
}

/** The draft survives navigation (module store); explicit deep-link params beat it — a
 *  pasted `/new?skill=&ref=` link states intent, a leftover draft only remembers it.
 *  `linkedRunner` is the link's runner once the runners list names it: when the list answers
 *  after mount, the runner applies then. The runner pickers stay disabled until that answer. */
export function useNewTaskDraft(
  draftProjectId: string | null,
  deepLink: NewTaskParams,
  linkedRunner?: Runner,
  urlProjectId?: string,
) {
  const [{ draft: initial, autoTake, claimedArrival, pendingArrival: initialArrival, discardArrival }] = useState(() =>
    initialDraft(draftProjectId, urlProjectId, deepLink),
  )
  const [draft, setDraft] = useState<NewTaskDraft>(initial)
  const [pendingArrival, setPendingArrival] = useState<PendingHostArrival | null>(initialArrival)
  const [arrivalError, setArrivalError] = useState<string | null>(null)
  const [submittingDraft, setSubmittingDraft] = useState(false)
  const currentDraft = useRef(draft)
  const autoTakeDone = useRef(false)
  const unpersistedArrival = useRef<PendingHostArrival | null>(claimedArrival)
  const clearArrivalError = useCallback(() => setArrivalError(null), [])

  useEffect(() => {
    clearForeignHostDraftHandoffs(getActiveHostId(), urlProjectId)
    discardStaleArrival(discardArrival)
    if (autoTake !== null) {
      if (autoTakeDone.current) return
      writeDraft(currentDraft.current, draftProjectId)
      if (draftStored(draftProjectId)) {
        autoTakeDone.current = true
        unpersistedArrival.current = null
        finalizeHandoff(autoTake)
        setArrivalError(null)
      } else {
        markHostDraftHandoffClaimed(autoTake.hostId, autoTake.projectId)
        unpersistedArrival.current = autoTake
        setArrivalError(ARRIVAL_STORAGE_ERROR)
      }
      return
    }
    if (initialArrival === null) {
      // Claim this mounted draft even when its text matches the previous visit.
      if (unpersistedArrival.current) {
        writeDraft(currentDraft.current, draftProjectId)
        if (draftStored(draftProjectId)) {
          finalizeHandoff(unpersistedArrival.current)
          unpersistedArrival.current = null
          autoTakeDone.current = true
          setArrivalError(null)
        }
      } else {
        claimMountedDraft(currentDraft.current, draftProjectId, (base) =>
          applyDeepLinkOverlay(base, deepLink, appliedLinkedRunner.current))
      }
    }
  }, [autoTake, deepLink, discardArrival, draftProjectId, initialArrival, urlProjectId])

  const submissionPending = useRef(false)
  const userEdited = useRef(false)
  const appliedLinkedRunner = useRef<Runner | undefined>(undefined)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => {
    if (autoTake !== null || initialArrival !== null) return
    return onDraftMigrated(draftProjectId, (migrated) => {
      if (!mounted.current || userEdited.current || submissionPending.current) return
      currentDraft.current = migrated
      setDraft(migrated)
    })
  }, [autoTake, draftProjectId, initialArrival])
  const update: DraftUpdate = (patch) => {
    if (!mounted.current || submissionPending.current) return
    userEdited.current = true
    const next = { ...currentDraft.current, ...patch }
    currentDraft.current = next
    // Dictation can edit and submit in one event. Persist before submit captures its revision.
    writeDraft(next, draftProjectId)
    if (unpersistedArrival.current && draftStored(draftProjectId)) {
      finalizeHandoff(unpersistedArrival.current)
      unpersistedArrival.current = null
      autoTakeDone.current = true
      setArrivalError(null)
    }
    setDraft(next)
  }
  const runnerPending = useRef(deepLink.runner === undefined)
  useEffect(() => {
    if (!runnerPending.current || linkedRunner === undefined) return
    runnerPending.current = false
    appliedLinkedRunner.current = linkedRunner
    if (!mounted.current || submissionPending.current) return
    const next = { ...currentDraft.current, ...linkedRunnerPatch(linkedRunner, deepLink.account, currentDraft.current.runner) }
    currentDraft.current = next
    if (userEdited.current) writeDraft(next, draftProjectId)
    else claimMountedDraft(next, draftProjectId, (base) => applyDeepLinkOverlay(base, deepLink, linkedRunner))
    setDraft(next)
    // Applies once when the runners list answers; does not count as a user edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [linkedRunner])
  // A suspended thread transition can return to this same mounted form. Clear it too.
  const clearStarted = (expectedRevision: number) => {
    if (draftRevision(draftProjectId) !== expectedRevision) return
    if (unpersistedArrival.current) {
      finalizeHandoff(unpersistedArrival.current)
      unpersistedArrival.current = null
      autoTakeDone.current = true
    }
    clearStartedDraft(draftProjectId, expectedRevision)
    const next = readDraft(draftProjectId)
    currentDraft.current = next
    if (mounted.current) setDraft(next)
  }
  const confirmArrival = useCallback((mode: HostDraftHandoffMode) => {
    if (!pendingArrival) return
    const fresh = readFreshDraft(draftProjectId)
    const next = applyArrivalMode(fresh, pendingArrival.handoff, mode)
    if (!persistDraft(next, draftProjectId)) {
      setPendingArrival(null)
      setArrivalError(ARRIVAL_STORAGE_ERROR)
      return
    }
    currentDraft.current = next
    setDraft(next)
    finalizeHandoff(pendingArrival)
    setPendingArrival(null)
    setArrivalError(null)
  }, [draftProjectId, pendingArrival])
  const cancelArrival = useCallback(() => {
    if (!pendingArrival) return
    const fallback = pendingArrival.handoff.rootUrlProjectId
      ? hostNewTaskHref(null, pendingArrival.handoff.rootUrlProjectId)
      : '/new'
    clearHostDraftHandoff(pendingArrival.hostId, pendingArrival.projectId)
    setPendingArrival(null)
    navigateBackToRoot(fallback)
  }, [pendingArrival])
  const onPendingChange = useCallback((pending: boolean) => {
    submissionPending.current = pending
    setSubmittingDraft(pending)
    if (pending) setArrivalError(null)
  }, [])
  return {
    draft,
    update,
    clearStarted,
    submissionPending,
    submittingDraft,
    onPendingChange,
    mounted,
    pendingArrival,
    arrivalError,
    clearArrivalError,
    confirmArrival,
    cancelArrival,
  }
}

/** The skill/workflow picker's catalog and the draft's resolved pick. */
export function useSourceSelection(draftSource: TaskSource | null, uiState: UiStateQuery, runner: Runner, account: string | null) {
  const workflows = useWorkflows()
  const skills = useRunnerSkills(runner, account)
  // Memoized so the picker gets a STABLE array identity across renders that don't actually
  // change the catalog or the usage stats (#408 — a raw `orderSkillsByUsage(...)` call here
  // would create a new array on EVERY render, including ones unrelated to skills/usage).
  const skillsData = skills.data
  const skillUsage = uiState.data?.skillUsage
  const skillList = useMemo(
    () => orderSkillsByUsage(skillsData ?? [], skillUsage),
    [skillsData, skillUsage],
  )
  const workflowList = workflows.data?.workflows ?? []
  const sourcesReady =
    workflows.data !== undefined && !uiState.isPending
  // The draft's pick alone — a fresh `/new` selects nothing (see `resolveSource` for what the
  // persisted `lastTask` preselection was load-bearing for, and why it is gone).
  const source = resolveSource(draftSource, skillList, workflowList, skills.unchecked)
  const selectedSkill: RunnerSkill | undefined = source?.source === 'skill'
    ? skillList.find((skill) => skill.id === source.ref && (source.path === undefined || skill.path === source.path))
    : undefined
  const selectedWorkflow = source === null
    ? workflowList.find((workflow) => workflow.name === QUICK_TASK)
    : source.source === 'workflow'
      ? workflowList.find((workflow) => workflow.name === source.ref)
      : undefined
  return { skillList, skillUsage, workflowList, sourcesReady, source, selectedSkill, selectedWorkflow, skillsSettled: !skills.isPending, listUnchecked: skills.unchecked, unchecked: skills.unchecked || (source?.source === 'skill' && !selectedSkill) }
}

/**
 * Prompt templates (#413 follow-up): the same list the GitHub hand-over composer reads. The
 * footer's icon trigger inserts one by hand at the caret, and a skill whose templates are
 * assigned to it applies them on selection — but only into a box the user has not typed in
 * (`resolveAutoApply`).
 */
export function usePromptTemplates(input: {
  uiState: UiStateQuery
  source: TaskSource | null
  sourcesReady: boolean
  draftText: string
  submissionPending: RefObject<boolean>
  update: DraftUpdate
}) {
  const { uiState, source, sourcesReady, draftText, submissionPending, update } = input
  const promptTemplates = uiState.data?.promptTemplates
  const templates = useMemo(
    () => normalizePromptTemplates(promptTemplates),
    [promptTemplates],
  )
  const autoText = autoApplyText(templates, source?.source === 'skill' ? [source.ref] : [])
  const draftTextRef = useRef(draftText)
  draftTextRef.current = draftText
  const autoAppliedRef = useRef('')
  useEffect(() => {
    // Wait for the pickers' data: before it lands `source` is still a provisional guess, and
    // auto-applying against it would flash text in for a skill the user may not end up on.
    if (!sourcesReady || submissionPending.current) return
    const resolved = resolveAutoApply(draftTextRef.current, autoAppliedRef.current, autoText)
    autoAppliedRef.current = resolved.applied
    if (resolved.text !== draftTextRef.current) update({ text: resolved.text })
    // `autoText` is a derived STRING — this fires when the assigned set changes, not every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoText, sourcesReady])
  return templates
}

/** Runner, model and effort: the effective picker values (rules in new-task-form.ts). */
export function useEngineSelection(draft: NewTaskDraft, config: ConfigQuery) {
  const providers = useProviderStatus()
  const registered = useRunners()
  const availability = useRunnerAvailability()
  const { runners, uninstalled, signedOut } = availability
  const defaultRunner = config.data?.defaultRunner
  const preferredRunner = defaultRunner ?? 'claude'
  const runner = runners.length > 0 ? resolveStartRunner(draft.runner, draft.agentProfile, preferredRunner, availability) : null
  // A stored default whose plugin did not load resolves to the runner the server runs instead. The
  // catalog waits for the runners list, so an unknown id is not sent to /models.
  const { runner: displayRunner, ready: displayReady } = useResolvedRunner(runner ?? preferredRunner)
  // The pickers read the provider status and the runners list: either one pending or failed
  // holds them the same way.
  const providerState = {
    isPending: providers.isPending || registered.isPending,
    isError: providers.isError || registered.isError,
  }
  const pickedAccount = availability.accountFor(displayRunner, draft.agentProfile)
    ?? availability.repoAccount?.[displayRunner]
  const providersReady = providers.isSuccess && runners.includes(displayRunner) && availability.readyOn(displayRunner, pickedAccount)
  // Plan first and the model catalog run on the runner the stored default resolves to. A stored
  // unknown id is not a registered account key, so both lookups use the resolved runner.
  const planner = planRunner(defaultRunner, runnerIds(registered.data))
  const planAccount = planner === undefined
    ? null
    : availability.accountFor(planner, runner === planner ? draft.agentProfile : null)
  const catalog = useRunnerModels(displayRunner, displayReady, pickedAccount)
  const modelsLocked = config.data?.modelsLocked === true
  const defaultModels = config.data?.defaultModels
  const models = runner === null
    ? []
    : modelsForRunner(runner, registered.data, catalog.data, [draft.model, defaultModels?.[runner]])
  const model = runner === null
    ? ''
    : resolveModel(modelsLocked ? null : draft.model, runner, registered.data, defaultModels, catalog.data)
  const effortOptions = effortOptionsForModel(model, catalog.data)
  const effort = modelsLocked ? '' : resolveEffort(draft.effort, effortOptions)
  return {
    providers: providerState,
    registered,
    runners,
    uninstalled,
    signedOut,
    defaultRunner,
    planAccount,
    runner,
    displayRunner,
    providersReady,
    catalog,
    modelsLocked,
    models,
    model,
    effortOptions,
    effort,
  }
}

/**
 * Agent accounts (spec 2026-07-29-agent-profiles). These are rows of the RUNNER pill rather than
 * a pill of their own — `claude · Default` / `claude · Klaudiusz` / `codex` — so what will run is
 * readable at a glance instead of assembled from two controls. An agent with a single login stays
 * a single row, which is why a host with no extra accounts sees the list it always saw.
 */
export function useAccountSelection(displayRunner: Runner, draftAgentProfile: string | null) {
  const profiles = useAgentProfiles()
  const { accounts: accountChoices, repoAccount, accountFor } = useRunnerAvailability()
  // A draft account belonging to ANOTHER runner is ignored rather than sent: switching runner must
  // not silently carry a foreign account along.
  return { accountChoices, repoAccount, accountsSettled: !profiles.isPending, agentProfile: accountFor(displayRunner, draftAgentProfile) }
}

/**
 * A cold /new load mounts the textarea disabled while provider status is checked. Restore
 * the route's autofocus contract once that check enables the form, but never steal focus if
 * the user already moved elsewhere while it was pending. The late focus keeps the scroll
 * position: a phone user who scrolled to Execution settings while the check ran stays there.
 */
export function useProviderReadyFocus(providersReady: boolean) {
  const providersWereReady = useRef(false)
  const initialFocus = useRef<Element | null | undefined>(undefined)
  useEffect(() => {
    if (initialFocus.current === undefined) initialFocus.current = document.activeElement
    const becameReady = providersReady && !providersWereReady.current
    providersWereReady.current = providersReady
    if (becameReady && (document.activeElement === document.body || document.activeElement === initialFocus.current)) {
      document
        .querySelector<HTMLTextAreaElement>('textarea[aria-label="Describe a task for the agent"]')
        ?.focus({ preventScroll: true })
    }
  }, [providersReady])
}

/**
 * Worktree and autonomy for this run. Plan-first forces autonomy OFF (and disables the
 * toggle): planning is inherently interactive, so the run must be able to hand the ball back.
 */
export function routeRunMode(input: {
  hasGit: boolean
  draft: NewTaskDraft
  selectedSkill: RunnerSkill | undefined
  workspaceConfig: WorkspaceConfigQuery
  source: TaskSource | null
}) {
  const defaults = input.workspaceConfig.data?.composerDefaults
  return resolveComposerRunMode({
    hasGit: input.hasGit,
    planFirst: input.draft.planFirst,
    explicitAutonomous: input.draft.autonomous,
    explicitWorktree: input.draft.worktree,
    configuredAutonomous: defaults?.autonomous ?? defaults?.inheritedAutonomous ?? 'source-dependent',
    configuredWorktree: defaults?.worktree ?? defaults?.inheritedWorktree ?? true,
    // Nothing picked runs the plain built-in workflow, and the 'source-dependent' autonomy
    // default keys off exactly that: skills default autonomous, everything else does not.
    source: input.source?.source ?? 'workflow',
  })
}

type OptionDescription = ReturnType<typeof useNewTaskOptions>['options'][number]
type Choice = PanelPluginChoice

/** A changed description revokes the previous choice until the user acts, even if it reverts. */
function reconcileChoices(values: Map<string, Choice>, options: OptionDescription[]) {
  const descriptions = new Map(options.map(option => [option.id, option]))
  let result = values
  for (const [id, choice] of values) {
    if (choice.state === 'review') continue
    const previous = choice.state === 'chosen' ? choice.description : undefined
    if (JSON.stringify(previous) === JSON.stringify(descriptions.get(id))) continue
    if (result === values) result = new Map(values)
    result.set(id, { state: 'review', label: choice.label, on: false })
  }
  return result
}

/** Choices belong to one composer, never the saved draft, a different host or another project. */
export function useComposerOptions(urlProjectId: string | undefined, planFirst: boolean, panelScope?: NewTaskPanelScope | null) {
  // Never retry an errored registry on mount — ProjectScopeRoute renders this route on projects.isError,
  // and retrying would flip projects back to pending, unmount NewTaskRoute, and loop.
  const projects = useProjects({ retryOnMount: false })
  const discovery = useNewTaskOptions(urlProjectId)
  const { hostId, projectId, options, ready, errored, failed, retry } = discovery
  const [selection, setSelection] = useState(() => {
    const storedOptions = panelScope ? readNewTaskPanel(panelScope).pluginOptions : {}
    const values = new Map<string, Choice>(Object.entries(storedOptions).map(([id, choice]) => [id, choice]))
    return { hostId, projectId, values }
  })
  const current = selection.hostId === hostId && selection.projectId === projectId
  const scoped = current ? selection.values : new Map<string, Choice>()
  const values = ready ? reconcileChoices(scoped, options) : scoped
  if (values !== selection.values) setSelection({ hostId, projectId, values })
  const choose = (id: string, description: OptionDescription | undefined, on: boolean) => {
    const choice: Choice = description
      ? { state: 'chosen', label: description.label, description, on }
      : { state: 'absent', label: values.get(id)?.label ?? id, on: false }
    const nextValues = new Map(values).set(id, choice)
    setSelection({ hostId, projectId, values: nextValues })
    if (panelScope) updateNewTaskPanel(panelScope, { pluginOptions: Object.fromEntries(nextValues) })
  }
  const changes = errored ? [] : [...values].filter(([, choice]) => choice.state === 'review')
    .map(([id, choice]) => ({ id, label: choice.label, next: options.find(option => option.id === id) }))
  const blocked = values.size > 0 && (errored || changes.length > 0)
  const rows = options.filter(option => values.get(option.id)?.state !== 'review').map(option => ({
    ...option,
    on: values.get(option.id)?.on ?? option.defaultValue,
    disabled: planFirst && option.disabledWhenPlanFirst === true,
    onChange: (on: boolean) => choose(option.id, option, on),
  }))
  const pluginOptions = () => {
    if (blocked || !discovery.confirmed()) {
      if (values.size) throw new Error(blocked ? 'Review your task options before starting.' : 'Checking your task options — try again in a second.')
      return {}
    }
    return Object.fromEntries(rows.filter(row => !row.disabled && (row.on || row.defaultValue)).map(row => [row.id, row.on]))
  }
  return { rows, pluginOptions, review: { blocked, changes, choose, failed, retry, planFirst },
    projectList: projects.data?.projects ?? [], bootProject: projects.data?.bootProject }
}

/**
 * The `/new?skill=&ref=` prefill: a link with a ref fills in the composer and shows one toast
 * once the pickers' data has loaded. It never starts a task.
 */
export function useNewTaskDeepLink(input: {
  deepLink: NewTaskParams
  search: URLSearchParams
  listUnchecked?: boolean
  sourcesReady: boolean
  skillList: readonly RunnerSkill[]
  update: DraftUpdate
}) {
  const navigate = useNavigate()
  const [pending, setPending] = useState(() => input.deepLink.ref !== '' || input.deepLink.skillPath !== undefined)
  useDeepLinkUrlCleanup(input.search, navigate)
  usePrefillNotice({ pending, setPending, deepLink: input.deepLink, sourcesReady: input.sourcesReady, listUnchecked: input.listUnchecked, skillList: input.skillList, update: input.update })
}

/**
 * The deep-link params are captured ONCE (the route's `useState`), because this cleans them out
 * of the URL, so a reload opens the saved draft instead of prefilling again. (The router's own
 * search, not window.location — MemoryRouter under test never touches the window.)
 */
function useDeepLinkUrlCleanup(search: URLSearchParams, navigate: Navigate) {
  const deepLinkUrlCleaned = useRef(false)
  useEffect(() => {
    if (deepLinkUrlCleaned.current) return
    deepLinkUrlCleaned.current = true
    if (search.toString() !== '') void navigate('/new', { replace: true })
    // mount-only: search is intentionally the initial URL, captured before the replace
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
}

/**
 * The prefill toast waits for the pickers' data: whether the skill exists decides the
 * wording. An unknown skill with a linked ref puts that intent into the text for quick-task.
 * Without a ref, the warning leaves the saved draft untouched.
 */
function usePrefillNotice(input: {
  pending: boolean
  setPending: (pending: boolean) => void
  listUnchecked?: boolean | undefined
  deepLink: NewTaskParams
  sourcesReady: boolean
  skillList: readonly RunnerSkill[]
  update: DraftUpdate
}) {
  const { pending, sourcesReady, deepLink } = input
  useEffect(() => {
    if (!pending || !sourcesReady) return
    input.setPending(false)
    const unknownSkill =
      !input.listUnchecked && deepLink.skill !== '' && !sourceExists({ source: 'skill', ref: deepLink.skill,
        ...(deepLink.skillPath !== undefined ? { path: deepLink.skillPath } : {}) }, input.skillList, [])
        ? deepLink.skill
        : ''
    if (unknownSkill !== '' && deepLink.ref !== '') {
      // `null` is the quick-task run, and needs no catalog lookup to say so.
      input.update({ text: unknownSkillPrefillText(deepLink.skill, deepLink.ref), source: null })
    }
    const { message, tone } = prefillToast(unknownSkill, deepLink.ref !== '')
    toast(message, { tone })
    // Focus the Start button so a bare Enter submits the reviewed form.
    document
      .querySelector<HTMLButtonElement>(
        '[data-slot="composer"] button[aria-label="Start task"], [data-slot="composer"] button[aria-label="Plan task"]',
      )
      ?.focus()
  }, [pending, sourcesReady]) // eslint-disable-line react-hooks/exhaustive-deps
}

/** The one sentence every "providers are not ready" surface on this route shows. */
export function providerUnavailableReason(providers: Pick<ProviderStatusQuery, 'isPending' | 'isError'>): string {
  if (providers.isPending) return 'Checking agent providers…'
  if (providers.isError) return 'Provider authentication could not be verified.'
  return 'Connect an agent provider before starting a task.'
}

/**
 * Remember what was actually run so the next visit preselects it (legacy `saveLastTaskSource`)
 * and float it to the top of the picker next time (recency sort) — fire-and-forget: a failed
 * write only costs the convenience.
 */
function recordStartedSource(source: TaskSource | null, uiState: UiStateQuery, queryClient: QueryClient) {
  void putUiState({
    // `null` when nothing was picked — an honest record of a plain run, and the value that
    // stops an older cockpit (which still preselects `lastTask`) restoring a stale skill.
    lastTask: source ? { source: source.source, ref: source.ref } : null,
    // Recency is a list of PICKS: a task that chose nothing did not pick quick-task, and
    // filling the list with the default would push real choices out of it.
    ...(source ? { recentSources: pushRecentSource(uiState.data?.recentSources, { source: source.source, ref: source.ref }) } : {}),
    // Frequency sort (#408): only a SKILL pick counts — the map is keyed by skill name, and a
    // workflow choice here doesn't select one directly. Gated on the CURRENT map being known:
    // the PUT merge is shallow, so bumping off an errored ui-state query (`sourcesReady` only
    // rules out `isPending`, not a failed fetch) would send a one-entry map and wipe every
    // accumulated count.
    ...(source?.source === 'skill' && uiState.data !== undefined
      ? { skillUsage: bumpSkillUsage(uiState.data.skillUsage, source.ref) }
      : {}),
  })
    .then(() => queryClient.invalidateQueries({ queryKey: queryKeys.uiState }))
    .catch(() => {})
}

/** Plan mode (#383 + spec 008) and the two ways this route starts a run. */
export function useNewTaskSubmit(input: {
  draft: NewTaskDraft
  draftProjectId: string | null
  engine: ReturnType<typeof useEngineSelection>
  agentProfile: string | null
  accountsSettled: boolean
  sourcesReady: boolean
  source: TaskSource | null
  runMode: { worktree: boolean; autonomous: boolean }
  pluginOptions: () => Record<string, boolean>
  uiState: UiStateQuery
  mounted: MountedRef
  clearStarted: (revision: number) => void
  panelScope?: NewTaskPanelScope | null
  onPanelStarted?: (created: Parameters<typeof startedRunPath>[0], images: AttachmentInput[]) => void
}) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const [localPlan, setLocalPlan] = useState<PendingPlan | null>(null)
  const plan = useSyncExternalStore(
    subscribeNewTaskPanel,
    () => input.panelScope ? readNewTaskPanel(input.panelScope).plan : localPlan,
    () => null,
  )
  const setPlan = (next: PendingPlan | null | ((current: PendingPlan | null) => PendingPlan | null)) => {
    const current = input.panelScope ? readNewTaskPanel(input.panelScope).plan : localPlan
    const resolved = typeof next === 'function' ? next(current) : next
    if (input.panelScope) updateNewTaskPanel(input.panelScope, { plan: resolved })
    else setLocalPlan(resolved)
  }
  const [planning, setPlanning] = useState(false)
  const [starting, setStarting] = useState(false)
  const { draft, draftProjectId, engine, mounted } = input
  const { providers, providersReady, runner } = engine
  const accessOptions = {
    archiveWhenDone: draft.archiveWhenDone,
    autoMergePr: draft.autoMergePr,
    allowWorkers: draft.allowWorkers,
    allowMessaging: draft.allowMessaging,
    wakeLimit: draft.wakeLimit,
  }

  const started = (created: Parameters<typeof startedRunPath>[0], submittedRevision: number, images: AttachmentInput[]) => {
    input.clearStarted(submittedRevision)
    void queryClient.invalidateQueries({ queryKey: queryKeys.runs.all })
    if (input.panelScope) input.onPanelStarted?.(created, images)
    else if (mounted.current) void navigate(startedRunPath(created))
  }

  const withPanelStart = async <T,>(operation: () => Promise<T>): Promise<T> => {
    if (!input.panelScope) return operation()
    if (!claimPanelStart(input.panelScope)) throw new Error('A task start is already in progress for this project.')
    updateNewTaskPanel(input.panelScope, { error: null })
    try {
      return await operation()
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      updateNewTaskPanel(input.panelScope, { error: message })
      if (!input.mounted.current) {
        toast(`Task “${input.draft.text.trim() || 'untitled'}” could not start: ${message}`, {
          tone: 'danger',
          action: { label: 'Open New task', onAction: () => { openNewTaskPanel(input.panelScope ? { projectId: input.panelScope.projectId } : {}) } },
        })
      }
      throw error
    } finally {
      finishPanelStart(input.panelScope)
    }
  }

  const submit = async (text: string, images: AttachmentInput[]) => {
    const submittedRevision = draftRevision(draftProjectId)
    await withPanelStart(async () => {
      if (!providersReady || runner === null) throw new Error(providerUnavailableReason(providers))
      if (!input.sourcesReady) throw new Error('Still loading workflows and skills — try again in a second.')
      if (draft.agentProfile && !input.accountsSettled) throw new Error('Still loading agent accounts — try again in a second.')
      if (draft.planFirst) {
        // Keep the original draft while planning so Discard returns to it unchanged.
        setPlanning(true)
        try {
          const planned = await postPlan(text, engine.planAccount)
          setPlan(pendingPlanOf(text, images, planned))
        } finally {
          setPlanning(false)
        }
        return
      }
      // Rejection restores the draft — nothing typed is lost to a race with the pickers.
      const created = await createRun(withPluginOptions(
        buildCreateRunBody({
          task: text,
          source: input.source,
          model: engine.model,
          modelsLocked: engine.modelsLocked,
          effort: engine.effort,
          runner,
          runnerExplicit: draft.runner !== null,
          agentProfile: input.agentProfile,
          defaultRunner: engine.defaultRunner,
          images,
          worktree: input.runMode.worktree,
          autonomous: input.runMode.autonomous,
          ...accessOptions,
        }),
        input.pluginOptions(),
      ))
      recordStartedSource(input.source, input.uiState, queryClient)
      started(created, submittedRevision, images)
    })
  }

  /** Start the reviewed plan. The same claim wrapper prevents duplicate starts. */
  const startPlanned = async () => {
    if (plan === null || plan.steps.length === 0 || starting || !providersReady || runner === null) return
    if (draft.agentProfile && !input.accountsSettled) return
    const submittedRevision = draftRevision(draftProjectId)
    setStarting(true)
    try {
      await withPanelStart(async () => {
        const created = await createRun(withPluginOptions(
          buildPlannedRunBody({
            task: plan.task,
            steps: plan.steps,
            agentProfile: input.agentProfile,
            model: engine.model,
            modelsLocked: engine.modelsLocked,
            effort: engine.effort,
            runner,
            runnerExplicit: draft.runner !== null,
            defaultRunner: engine.defaultRunner,
            images: plan.images,
            ...accessOptions,
          }),
          input.pluginOptions(),
        ))
        setPlan(null)
        started(created, submittedRevision, plan.images)
      })
    } catch (error) {
      if (input.mounted.current) toast(error instanceof Error ? error.message : String(error), { tone: 'danger' })
    } finally {
      setStarting(false)
    }
  }

  return { plan, setPlan, planning, starting, submit, startPlanned }
}
