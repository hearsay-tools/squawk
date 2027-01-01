import type { Runner } from '@open-mercato/cezar-api-client'
import { WAKE_LIMIT_DEFAULT, wakeLimitSchema, type WakeLimit } from '@open-mercato/cezar-api-client/contract/task-options'
import { resetNewTaskContent } from '@/lib/new-task-content'
import { hostScopedStorageKey, hostStorageKey, matchesHostStorageKey } from '@/lib/host-storage'
import type { DraftTaskSource as TaskSource } from './new-task-form'

/**
 * The new-task draft store (spec: "Queued form state survives navigation (draft store)").
 *
 * localStorage-backed so the form is refresh-resilient: stepping away to check a thread — or
 * accidentally reloading the tab — loses nothing. Nulls mean "the user has not chosen" — the
 * form falls back to persisted/last-used/default values, so an untouched draft never shadows a
 * fresher `lastTask` from the server. Images are deliberately NOT persisted (multi-MB base64
 * would blow the ~5 MB localStorage quota); everything the pickers hold is.
 *
 * Every entry point takes the id of the draft (`newTaskDraftId`): the project, or an issue or a pull
 * request in it — see `storageKey` below for what scopes what.
 */
/** A checkout selected in this draft, never inferred again from directory order. */
export interface TaskDestination {
  hostId: string | null
  hostLabel: string
  projectId: string
  name: string
  repoIdentity: string | null
}

export function resetCheckout(destination: TaskDestination | null) {
  return { destination, agentProfile: null, runner: null, model: null, effort: null, source: null }
}

function isDestination(value: unknown): value is TaskDestination {
  if (!value || typeof value !== 'object') return false
  const { hostId, hostLabel, projectId, name, repoIdentity } = value as Partial<TaskDestination>
  return (hostId === null || typeof hostId === 'string') && typeof hostLabel === 'string'
    && typeof projectId === 'string' && typeof name === 'string'
    && (repoIdentity === null || typeof repoIdentity === 'string')
}

export interface NewTaskDraft {
  destination?: TaskDestination | null
  text: string
  source: TaskSource | null
  runner: Runner | null
  /** Per-task agent account (spec 2026-07-29-agent-profiles). `null` = follow the project's own
   *  selection, which is what every draft that never touched the control means. Sticky like the
   *  other pickers — which login a repo's work runs under is a way of working, not a whim. */
  agentProfile: string | null
  model: string | null
  /** Reasoning-effort pin (#45). `null` = never chosen (auto / harness default). Sticky like model. */
  effort: string | null
  /** The `Start | Plan first` toggle (#383). Sticky like the pickers: plan-first is a way of
   *  working, not a per-task whim — it survives navigation with the rest of the draft. */
  planFirst: boolean
  /** Worktree opt-out (#worktree-toggle): false runs in the repo working tree. null → the
   *  remembered `lastWorktree` / default (isolated worktree). */
  worktree: boolean | null
  /** Explicit autonomous choice, retained across navigation and successful launches.
   *  null → workspace/env policy (skills default on).
   *  Plan-first overrides every choice. See resolveComposerRunMode. */
  autonomous: boolean | null
  archiveWhenDone: boolean
  autoMergePr: boolean
  /** Task access (hearsay-tools/cezarion#2784): null follows the project default. */
  allowWorkers: boolean | null
  allowMessaging: boolean | null
  /** Timer wake-up limit (hearsay-tools/squawk#188): null follows the workflow or project. */
  wakeLimit: WakeLimit | null
}

/** Plan-first runs execute inline steps with no named workflow, so they inherit project defaults. */
export function workflowForComposerRun<T>(planFirst: boolean, selectedWorkflow: T | undefined): T | undefined {
  return planFirst ? undefined : selectedWorkflow
}

/** Resolve effective task-access toggles from explicit draft overrides, selected workflow defaults, and project config defaults. */
export function resolveComposerTaskAccess(
  draft: Pick<NewTaskDraft, 'allowWorkers' | 'allowMessaging'>,
  config?: { effectiveAllowWorkers?: boolean | undefined; effectiveAllowMessaging?: boolean | undefined } | null,
  workflow?: { allowWorkers?: boolean | undefined; allowMessaging?: boolean | undefined } | null,
): {
  allowWorkers: boolean
  allowMessaging: boolean
  defaultAllowWorkers: boolean
  defaultAllowMessaging: boolean
} {
  const defaultAllowWorkers = workflow?.allowWorkers ?? config?.effectiveAllowWorkers ?? true
  const defaultAllowMessaging = workflow?.allowMessaging ?? config?.effectiveAllowMessaging ?? true
  return {
    allowWorkers: draft.allowWorkers ?? defaultAllowWorkers,
    allowMessaging: draft.allowMessaging ?? defaultAllowMessaging,
    defaultAllowWorkers,
    defaultAllowMessaging,
  }
}

