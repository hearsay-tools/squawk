import type { RunnerSkill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'

import { createRun, postPlan, putUiState } from '@/api/client'
import { useRunnerAvailability } from '@/api/agent-accounts'
import { planRunner, runnerIds, useResolvedRunner, useRunners } from '@/api/runners'
import {
  useConfig,
  useProviderStatus,
  useRunnerModels,
  useRunnerSkills,
  useAgentProfiles,
  useUiState,
  useWorkflows,
  useWorkspaceConfig,
} from '@/api/queries'
import type { AttachmentInput, RepoResponse, Runner, WakeLimit, WorkflowDef } from '@open-mercato/cezar-api-client'
import { isRunListed } from '@/api/project-runs'
import { useOnHostRecover } from '@/api/host-connection'
import { mainQueryKeys } from '@/api/hosts'
import { hostScopedKey } from '@/api/query-keys'
import { useHostScope, useProjectScope, useQueryScope } from '@/api/project-scope-context'
import { toast } from '@/components/ui/toaster'
import {
  autoApplyText,
  normalizePromptTemplates,
  resolveAutoApply,
} from '@/lib/prompt-templates'
import { useNewTaskOptions } from '@/api/cockpit-new-task-options'
import { MAX_ATTACHMENTS, type PendingAttachment } from '@/components/composer/composer-attachments'
import { getActiveHostId, hostNewTaskHref, hostTaskHref } from '@/lib/host-context'
import { bumpSkillUsage, orderSkillsByUsage } from '@/lib/skills'
import {
  addNewTaskAttachment,
  clearSentAttachments,
  isNewTaskFormShown,
  newTaskContentKey,
  ownerState,
  readNewTaskContent,
  updateNewTaskContent,
  useNewTaskContent,
  type NewTaskContent,
  type OptionChoice as Choice,
  type OwnerState,
  type RunningRequest,
  type TaskOwner,
} from '@/lib/new-task-content'
import { useNewTaskPanelNavigation } from '@/lib/new-task-panel'
import { githubTaskRef } from '@/lib/github-task'
import { newTaskDraftId, type NewTaskItem } from '@/lib/new-task-item'
import { useNavigate } from '@/lib/project-router'

import { linkNotice } from './new-task-prefill'
import {
  claimMountedDraft,
  clearForeignHostDraftHandoffs,
  clearHostDraftHandoff,
  clearRootDraftIfUnchanged,
  resetCheckout,
  clearSentText,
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
  type TaskDestination,
} from './new-task-draft'
import {
  clearSentDraft,
  openFormDraft,
  taskText,
  writeFormDraft,
  type FormDraft,
} from './new-task-item-draft'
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
import { parseNewTaskParams, type NewTaskParams } from './new-task-params'
import { failureText, isUnconfirmed, runRequest } from './new-task-request'
import { buildPlannedRunBody, pendingPlanOf, type PendingPlan } from './new-task-plan'

/**
 * The state and side effects of the New task form (hearsay-tools/cezarion#1598), split out of
 * `NewTaskForm` one concern per hook. Each hook takes what it reads as explicit input, so
 * the form body shows the data flow from draft to submit in one place.
 */

/** `byUser` is false for a change that the page makes by itself. */
type DraftUpdate = (patch: Partial<NewTaskDraft>, byUser?: boolean) => void
type ProviderStatusQuery = ReturnType<typeof useProviderStatus>
type ConfigQuery = ReturnType<typeof useConfig>
type WorkspaceConfigQuery = ReturnType<typeof useWorkspaceConfig>
type UiStateQuery = ReturnType<typeof useUiState>
type MountedRef = RefObject<boolean>

/** What the user changed since the form opened. An answer that lands late must not undo it. */
interface UserEdits {
  text: boolean
  source: boolean
  /** The text changed after the last choice of a skill or workflow: its template must not come back. */
  textAfterSource: boolean
}

/** A picker with its own runner must not inherit a different draft identity. */
function linkedRunnerPatch(runner: Runner, account: string | undefined, stored: Runner | null): Partial<NewTaskDraft> {
  return { runner, agentProfile: account || null, ...(runner !== stored ? { model: null, effort: null } : {}) }
}

function withEdit(edits: UserEdits, patch: Partial<NewTaskDraft>): UserEdits {
  const text = patch.text !== undefined
  const source = patch.source !== undefined
  return {
    text: edits.text || text,
    source: edits.source || source,
    textAfterSource: text || (edits.textAfterSource && !source),
  }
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

/**
 * A link or a draft from another host that replaces the text starts another task: the files, the
 * plan and the plugin options of the earlier one must not go with it. A notice gives the files back.
 * A request of the earlier task goes on alone: it no longer owns the form, and its end gives a notice.
 */
function startAnotherTask(contentKey: string): void {
  const { attachments, task } = readNewTaskContent(contentKey)
  updateNewTaskContent(contentKey, { task: task + 1, attachments: [], plan: null, options: new Map(), error: null, running: null })
  if (attachments.length === 0) return
  offerFiles(contentKey, attachments, attachments.length === 1 ? 'The file of your earlier task was removed.' : `The ${attachments.length} files of your earlier task were removed.`)
}

function offerFiles(contentKey: string, files: readonly PendingAttachment[], message: string): void {
  // The press is a new choice: the files go to the task that is in the form then.
  toast(message, { action: { label: 'Add again', onAction: () => takeFiles({ key: contentKey, task: readNewTaskContent(contentKey).task }, files) } })
}

const NOT_ADDED: Record<OwnerState, string> = {
  open: `a task takes at most ${MAX_ATTACHMENTS} files`,
  requested: 'a request is on its way',
  reviewing: 'a plan is under review',
  replaced: 'your task was already sent or replaced',
}

const fileHolds = new Map<string, { holders: Set<symbol>; waiting: Array<() => void> }>()

/** Files for this content wait until its last holder releases it. Then they come in, in their order,
 *  by the rules of `takeFiles` at that time. */
export function holdFiles(contentKey: string): () => void {
  const hold = fileHolds.get(contentKey) ?? { holders: new Set(), waiting: [] }
  const holder = Symbol(contentKey)
  hold.holders.add(holder)
  fileHolds.set(contentKey, hold)
  return () => {
    if (!hold.holders.delete(holder) || hold.holders.size > 0) return
    fileHolds.delete(contentKey)
    for (const take of hold.waiting) take()
  }
}

/** Files enter only the form of their own task, while it can change. Otherwise the notice keeps them. */
export function takeFiles(owner: TaskOwner, files: readonly PendingAttachment[]): void {
  const hold = fileHolds.get(owner.key)
  if (hold !== undefined) {
    hold.waiting.push(() => takeFiles(owner, files))
    return
  }
  const state = ownerState(owner)
  const left = state === 'open' ? files.filter((file) => !addNewTaskAttachment(owner.key, file)) : files
  if (left.length === 0) return
  offerFiles(owner.key, left, `${left.map(({ name }) => `“${name}”`).join(', ')} ${left.length === 1 ? 'was' : 'were'} not added: ${NOT_ADDED[state]}.`)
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

/** An account name or skill path on one host need not mean the same thing on another. */
function applyDeepLinkOverlay(
  base: NewTaskDraft,
  deepLink: NewTaskParams,
  linkedRunner?: Runner,
): NewTaskDraft {
  const runner = deepLink.runner ?? linkedRunner
  return {
    ...base,
    ...(hasLink(deepLink) && base.destination ? resetCheckout(null) : {}),
    ...(runner !== undefined ? linkedRunnerPatch(runner, deepLink.account, base.runner) : {}),
    ...(deepLink.ref !== '' ? { text: deepLink.ref } : {}),
    ...(deepLink.skill !== ''
      ? { source: { source: 'skill', ref: deepLink.skill, ...(deepLink.skillPath !== undefined ? { path: deepLink.skillPath } : {}) } as TaskSource }
      : {}),
  }
}

function initialDraft(
  form: FormDraft,
  urlProjectId: string | undefined,
  deepLink: NewTaskParams,
): {
  draft: NewTaskDraft
  autoTake: PendingHostArrival | null
  claimedArrival: PendingHostArrival | null
  pendingArrival: PendingHostArrival | null
  discardArrival: PendingHostArrival | null
} {
  // A draft from another host is a general one.
  if (form.item !== null) return { draft: openFormDraft(form), autoTake: null, claimedArrival: null, pendingArrival: null, discardArrival: null }
  const { base, autoTake, claimedArrival, pendingArrival, discardArrival } = resolveInitialArrival(
    form.id,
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

const hasLink = ({ ref, skill, runner, account }: NewTaskParams) => ref !== '' || skill !== '' || runner !== undefined || account !== undefined

/** The draft survives navigation (module store); explicit deep-link params beat it — a
 *  pasted `/new?skill=&ref=` link states intent, a leftover draft only remembers it.
 *  `linkedRunner` is the link's runner once the runners list names it: when the list answers
 *  after mount, the runner applies then. The runner pickers stay disabled until that answer. */
export function useNewTaskDraft(
  form: FormDraft & { contentKey: string },
  deepLink: NewTaskParams,
  linkedRunner: Runner | undefined,
  urlProjectId: string | undefined,
  /** The request that is on its way for this draft, from this form or an earlier one. */
  { running, emptied }: NewTaskContent,
  replacingOpenForm: boolean,
  first?: TaskDestination,
) {
  const { id: draftProjectId, item, contentKey } = form
  const [{ draft: initial, autoTake, claimedArrival, pendingArrival: initialArrival, discardArrival }] = useState(() =>
    initialDraft(form, urlProjectId, deepLink),
  )
  const [draft, setDraft] = useState<NewTaskDraft>(() => first && !initial.destination ? { ...initial, destination: first } : initial)
  const [pendingArrival, setPendingArrival] = useState<PendingHostArrival | null>(initialArrival)
  const [arrivalError, setArrivalError] = useState<string | null>(null)
  const [submittingDraft, setSubmittingDraft] = useState(false)
  const currentDraft = useRef(draft)
  const autoTakeDone = useRef(false)
  const runningOnMount = useRef(running !== null)
  const unpersistedArrival = useRef<PendingHostArrival | null>(claimedArrival)
  const submissionPending = useRef(false)
  if (running !== null) submissionPending.current = true
  const clearArrivalError = useCallback(() => setArrivalError(null), [])

  // Before the other effects: the text of the link belongs to no request that is on its way.
  useLayoutEffect(() => {
    if (deepLink.ref !== '') {
      startAnotherTask(contentKey)
      submissionPending.current = false
      runningOnMount.current = false
    } else if (deepLink.skill !== '') {
      // The text stays, and its files with it. The link hides behind no earlier plan.
      const { error } = readNewTaskContent(contentKey)
      updateNewTaskContent(contentKey, { plan: null, error: replacingOpenForm && error?.unconfirmed ? error : null })
    }
  }, [contentKey, deepLink, replacingOpenForm])

  useEffect(() => {
    clearForeignHostDraftHandoffs(getActiveHostId(), urlProjectId)
    discardStaleArrival(discardArrival)
    // The draft of an item is stored when the user changes it. Its request locks it by its content.
    if (item !== null) return
    if (autoTake !== null) {
      if (autoTakeDone.current) return
      startAnotherTask(contentKey)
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
      // A start on its way clears this draft when it is answered: a claim would keep the sent text.
      const awaitsStart = runningOnMount.current && !hasLink(deepLink)
      // Claim this mounted draft even when its text matches the previous visit.
      if (awaitsStart) return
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
  }, [autoTake, contentKey, deepLink, discardArrival, draftProjectId, initialArrival, item, urlProjectId])

  const userEdited = useRef(false)
  const edits = useRef<UserEdits>({ text: false, source: false, textAfterSource: false })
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
  const readAgain = useCallback(() => {
    currentDraft.current = openFormDraft(form)
    setDraft(currentDraft.current)
  }, [form])
  useEffect(() => {
    if (running !== null) return
    submissionPending.current = false
    // An earlier form of this draft sent the request that ended: show what it left.
    if (runningOnMount.current) readAgain()
    runningOnMount.current = false
  }, [readAgain, running])
  const emptiedOnMount = useRef(emptied)
  useEffect(() => {
    if (emptied !== emptiedOnMount.current) readAgain()
  }, [emptied, readAgain])
  const update: DraftUpdate = (patch, byUser = true) => {
    if (!mounted.current || submissionPending.current) return
    userEdited.current = true
    if (byUser) edits.current = withEdit(edits.current, patch)
    if (patch.destination !== undefined) runnerPending.current = false
    const next = { ...currentDraft.current, ...patch }
    currentDraft.current = next
    // Dictation can edit and submit in one event. Persist before submit captures its revision.
    writeFormDraft(next, form, patch, byUser)
    if (unpersistedArrival.current && draftStored(draftProjectId)) {
      finalizeHandoff(unpersistedArrival.current)
      unpersistedArrival.current = null
      autoTakeDone.current = true
      setArrivalError(null)
    }
    setDraft(next)
  }
  // On a cold reload the host directory may arrive after the draft. Never replace a saved choice.
  useEffect(() => {
    if (!first || currentDraft.current.destination || submissionPending.current) return
    const next = { ...currentDraft.current, destination: first }
    currentDraft.current = next
    setDraft(next)
  }, [first])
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
    clearSentDraft(form, expectedRevision)
    const next = openFormDraft(form)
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
    edits.current = withEdit(edits.current, mode === 'replace' ? { text: next.text, source: next.source } : { text: next.text })
    currentDraft.current = next
    setDraft(next)
    // The appended text joins the task that is here, with its files.
    if (mode === 'replace') startAnotherTask(contentKey)
    else updateNewTaskContent(contentKey, { plan: null, error: null })
    finalizeHandoff(pendingArrival)
    setPendingArrival(null)
    setArrivalError(null)
  }, [contentKey, draftProjectId, pendingArrival])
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
    edits,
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
  // While the workflows load, a saved workflow is still what the form will run.
  const source = workflows.data === undefined && draftSource?.source === 'workflow'
    ? draftSource
    : resolveSource(draftSource, skillList, workflowList, skills.unchecked)
  const selectedSkill: RunnerSkill | undefined = source?.source === 'skill'
    ? skillList.find((skill) => skill.id === source.ref && (source.path === undefined || skill.path === source.path))
    : undefined
  const selectedWorkflow = source === null
    ? workflowList.find((workflow) => workflow.name === QUICK_TASK)
    : source.source === 'workflow'
      ? workflowList.find((workflow) => workflow.name === source.ref)
      : undefined
  return { skillList, skillUsage, workflowList, workflows, sourcesReady, source, selectedSkill, selectedWorkflow, skillsSettled: !skills.isPending, listUnchecked: skills.unchecked, unchecked: skills.unchecked || (source?.source === 'skill' && !selectedSkill) }
}

/**
 * Prompt templates (#413 follow-up). The
 * footer's icon trigger inserts one by hand at the caret, and a skill whose templates are
 * assigned to it applies them on selection — but only into a box the user has not typed in
 * (`resolveAutoApply`).
 */
export function usePromptTemplates(input: {
  uiState: UiStateQuery
  source: TaskSource | null
  sourcesReady: boolean
  draftText: string
  item: NewTaskItem | null
  submissionPending: RefObject<boolean>
  /** A pressed start waits (`useHeldStart`). A template that lands now applies only when that start is cancelled. */
  holding: boolean
  edits: RefObject<UserEdits>
  update: DraftUpdate
}) {
  const { uiState, source, sourcesReady, draftText, item, submissionPending, holding, edits, update } = input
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
    // An answer that lands late changes no text of the user. The next choice of a skill can.
    if (!sourcesReady || submissionPending.current || holding || edits.current.textAfterSource) return
    const resolved = resolveAutoApply(draftTextRef.current, autoAppliedRef.current, autoText, item ? githubTaskRef(item) : '')
    autoAppliedRef.current = resolved.applied
    if (resolved.text !== draftTextRef.current) update({ text: resolved.text }, false)
    // `autoText` is a derived STRING — this fires when the assigned set changes, not every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoText, sourcesReady, holding])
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
export function useProviderReadyFocus(providersReady: boolean, focusPrompt: (options: FocusOptions) => void) {
  const providersWereReady = useRef(false)
  const initialFocus = useRef<Element | null | undefined>(undefined)
  useEffect(() => {
    if (initialFocus.current === undefined) initialFocus.current = document.activeElement
    const becameReady = providersReady && !providersWereReady.current
    providersWereReady.current = providersReady
    if (becameReady && (document.activeElement === document.body || document.activeElement === initialFocus.current)) {
      focusPrompt({ preventScroll: true })
    }
  }, [providersReady, focusPrompt])
}

/** The Start button is disabled during its request, and the browser then drops the focus. Give it back
 *  when the request ends, so that the user can try again, and Escape still closes the panel. */
export function useFocusAfterRequest(running: NewTaskContent['running']) {
  const held = useRef<Element | null>(null)
  useLayoutEffect(() => {
    if (running !== null) {
      held.current = document.activeElement
      return
    }
    const element = held.current
    held.current = null
    if (element instanceof HTMLElement && element.isConnected && document.activeElement === document.body) element.focus({ preventScroll: true })
  }, [running])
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

/** The draft and the content that a form shows: of the host and project it is for, and of its item. */
export function useFormDraft(projectId: string | undefined, item: NewTaskItem | null = null): FormDraft & { contentKey: string } {
  const scope = useProjectScope().projectId
  const contentKey = newTaskContentKey(newTaskDraftId(projectId ?? scope, item))
  return useMemo(() => ({ id: newTaskDraftId(scope, item), projectId: scope, item, contentKey }), [scope, item, contentKey])
}

type OptionDescription = ReturnType<typeof useNewTaskOptions>['options'][number]

/** A changed description revokes the previous choice until the user acts, even if it reverts. */
function reconcileChoices(values: ReadonlyMap<string, Choice>, options: OptionDescription[]) {
  const descriptions = new Map(options.map(option => [option.id, option]))
  let result: Map<string, Choice> | null = null
  for (const [id, choice] of values) {
    if (choice.state === 'review') continue
    const previous = choice.state === 'chosen' ? choice.description : undefined
    if (JSON.stringify(previous) === JSON.stringify(descriptions.get(id))) continue
    result ??= new Map(values)
    result.set(id, { state: 'review', label: choice.label, on: false, was: choice })
  }
  return result ?? values
}

/** Choices belong to the content of one form, never to the saved draft. */
export function useComposerOptions(urlProjectId: string | undefined, planFirst: boolean, ownerKey?: string) {
  const contentKey = ownerKey ?? newTaskContentKey(urlProjectId ?? null)
  const discovery = useNewTaskOptions(urlProjectId)
  const { options, ready, errored, failed, retry } = discovery
  const chosen = useNewTaskContent(contentKey).options
  const values = ready ? reconcileChoices(chosen, options) : chosen
  useEffect(() => {
    if (values !== chosen) updateNewTaskContent(contentKey, { options: values })
  }, [chosen, contentKey, values])
  const choose = (id: string, description: OptionDescription | undefined, on: boolean) => {
    const choice: Choice = description
      ? { state: 'chosen', label: description.label, description, on }
      : { state: 'absent', label: values.get(id)?.label ?? id, on: false }
    updateNewTaskContent(contentKey, { options: new Map(values).set(id, choice) })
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
  const switchedOn = rows.filter(row => row.on && !row.disabled)
  return { rows, switchedOn, pluginOptions, review: { blocked, changes, choose, failed, retry, planFirst } }
}

async function copyEarlierText(text: string) {
  try {
    await navigator.clipboard.writeText(text)
    toast('Earlier text copied.')
  } catch {
    toast('Could not copy the earlier text.', { tone: 'danger' })
  }
}

/** A new query opens the form as a direct link would, even for the same query twice.
 * Keep that form through the redirect to the clean URL, including its pending skill lookup. */
export function usePageFormKey(id: FormDraft['id'], entry: string, search: URLSearchParams) {
  const [lastLink, setLastLink] = useState(entry)
  const key = search.size > 0 ? entry : lastLink
  useLayoutEffect(() => {
    if (key === lastLink) return
    setLastLink(key)
    // Before the new form claims the draft in its passive effect. Only the notice keeps the old text.
    const { ref } = parseNewTaskParams(search, undefined)
    const earlier = readDraft(id).text
    if (ref !== '' && earlier !== '' && earlier !== ref) {
      toast('The link replaced your draft text.', {
        action: { label: 'Copy earlier text', onAction: () => void copyEarlierText(earlier) },
      })
    }
  }, [id, key, lastLink, search])
  return { key, replacing: key !== lastLink }
}

/** Whether the user has used the form since it opened. The automatic focus of the prompt is no use. */
export function useFormUse() {
  const used = useRef(false)
  const use = useCallback(() => { used.current = true }, [])
  // A screen reader can click, and dictation of the system can type, without a pointer or a key.
  return { used, onUse: {
    onPointerDownCapture: use, onKeyDownCapture: use, onPasteCapture: use, onDropCapture: use, onClickCapture: use, onChangeCapture: use,
  } }
}

/** The user can work outside the form too, for example in a search field of the page. */
const isFocusOutside = () => document.activeElement !== document.body && !document.activeElement?.closest('[data-new-task-form]')

/**
 * The prefill toast waits for the pickers' data: whether the skill exists decides the
 * wording. An unknown skill with a linked ref puts that intent into the text for quick-task,
 * unless the user changed the text or chose a skill first.
 * Without a ref, the warning leaves the saved draft untouched.
 */
export function useNewTaskDeepLink(input: {
  listUnchecked?: boolean
  deepLink: NewTaskParams
  sourcesReady: boolean
  skillList: readonly RunnerSkill[]
  edits: RefObject<UserEdits>
  used: RefObject<boolean>
  update: DraftUpdate
}) {
  const { sourcesReady, deepLink } = input
  const pending = useRef(deepLink.ref !== '' || deepLink.skillPath !== undefined)
  useEffect(() => {
    if (!pending.current || !sourcesReady) return
    pending.current = false
    const unknown =
      !input.listUnchecked && deepLink.skill !== '' && !sourceExists({ source: 'skill', ref: deepLink.skill,
        ...(deepLink.skillPath !== undefined ? { path: deepLink.skillPath } : {}) }, input.skillList, [])
    const { patch, notice } = linkNotice(deepLink, unknown, input.edits.current)
    if (patch !== null) input.update(patch, false)
    if (notice !== null) toast(notice.message, { tone: notice.tone })
    // While the user works, the next Space or Enter would start the task.
    if (input.used.current || isFocusOutside()) return
    // Focus the Start button so a bare Enter submits the reviewed form.
    document
      .querySelector<HTMLButtonElement>(
        '[data-slot="composer"] button[aria-label="Start task"], [data-slot="composer"] button[aria-label="Plan task"]',
      )
      ?.focus()
  }, [deepLink, input, sourcesReady])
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
function recordStartedSource(source: TaskSource | null, uiState: UiStateQuery, queryClient: QueryClient, projectId: string, hostId?: string) {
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
  }, projectId, hostId)
    .then(() => queryClient.invalidateQueries({ queryKey: hostScopedKey(hostId, [projectId, 'ui-state']) }))
    .catch(() => {})
}

let submissionOrder = 0

/** What a request sent, and all that the form held then. */
interface SentTask {
  order: number
  owner: TaskOwner
  text: string
  images: AttachmentInput[]
  /** The list of files and the plan of the form. A change by the user makes a new one. */
  files: NewTaskContent['attachments']
  plan: PendingPlan | null
  /** The choices and the saved draft as text. A form that closes and opens again keeps both. */
  options: string
  draft: string
}

function sentTask({ contentKey, id }: { contentKey: string; id: string | null }, { text, images, plan }: Pick<SentTask, 'text' | 'images' | 'plan'>): SentTask {
  const { task, attachments, options } = readNewTaskContent(contentKey)
  return { order: ++submissionOrder, owner: { key: contentKey, task }, text, images, files: attachments, plan, options: userChoices(options), draft: JSON.stringify(readDraft(id)) }
}

/** What the user chose, also when the page took it back for a review. */
const userChoices = (options: NewTaskContent['options']) =>
  JSON.stringify([...options].map(([id, choice]) => [id, choice.state === 'review' ? choice.was : choice]))

/** Does the form still hold just what a request sent? Then its late answer may take that away. */
function holdsOnlySent({ id, item }: FormDraft, sent: SentTask): boolean {
  const state = ownerState(sent.owner)
  if (state === 'requested' || state === 'replaced') return false
  const { attachments, plan, options } = readNewTaskContent(sent.owner.key)
  const draft = readDraft(id)
  return JSON.stringify(draft) === sent.draft
    && taskText(item, draft.text).trim() === sent.text.trim()
    && userChoices(options) === sent.options
    && plan === sent.plan
    && attachments === sent.files
}

// Keep the order even after the list clears the link. An older response must not restore it.
const lastSuccessfulStart = new Map<string, number>()

/** Remember the new task until the list of tasks has it, or a read that began after the start shows that
 *  it is gone: archived, removed or on another host. From then on, the list decides. */
async function keepStartedTask(queryClient: QueryClient, projectId: string, sent: SentTask, runId: string): Promise<void> {
  const contentKey = sent.owner.key
  if (sent.order < (lastSuccessfulStart.get(contentKey) ?? 0)) return
  lastSuccessfulStart.set(contentKey, sent.order)
  const isLast = () => readNewTaskContent(contentKey).started?.runId === runId
  updateNewTaskContent(contentKey, { started: { runId, listed: false } })
  const listed = await isRunListed(queryClient, projectId, runId)
  if (isLast()) updateNewTaskContent(contentKey, { started: listed ? { runId, listed } : null })
}

/** Plan mode (open-mercato/cezar#383 + spec 008) and the two ways the form starts a run. */
export function useNewTaskSubmit(input: {
  form: FormDraft & { contentKey: string }
  /** The full page opens the thread. The panel closes and the page beside it stays. */
  surface: 'page' | 'panel'
  draft: NewTaskDraft
  engine: ReturnType<typeof useEngineSelection>
  agentProfile: string | null
  accountsSettled: boolean
  source: TaskSource | null
  runMode: { worktree: boolean; autonomous: boolean }
  pluginOptions: () => Record<string, boolean>
  uiState: UiStateQuery
  mounted: MountedRef
  clearStarted: (revision: number) => void
}) {
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const projectId = useQueryScope()
  const hostId = useHostScope()
  const panel = useNewTaskPanelNavigation()
  const { form, draft, engine, mounted } = input
  const { contentKey, id: draftId, item } = form
  const { plan, running, error } = useNewTaskContent(contentKey)
  const { providers, providersReady, runner } = engine
  const setPlan = (next: PendingPlan | null) => updateNewTaskContent(contentKey, { plan: next })
  const clearError = () => {
    if (readNewTaskContent(contentKey).error !== null) updateNewTaskContent(contentKey, { error: null })
  }
  useOnHostRecover(() => {
    // The host is back, but nobody knows yet if the task started.
    const { error } = readNewTaskContent(contentKey)
    if (error?.connection && !error.unconfirmed) clearError()
  })
  const accessOptions = {
    archiveWhenDone: draft.archiveWhenDone,
    autoMergePr: draft.autoMergePr,
    allowWorkers: draft.allowWorkers,
    allowMessaging: draft.allowMessaging,
    wakeLimit: draft.wakeLimit,
  }
  const owner = form.projectId ?? projectId
  const openForm = { label: 'Open New task', onAction: () => panel && input.surface === 'panel' ? panel.open(owner, item) : void navigate(hostNewTaskHref(null, owner)) }

  const started = (created: Parameters<typeof startedRunPath>[0], submittedRevision: number, sent: SentTask, late: boolean) => {
    void queryClient.invalidateQueries({ queryKey: hostScopedKey(hostId, [projectId, 'runs']) })
    if (hostId) void queryClient.invalidateQueries({ queryKey: mainQueryKeys.hostsRunsIndex })
    if (!hostId && item !== null) void keepStartedTask(queryClient, projectId, sent, created.id)
    const thread = startedRunPath(created)
    const onAction = () => hostId ? window.location.assign(hostTaskHref(hostId, projectId, created.id)) : void navigate(thread)
    const notice = () => toast(hostId ? `Task started on ${draft.destination?.hostLabel ?? hostId}` : 'Task started', { action: { label: 'Open task', onAction } })
    if (late) {
      // The user has the form back. The answer closes nothing and opens no page.
      if (holdsOnlySent(form, sent)) {
        clearSentDraft(form)
        const { task, emptied } = readNewTaskContent(contentKey)
        updateNewTaskContent(contentKey, { task: task + 1, attachments: [], plan: null, options: new Map(), emptied: emptied + 1 })
      }
      return notice()
    }
    if (sent.plan) setPlan(null)
    input.clearStarted(submittedRevision)
    if (item === null) clearSentText(draftId, sent.text)
    clearSentAttachments(contentKey, sent.images)
    updateNewTaskContent(contentKey, { task: readNewTaskContent(contentKey).task + 1, options: new Map() })
    if (!hostId && input.surface === 'page' && mounted.current) return void navigate(thread)
    if (input.surface === 'panel') panel?.close({ project: owner, item })
    notice()
  }

  /** The reason shows in the form. When no form shows, or the form is no longer that of the request,
   *  the notice names the task. */
  const refusedNotice = (kind: RunningRequest['kind'], task: string, error: unknown) => {
    const name = task.length > 60 ? `${task.slice(0, 60)}…` : task
    toast(`${isUnconfirmed(kind, error) ? '' : 'Not started: '}“${name}”. ${failureText(kind, error)}`, { tone: 'danger', ...(isNewTaskFormShown(contentKey) ? {} : { action: openForm }) })
  }

  // The original draft stays while planning, so Discard returns to it unchanged.
  const planned = (sent: SentTask, answer: Awaited<ReturnType<typeof postPlan>>, late: boolean) => {
    const wanted = () => readDraft(draftId).planFirst && readNewTaskContent(contentKey).plan === null
      && holdsOnlySent(form, sent)
    if (late && !wanted()) return
    setPlan(pendingPlanOf(sent.text, sent.images, answer))
    if (!isNewTaskFormShown(contentKey)) toast('The plan for your new task is ready.', { action: openForm })
  }

  const submit = async (typed: string, images: AttachmentInput[]) => {
    const text = taskText(item, typed)
    // From here the text of an item is the user's: a refusal or a reload must not lose it.
    if (item !== null) writeDraft(readDraft(draftId), draftId)
    const submittedRevision = draftRevision(draftId)
    if (!providersReady || runner === null) throw new Error(providerUnavailableReason(providers))
    const kind = draft.planFirst ? 'plan' : 'start'
    const sent = sentTask(form, { text, images, plan: null })
    const refusedLate = (error: unknown) => refusedNotice(kind, text, error)
    const start = () => createRun(withPluginOptions(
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
      ), projectId, hostId)
    try {
      await (kind === 'plan'
        ? runRequest(contentKey, kind, {
            send: () => postPlan(text, projectId, engine.planAccount, hostId),
            land: (answer, late) => planned(sent, answer, late),
            refusedLate,
          })
        : runRequest(contentKey, kind, {
            send: start,
            land: (created, late) => {
              recordStartedSource(input.source, input.uiState, queryClient, projectId, hostId)
              started(created, submittedRevision, sent, late)
            },
            refusedLate,
          }))
    } catch (error) {
      if (!isNewTaskFormShown(contentKey)) refusedNotice(kind, text, error)
      throw error
    }
  }

  /** ▶ Start on the reviewed plan: the (possibly edited) steps go INLINE, with the composer's
   *  current picker choices — legacy `startPlannedRun` semantics on the new surface. */
  const startPlanned = async () => {
    if (plan === null || plan.steps.length === 0 || running !== null || !providersReady || runner === null) return
    if (draft.agentProfile && !input.accountsSettled) return
    const submittedRevision = draftRevision(draftId)
    const sent = sentTask(form, { text: plan.task, images: plan.images, plan })
    try {
      await runRequest(contentKey, 'start', {
        send: () => createRun(withPluginOptions(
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
        ), projectId, hostId),
        land: (created, late) => started(created, submittedRevision, sent, late),
        refusedLate: (error) => refusedNotice('start', plan.task, error),
      })
    } catch (error) {
      if (isNewTaskFormShown(contentKey)) toast(failureText('start', error), { tone: 'danger' })
      else refusedNotice('start', plan.task, error)
    }
  }

  return { plan, setPlan, running, error, clearError, submit, startPlanned }
}

type AccountSelection = Pick<ReturnType<typeof useAccountSelection>, 'accountsSettled' | 'agentProfile' | 'repoAccount'>

/** Does the draft name an account while the accounts load? */
export const isAccountPending = (draft: NewTaskDraft, { accountsSettled }: AccountSelection): boolean =>
  Boolean(draft.agentProfile) && !accountsSettled

/** The account that will run: the one that the user chose, or else the default account of the project. A chosen account that is gone is not the default account, even when both have the same name. */
export const shownAccount = (draft: NewTaskDraft, { displayRunner }: Pick<ReturnType<typeof useEngineSelection>, 'displayRunner'>, accounts: AccountSelection) => {
  const chosen = isAccountPending(draft, accounts) ? draft.agentProfile : accounts.agentProfile
  return chosen === null ? { projectDefault: accounts.repoAccount?.[displayRunner] } : { chosen }
}

/** The access and the wake-up limit that the start gets. A default that the user's choice overrides is not in it. */
export const shownAccess = (draft: NewTaskDraft, { allowWorkers, allowMessaging }: { allowWorkers: boolean; allowMessaging: boolean }, inheritedWakeLimit: WakeLimit) =>
  [allowWorkers, allowMessaging, draft.wakeLimit ?? inheritedWakeLimit]

/** The saved base branch, and the delegation that the workflow brings. */
export const shownRunFacts = (repo: RepoResponse | undefined, workflow: Pick<WorkflowDef, 'spawnGrant'> | undefined) =>
  [repo?.baseBranch, workflow?.spawnGrant]

const FORM_CHANGED = 'Not started, because the form changed. Check it and start again.'

/**
 * A press of Start before the workflows, the saved settings or the chosen account have loaded
 * (hearsay-tools/squawk#6212). The start waits, and goes out once, when they are there. It goes out only
 * for the form that the user pressed Start on: any change, by the user or by an answer that lands,
 * cancels it. Closing the form or leaving its page does too.
 *
 * Call it after `useNewTaskDeepLink`, whose late notice can change the form, and before
 * `usePromptTemplates`, whose late template must not go with a start that nobody saw it in.
 */
export function useHeldStart(input: {
  cancelledByLink: boolean
  form: FormDraft & { contentKey: string }
  surface: 'page' | 'panel'
  planFirst: boolean
  sources: Pick<ReturnType<typeof useSourceSelection>, 'sourcesReady' | 'workflows'>
  /** The draft names an account, and the accounts have not loaded; or the form is locked for the project list. */
  accountPending: boolean
  providersReady: boolean
  unavailableReason: string
  /** What the form shows beside the draft: the choices that loaded settings can change. */
  shown: readonly unknown[]
  repo: RepoResponse | undefined
  submit: () => void
}) {
  const { form, sources: { workflows, sourcesReady } } = input
  const { contentKey } = form
  const panel = useNewTaskPanelNavigation()
  const [held, setHeld] = useState<{ sent: SentTask; shown: string; checkedOut: string | undefined } | null>(null)
  /** Why the last held start did not go out. It stays while the user types on, until the next press. */
  const [notice, setNotice] = useState<string | null>(input.cancelledByLink ? FORM_CHANGED : null)
  const ready = sourcesReady && !input.accountPending
  const shown = JSON.stringify(input.shown)
  // The default base, when no base branch is saved. Its first answer changes nothing that the user chose; another checkout does.
  const checkedOut = input.repo?.baseBranch ? undefined : input.repo?.info?.branch
  const cancel = (reason: string) => {
    setHeld(null)
    setNotice(reason)
  }
  useEffect(() => {
    if (held === null) return
    if (panel?.shows(input.surface, form.projectId, form.item) === false) return setHeld(null)
    if (!input.providersReady) return cancel(input.unavailableReason)
    if (!holdsOnlySent(form, held.sent) || shown !== held.shown) return cancel(FORM_CHANGED)
    if (checkedOut !== held.checkedOut) {
      if (held.checkedOut !== undefined) return cancel(FORM_CHANGED)
      setHeld({ ...held, checkedOut })
    }
    if (workflows.isError && workflows.data === undefined) {
      return cancel(`The workflows did not load, so nothing started. ${workflows.error.message}`)
    }
    if (!ready) return
    setHeld(null)
    input.submit()
  })
  const onSubmit = () => {
    updateNewTaskContent(contentKey, { error: null })
    setNotice(null)
    if (workflows.isError) void workflows.refetch()
    // Dictation can edit and submit in one event: the stored draft has the edit, this render does not.
    const text = taskText(form.item, readDraft(form.id).text)
    setHeld({ sent: sentTask(form, { text, images: [], plan: null }), shown, checkedOut })
  }
  const waiting = `${input.planFirst ? 'Planning' : 'Your task'} starts when the form has loaded. Change or close the form to cancel.`
  return {
    hold: ready ? undefined : { waiting: held === null ? null : waiting, onSubmit },
    holding: held !== null,
    notice,
    /** The user changed a setting that is saved outside the draft. */
    changed: () => { if (held !== null) cancel(FORM_CHANGED) },
    release: () => {
      setHeld(null)
      setNotice(null)
    },
  }
}