/** The wake-up limit a start gets when the draft inherits. */
export function resolveComposerWakeLimit(
  config?: { wakeLimit?: WakeLimit | null | undefined } | null,
  workflow?: { wakeLimit?: WakeLimit | undefined } | null,
): WakeLimit {
  return workflow?.wakeLimit ?? config?.wakeLimit ?? WAKE_LIMIT_DEFAULT
}

export interface ComposerRunModeInput {
  hasGit: boolean
  planFirst: boolean
  explicitAutonomous: boolean | null
  explicitWorktree: boolean | null
  configuredAutonomous: boolean | 'source-dependent'
  configuredWorktree: boolean
  source: TaskSource['source']
}

/** Resolve run-mode values once, in precedence order: hard constraints, explicit draft
 * choices, then the configured (or source-dependent)
 * default. Workflows can run in place when the user or workspace policy opts out. `configuredAutonomous`/
 * `configuredWorktree` carry the workspace run defaults; `'source-dependent'` autonomy means
 * skills default on and everything else off. */
export function resolveComposerRunMode(input: ComposerRunModeInput): {
  autonomous: boolean
  worktree: boolean
} {
  const autonomousFallback = input.configuredAutonomous === 'source-dependent'
    ? input.source === 'skill'
    : input.configuredAutonomous
  const autonomous = input.planFirst
    ? false
    : (input.explicitAutonomous ?? autonomousFallback)
  const worktree = !input.hasGit
    ? false
    : (input.explicitWorktree ?? input.configuredWorktree)
  return { autonomous, worktree }
}

/**
 * The `/new` exception note for "where will this run land?" (#793).
 *
 * Derived from the RESOLVED run mode, never assumed. The safe default (isolated worktree) stays
 * quiet because the Worktree switch in Execution settings already states it; only the two
 * non-default cases surface a note below Start so opting out of isolation or running without git
 * stays obvious even when Execution settings is collapsed.
 *
 * Takes the resolved `worktree` rather than the draft so it cannot disagree with the switch:
 * `resolveComposerRunMode` already folds in the explicit opt-out and the workspace default.
 * `hasGit` distinguishes "opted out" (warning) from "no git repo here" (explanation).
 */
export function composerRunModeNote(input: { worktree: boolean; hasGit: boolean }): string | null {
  if (input.worktree) return null
  if (input.hasGit) return 'Runs in the repo working tree — your checkout is modified directly.'
  return 'Runs in place — no git repository detected, so there is no worktree to isolate in.'
}

const EMPTY: NewTaskDraft = {
  text: '',
  source: null,
  runner: null,
  agentProfile: null,
  model: null,
  effort: null,
  planFirst: false,
  worktree: null,
  autonomous: null,
  archiveWhenDone: false,
  autoMergePr: false,
  allowWorkers: null,
  allowMessaging: null,
  wakeLimit: null,
}

const STORAGE_KEY = 'cez-new-task-draft'
const HANDOFF_STORAGE_KEY = 'cez-new-task-handoff'
const DRAFT_VERSION = 2

function serializeDraft(draft: NewTaskDraft): string {
  return JSON.stringify({ ...draft, draftVersion: DRAFT_VERSION })
}

const EMPTY_SERIALIZED = serializeDraft(EMPTY)
const isEmptyDraft = (draft: NewTaskDraft): boolean => serializeDraft(draft) === EMPTY_SERIALIZED

function normalizeAccessOverride(value: unknown, versioned: boolean): boolean | null {
  if (typeof value !== 'boolean') return null
  // Pre-v2 drafts stored `true` by default even when untouched; migrate legacy `true` to inherit (`null`)
  // while keeping explicit `false` opt-outs.
  return !versioned && value === true ? null : value
}

export type HostDraftHandoffMode = 'replace' | 'append'

export interface HostDraftHandoff {
  text: string
  /** Root composer's draft storage scope (`null` when unmounted, else project id). */
  rootProjectId: string | null
  /** Root composer's URL project id so Cancel on the host can fall back when history is empty. */
  rootUrlProjectId: string | null
}

const claimedInMemoryHandoffs = new Set<string>()

function handoffStorageKey(hostId: string, projectId: string): string {
  return hostScopedStorageKey(hostId, `${HANDOFF_STORAGE_KEY}:${projectId}`)
}

/** Remember that this tab already loaded an unpersisted handoff into memory so in-tab remounts keep later edits. */
export function markHostDraftHandoffClaimed(hostId: string, projectId: string): void {
  claimedInMemoryHandoffs.add(handoffStorageKey(hostId, projectId))
}

/** True when this tab already auto-took the pending handoff into its in-memory draft cache. */
export function isHostDraftHandoffClaimed(hostId: string, projectId: string): boolean {
  return claimedInMemoryHandoffs.has(handoffStorageKey(hostId, projectId))
}

function parseHandoff(raw: string | null): HostDraftHandoff | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object') return null
    if (typeof parsed.text !== 'string' || parsed.text.trim() === '') return null
    if (parsed.rootProjectId !== null && typeof parsed.rootProjectId !== 'string') return null
    if (parsed.rootUrlProjectId !== null && typeof parsed.rootUrlProjectId !== 'string') return null
    return {
      text: parsed.text,
      rootProjectId: parsed.rootProjectId,
      rootUrlProjectId: parsed.rootUrlProjectId,
    }
  } catch {
    return null
  }
}

/**
 * Remove every cross-host handoff in `sessionStorage` that is not targeted at
 * `(activeHostId, urlProjectId)`. Called on every composer mount so an unconsumed handoff
 * (e.g. after a dead host, unknown project, or Back) never applies later.
 */
export function clearForeignHostDraftHandoffs(
  activeHostId: string | null,
  urlProjectId: string | undefined,
): void {
  const keepKey = activeHostId !== null && urlProjectId !== undefined
    ? handoffStorageKey(activeHostId, urlProjectId)
    : null
  for (const key of claimedInMemoryHandoffs) {
    if (key !== keepKey) claimedInMemoryHandoffs.delete(key)
  }
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (key !== keepKey && matchesHostStorageKey(key, HANDOFF_STORAGE_KEY, true)) {
        sessionStorage.removeItem(key)
      }
    }
  } catch {
    // ignore when sessionStorage is unavailable
  }
}

/**
 * Write a one-shot cross-host draft handoff to `sessionStorage` and read it back to confirm
 * persistence. Returns `false` if storage throws or the read-back differs — the caller must then
 * keep the root draft, stay on the page, and surface an error in the composer.
 */
export function writeVerifiedHostDraftHandoff(
  hostId: string,
  projectId: string,
  handoff: HostDraftHandoff,
): boolean {
  clearForeignHostDraftHandoffs(hostId, projectId)
  const key = handoffStorageKey(hostId, projectId)
  claimedInMemoryHandoffs.delete(key)
  try {
    sessionStorage.setItem(key, JSON.stringify(handoff))
    const verified = parseHandoff(sessionStorage.getItem(key))
    if (
      verified !== null &&
      verified.text === handoff.text &&
      verified.rootProjectId === handoff.rootProjectId &&
      verified.rootUrlProjectId === handoff.rootUrlProjectId
    ) {
      return true
    }
    sessionStorage.removeItem(key)
    return false
  } catch {
    try {
      sessionStorage.removeItem(key)
    } catch {
      // ignore cleanup failure when storage is unavailable
    }
    return false
  }
}

/** Pure read of a pending cross-host handoff (StrictMode-safe; call `clearHostDraftHandoff` after durable save). */
export function peekHostDraftHandoff(hostId: string, projectId: string): HostDraftHandoff | null {
  try {
    return parseHandoff(sessionStorage.getItem(handoffStorageKey(hostId, projectId)))
  } catch {
    return null
  }
}

/** Remove a consumed or cancelled cross-host handoff from `sessionStorage`. */
export function clearHostDraftHandoff(hostId: string, projectId: string): void {
  const key = handoffStorageKey(hostId, projectId)
  claimedInMemoryHandoffs.delete(key)
  try {
    sessionStorage.removeItem(key)
  } catch {
    // ignore
  }
}

/**
 * Clear the root composer's draft text after the target host has durably stored it, and ONLY if
 * the root draft text still matches `movedText` (preserving concurrent edits and root's chosen
 * skill/workflow).
 */
export function clearRootDraftIfUnchanged(rootProjectId: string | null, movedText: string): void {
  const base = rootProjectId === null ? STORAGE_KEY : `${STORAGE_KEY}:${rootProjectId}`
  const key = hostScopedStorageKey(null, base)
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return
    const parsed = normalize(JSON.parse(raw))
    if (parsed.text !== movedText) return
    const cleared: NewTaskDraft = { ...parsed, text: '' }
    localStorage.setItem(key, serializeDraft(cleared))
    if (cache.has(key)) cache.set(key, cleared)
  } catch {
    // ignore storage failure; root draft stays intact rather than throwing on arrival
  }
}

/**
 * The per-project storage key (multi-project spec, "New task": `cez-new-task-draft:<projectId>`).
 *
 * Drafts are project state — a half-typed task for the shop frontend must not surface in the
 * Squawk composer when the project pill swaps scope — so each project gets its own key.
 *
 * `null` (the argument's default) keeps the bare `'cez-new-task-draft'` key only for unmounted
 * callers (`projectId === null`). Every routed project — including the boot project — mounts
 * with its real project id and stores its draft under `'cez-new-task-draft:<projectId>'`.
 */
function storageKey(projectId: string | null): string {
  const base = projectId === null ? STORAGE_KEY : `${STORAGE_KEY}:${projectId}`
  return hostStorageKey(base)
}

const migrationListeners = new Map<string, Set<(draft: NewTaskDraft) => void>>()
const deferredClaims = new Map<string, ((base: NewTaskDraft) => NewTaskDraft) | undefined>()

function flushDeferredClaims(skipKey?: string): void {
  const hostPrefix = `${storageKey(null)}:`
  for (const deferredKey of [...deferredClaims.keys()]) {
    if (!deferredKey.startsWith(hostPrefix)) continue
    deferredClaims.delete(deferredKey)
    if (deferredKey === skipKey) continue
    const pending = cache.get(deferredKey)
    if (!pending || isEmptyDraft(pending)) continue
    try {
      if (localStorage.getItem(deferredKey) === null) {
        localStorage.setItem(deferredKey, serializeDraft(pending))
        stored.set(deferredKey, true)
      }
    } catch {
      stored.set(deferredKey, false)
    }
  }
}

/** Subscribe to a late legacy boot-draft migration for `projectId` (registry-error recovery path). */
export function onDraftMigrated(
  projectId: string | null,
  listener: (draft: NewTaskDraft) => void,
): () => void {
  const key = storageKey(projectId)
  let listeners = migrationListeners.get(key)
  if (!listeners) {
    listeners = new Set()
    migrationListeners.set(key, listeners)
  }
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
    if (listeners.size === 0) migrationListeners.delete(key)
  }
}

/**
 * One-time upgrade migration: pre-scoping builds stored the boot project's draft under the bare
 * `cez-new-task-draft` key (and host-prefixed `cez-host:<hostId>:cez-new-task-draft`). Move it to
 * `cez-new-task-draft:<bootProjectId>` when the suffixed key does not exist yet so an upgrade
 * preserves in-progress prompts and picker choices without overwriting a newer suffixed draft.
 */
export function migrateLegacyBootDraft(bootProjectId: string | null | undefined): void {
  if (bootProjectId === undefined || bootProjectId === 'default') return
  if (bootProjectId === null) {
    flushDeferredClaims()
    return
  }
  const legacyKey = storageKey(null)
  const targetKey = storageKey(bootProjectId)
  try {
    const legacyRaw = localStorage.getItem(legacyKey)
    if (legacyRaw === null) {
      flushDeferredClaims()
      return
    }
    let migrated = false
    if (localStorage.getItem(targetKey) === null) {
      const overlay = deferredClaims.get(targetKey)
      const nextRaw = overlay ? serializeDraft(overlay(parseRawDraft(legacyRaw))) : legacyRaw
      localStorage.setItem(targetKey, nextRaw)
      deferredClaims.delete(targetKey)
      cache.delete(targetKey)
      revisions.set(targetKey, draftRevision(bootProjectId) + 1)
      stored.set(targetKey, true)
      migrated = true
    }
    localStorage.removeItem(legacyKey)
    cache.delete(legacyKey)
    flushDeferredClaims(migrated ? targetKey : undefined)
    if (migrated) {
      const listeners = migrationListeners.get(targetKey)
      if (listeners && listeners.size > 0) {
        const next = readDraft(bootProjectId)
        queueMicrotask(() => {
          for (const listener of [...listeners]) listener(next)
        })
      }
    }
  } catch {
    // Storage disabled or full: leave the legacy key intact.
  }
}

/** Coerce arbitrary parsed JSON back into a NewTaskDraft, defaulting anything malformed — the
 *  store must survive a hand-edited or older-shape localStorage value without throwing. */
function normalize(raw: unknown): NewTaskDraft {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {}
  const versionedAccess = typeof obj.draftVersion === 'number' && obj.draftVersion >= DRAFT_VERSION
  return {
    ...(isDestination(obj.destination) ? { destination: obj.destination } : {}),
    text: typeof obj.text === 'string' ? obj.text : '',
    source: isSource(obj.source) ? obj.source : null,
    runner: typeof obj.runner === 'string' ? (obj.runner as Runner) : null,
    agentProfile: typeof obj.agentProfile === 'string' ? obj.agentProfile : null,
    model: typeof obj.model === 'string' ? obj.model : null,
    effort: typeof obj.effort === 'string' ? obj.effort : null,
    planFirst: obj.planFirst === true,
    worktree: typeof obj.worktree === 'boolean' ? obj.worktree : null,
    autonomous: typeof obj.autonomous === 'boolean' ? obj.autonomous : null,
    archiveWhenDone: obj.archiveWhenDone === true,
    autoMergePr: obj.autoMergePr === true,
    allowWorkers: normalizeAccessOverride(obj.allowWorkers, versionedAccess),
    allowMessaging: normalizeAccessOverride(obj.allowMessaging, versionedAccess),
    wakeLimit: wakeLimitSchema.safeParse(obj.wakeLimit).data ?? null,
  }
}

function isSource(raw: unknown): raw is TaskSource {
  return (
    !!raw &&
    typeof raw === 'object' &&
    ((raw as TaskSource).source === 'skill' || (raw as TaskSource).source === 'workflow') &&
    typeof (raw as TaskSource).ref === 'string'
  )
}

// In-memory cache mirrors storage so reads stay synchronous and cheap; storage is the source of
// truth across reloads. Keyed by storage key, so one open cockpit holds every project's draft
// independently — swapping the pill back and forth never round-trips through a stale singleton.
const cache = new Map<string, NewTaskDraft>()
const revisions = new Map<string, number>()
const stored = new Map<string, boolean>()

/** A write (including a remount) invalidates cleanup from an older submission. */
export function draftRevision(projectId: string | null = null): number {
  return revisions.get(storageKey(projectId)) ?? 0
}

function parseRawDraft(raw: string): NewTaskDraft {
  try {
    return normalize(JSON.parse(raw))
  } catch {
    return { ...EMPTY } // private mode / bad JSON — start clean, still works this session
  }
}

function readDraftFromStorage(key: string): NewTaskDraft {
  try {
    const raw = localStorage.getItem(key)
    return raw ? parseRawDraft(raw) : { ...EMPTY }
  } catch {
    return { ...EMPTY } // private mode / bad JSON — start clean, still works this session
  }
}

export function readDraft(projectId: string | null = null): NewTaskDraft {
  const key = storageKey(projectId)
  const cached = cache.get(key)
  if (cached) return { ...cached }
  const draft = readDraftFromStorage(key)
  cache.set(key, draft)
  return { ...draft }
}

/** Read the live draft from `localStorage`, preserving unsaved in-memory edits when storage failed. */
export function readFreshDraft(projectId: string | null = null): NewTaskDraft {
  const key = storageKey(projectId)
  const cached = cache.get(key)
  if (cached && stored.get(key) === false) return { ...cached }
  const draft = readDraftFromStorage(key)
  cache.set(key, draft)
  return { ...draft }
}

function hasPendingLegacyDraft(projectId: string | null): boolean {
  if (!projectId || projectId === 'default') return false
  try {
    return localStorage.getItem(storageKey(null)) !== null
  } catch {
    return false
  }
}

/**
 * Claim the draft slot on composer mount so an older in-flight submission cannot clear it.
 * Avoid persisting a brand-new entry into `localStorage` when empty or while a legacy bare draft
 * is still waiting on boot identity (when `/projects` errored before `/health` answered) so late
 * migration can promote the legacy prompt before metadata-only deep-link params write the key.
 */
export function claimMountedDraft(
  next: NewTaskDraft,
  projectId: string | null = null,
  overlay?: (base: NewTaskDraft) => NewTaskDraft,
): void {
  const key = storageKey(projectId)
  if (isEmptyDraft(next) || hasPendingLegacyDraft(projectId)) {
    let hasStored = false
    try {
      hasStored = localStorage.getItem(key) !== null
    } catch {
      hasStored = false
    }
    if (!hasStored) {
      revisions.set(key, draftRevision(projectId) + 1)
      cache.set(key, { ...next })
      if (!isEmptyDraft(next)) {
        const previous = deferredClaims.get(key)
        deferredClaims.set(
          key,
          previous && overlay
            ? (base) => overlay(previous(base))
            : (overlay ?? previous),
        )
      }
      return
    }
  }
  writeDraft(next, projectId)
}

/** Did the last write not reach localStorage? Then the draft is in this page only. */
export function draftUnsaved(projectId: string | null = null): boolean {
  return stored.get(storageKey(projectId)) === false
}

/** Was this draft ever written, here or in another window? */
export function hasDraft(projectId: string | null): boolean {
  if (draftUnsaved(projectId)) return true
  try {
    return localStorage.getItem(storageKey(projectId)) !== null
  } catch {
    return false
  }
}

/** Show a draft that the user did not change yet. It leaves nothing in the storage. */
export function cacheDraft(next: NewTaskDraft, projectId: string | null): void {
  cache.set(storageKey(projectId), { ...next })
}

/** Remove a draft. */
export function dropDraft(projectId: string | null): void {
  const key = storageKey(projectId)
  revisions.set(key, draftRevision(projectId) + 1)
  cache.delete(key)
  stored.delete(key)
  try {
    localStorage.removeItem(key)
  } catch {
    // Storage disabled: there was only the cache.
  }
}

export function writeDraft(next: NewTaskDraft, projectId: string | null = null): void {
  const key = storageKey(projectId)
  deferredClaims.delete(key)
  revisions.set(key, draftRevision(projectId) + 1)
  cache.set(key, { ...next })
  try {
    localStorage.setItem(key, serializeDraft(next))
    stored.set(key, true)
  } catch {
    // Storage disabled/full — the in-memory cache still survives navigation this session.
    stored.set(key, false)
  }
}

/**
 * Attempt to persist `next` to `localStorage` without overwriting the in-memory cache on failure.
 * Returns `true` only when `localStorage.setItem` succeeded.
 */
export function persistDraft(next: NewTaskDraft, projectId: string | null = null): boolean {
  const key = storageKey(projectId)
  try {
    localStorage.setItem(key, serializeDraft(next))
  } catch {
    stored.set(key, false)
    return false
  }
  deferredClaims.delete(key)
  revisions.set(key, draftRevision(projectId) + 1)
  cache.set(key, { ...next })
  stored.set(key, true)
  return true
}

/** True when the last write of this draft reached localStorage, so a reload restores it. The
 *  reload-on-upgrade guard trusts the draft's text only then. */
export function draftStored(projectId: string | null = null): boolean {
  return stored.get(storageKey(projectId)) ?? false
}

/** After a successful submit: the text is spent AND the source resets to nothing.
 *
 *  The runner/model/plan-first pills stay — those are a way of working, and the next
 *  task usually runs the same way (legacy keeps its pills too). A SKILL is not: it is a
 *  decision about the task that just started, and carrying it into the next one is how a skill
 *  picked once ended up silently running every task after it. A fresh `/new` starts with no
 *  skill; picking one again is one click. */
export function clearStartedDraft(projectId: string | null = null, expectedRevision?: number): void {
  if (expectedRevision !== undefined && draftRevision(projectId) !== expectedRevision) return
  writeDraft({ ...readDraft(projectId), text: '', source: null }, projectId)
}

/** A link with only a skill changes the draft during its start: the skill stays, the sent text goes. */
export function clearSentText(projectId: string | null, sent: string): void {
  const draft = readDraft(projectId)
  if (draft.text.trim() === sent.trim()) writeDraft({ ...draft, text: '' }, projectId)
}

/** Test isolation — drop EVERY project's cache and stored draft, so the next read re-consults
 *  storage (a fresh page). */
export function resetDraft(): void {
  resetNewTaskContent()
  cache.clear()
  revisions.clear()
  stored.clear()
  migrationListeners.clear()
  deferredClaims.clear()
  claimedInMemoryHandoffs.clear()
  try {
    for (const key of Object.keys(localStorage)) {
      if (matchesHostStorageKey(key, STORAGE_KEY, true)) localStorage.removeItem(key)
    }
  } catch {
    // ignore
  }
  try {
    for (const key of Object.keys(sessionStorage)) {
      if (matchesHostStorageKey(key, HANDOFF_STORAGE_KEY, true)) sessionStorage.removeItem(key)
    }
  } catch {
    // ignore
  }
}
