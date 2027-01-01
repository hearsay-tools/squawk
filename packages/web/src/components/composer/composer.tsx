import type { RunnerSkill } from '@open-mercato/cezar-api-client/contract/runner-skills'
import { useQueryClient } from '@tanstack/react-query'
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
} from 'react'

import { runAddress } from '@/api/run-address'
import { ensureSquawkCode, putUiState } from '@/api/client'
import { isHostConnectionError, useOnHostRecover } from '@/api/host-connection'
import { useHostScope, useQueryScope } from '@/api/project-scope-context'
import { hostScopedKey } from '@/api/query-keys'
import { useRunnerSkills, useUiState } from '@/api/queries'
import type { AttachmentInput, Runner } from '@open-mercato/cezar-api-client'
import { toast } from '@/components/ui/toaster'
import { insertTemplate } from '@/lib/prompt-templates'
import { isEditableTarget } from '@/lib/use-command-shortcut'
import { bumpSkillUsage, filterSkills, fuzzyMatch, isProjectSkill } from '@/lib/skills'
import { isSubmitShortcut } from '@/lib/use-submit-shortcut'
import { useUnsentDraft } from '@/lib/version-reload'

import {
  fileToPendingAttachment,
  MAX_ATTACHMENTS,
  screenFiles,
  type PendingAttachment,
} from './composer-attachments'
import { filters, useMentions } from './task-mentions'
import { applyCompletion, detectTrigger, type TriggerState } from './composer-text'
import { ComposerRestContext, useComposerEngaged } from './composer-rest'
import { useDictation } from './dictation'
import {
  ComposerDictationButton,
  ComposerEditor,
  ComposerFeedback,
  ComposerFinishButton,
  ComposerFrame,
  ComposerMenuList,
  ComposerStopButton,
  ComposerSubmitRow,
} from './composer-parts'
import {
  composerAtRest,
  composerAttachmentReadError,
  composerCaret,
  composerDictationBlocked,
  composerDropFiles,
  composerEditsBlocked,
  composerErrorMessage,
  composerFeedbackShown,
  composerFinishLabel,
  composerFieldSizing,
  composerHasCompactFeedback,
  composerHasContent,
  composerLabelledStop,
  composerMergeTranscript,
  composerNextMenuIndex,
  composerPasteFiles,
  composerPrimaryFinish,
  composerPrimaryStop,
  composerReadOnly,
  composerRestoreText,
  composerRootClass,
  composerSendRefused,
  composerShowStop,
  composerStopRefused,
  composerSubmitLabel,
  composerWaiting,
  composerWidthChanged,
  HostReportedSubmitError,
  type ComposerMenuCandidate,
  type ComposerSubmitMode,
} from './composer-view'

/**
 * The SHARED composer (spec §"Task thread" composer + §"New task" composer intelligence —
 * one component, two hosts): auto-growing textarea, Enter-sends / Shift+Enter-newline /
 * ⌘↵+Ctrl+↵ (`isSubmitShortcut`), attachment attach/paste/drag-drop with the legacy 4×5MB caps
 * and thumbnail row (images) or named chips (PDF/TXT/MD, #950), `/` skills autocomplete (#380),
 * `@` file mentions behind a provider seam,
 * the Dictation mic (paseo pattern), and the Alt+A / Alt+C quick replies.
 *
 * Visual contract: docs/mockups/thread.html `.composer` — card, borderless textarea, footer
 * bar with paperclip · mic · spacer · gold send. The mic sits beside Attach on every composer and
 * in every run state, so the end edge holds only Stop, Finish and Send.
 */
export interface ComposerProps {
  /** Deliver the message. A rejection restores optimistic replies; retained task drafts show
   *  the error without assuming a timeout means creation failed. */
  onSubmit: (text: string, attachments: AttachmentInput[]) => Promise<unknown>
  /** Keep text and attachments visible until submission succeeds. */
  retainDraftUntilSuccess?: boolean
  /** Execution actions stay in the composer; keyboard submission never invokes Stop. */
  onStop?: (() => Promise<unknown>) | undefined
  stopOnEmpty?: boolean
  stopping?: boolean
  /**
   * Finish, as the gold primary on an EMPTY draft (#281). Passed only where the host has decided
   * the slot is free — `offersComposerFinish` — so this component never has to arbitrate between
   * Finish, Stop and Continue: whoever is handed the slot owns it. Typing anything hands it
   * straight back to Send, because a draft is an intent to say something, not to close the task.
   * Keyboard submission never invokes it, exactly as it never invokes Stop.
   */
  onFinish?: (() => Promise<unknown>) | undefined
  finishing?: boolean
  /**
   * The outline control beside the primary, for a host whose run offers no Stop (#281). Stop and
   * Archive partition the statuses — `cancel` is active, `archive` is not — so the slot holds one
   * or the other and is never contested. A node rather than a callback because the composer has
   * no business knowing what archiving is, the same seam `footerEnd` and `sessionControls` use.
   */
  secondaryAction?: ReactNode
  emptySubmitVariant?: 'primary' | 'outline' | undefined
  emptySubmitLabel?: string | undefined
  compactFeedback?: boolean
  /** Idle guidance occupies the already-reserved submission status space. */
  idleFeedback?: ReactNode
  /** Host-owned error shown inside the composer's alert slot when no submission error is active. */
  externalError?: string | null | undefined
  pendingLabel?: string
  failureHint?: string | undefined
  clearOnSuccess?: boolean
  onPendingChange?: (pending: boolean) => void
  /** A request that an earlier form of this draft sent is on its way: locked as for one of its own. */
  pending?: boolean
  /**
   * The host cannot take a message yet. A send goes to `onSubmit` here, and the host delivers it later
   * with `ComposerHandle.submit`. `waiting` is the status line of a send that waits: the button is
   * pending, and the draft can still change.
   */
  hold?: { waiting: string | null; onSubmit: () => void } | undefined
  /**
   * Controlled text (pass BOTH or neither): the /new host owns the draft so it survives
   * navigation (spec: "Queued form state survives navigation"). Every internal edit — typing,
   * completions, the optimistic clear, the on-error restore — flows through `onValueChange`.
   */
  value?: string
  onValueChange?: (text: string) => void
  /**
   * Controlled attachments (pass BOTH or neither), as `value` is for the text: the task thread
   * keeps them in the run's composer draft, so they outlive Session's mount. The host also holds
   * the reload on upgrade for them: the composer reports only attachments of its own.
   */
  attachments?: PendingAttachment[] | undefined
  onAttachmentsValueChange?: ((attachments: PendingAttachment[]) => void) | undefined
  /** The host takes every file when it is read, also when the composer sent its message or closed before that. */
  onAttachmentRead?: ((attachment: PendingAttachment) => void) | undefined
  /** The host stores the text itself (the /new draft writes localStorage), so unsent text alone
   *  does not hold back the reload on upgrade. Attachments and a dictation in progress still do. */
  draftPersisted?: boolean
  /** Focus the textarea on mount — the /new hero, where typing is the whole point of arriving. */
  autoFocus?: boolean
  /**
   * The task thread's phone composer (hearsay-tools/squawk#4583): while nobody uses it, it marks
   * itself `data-rest` and the host's phone CSS folds it to one row. Off: the full composer.
   */
  phoneRest?: boolean
  /**
   * Off: the composer refuses attachments (a host whose submit takes only text). No Attach
   * button; paste and drop stage no file. Default on.
   */
  allowAttachments?: boolean
  /**
   * Off: the composer draws no submit row at all (no Send, Stop, Finish, `secondaryAction` or
   * `footerEnd`) and no "Insert and send" in the dictation bar: a host with its own submit button.
   * The submit shortcut still calls `onSubmit`. Default on.
   */
  showSend?: boolean
  /** Leads `footerStart`, and stays in use while a submit locks the draft: it goes to another draft. */
  footerScope?: ReactNode
  /** Rendered in the footer bar after the paperclip — the /new picker pill row. */
  footerStart?: ReactNode
  /** Rendered between Dictation and the send button — the /new mode segment + kbd hint. */
  footerEnd?: ReactNode
  /** Session runner/model/effort settings, owned by the continuation hook. */
  sessionControls?: ReactNode
  /** New-task settings below a dedicated submission row; replies keep their compact footer. */
  agentOptions?: ReactNode
  executionOptions?: ReactNode
  /** The send button's accessible name. */
  sendAriaLabel?: string
  disabled?: boolean
  /** Shown as the placeholder while disabled — e.g. the legacy "Session closed — Continue to
   *  reopen." */
  disabledReason?: string | undefined
  /**
   * Let the send button fire on an empty draft. Off by default (an empty message is not a
   * message); ON for the thread's closed-but-resumable state, where submitting IS "Continue"
   * and continuing with no prompt is the legacy one-click behavior.
   */
  allowEmptySubmit?: boolean
  placeholder?: string
  ariaLabel?: string
  /** `/` opens the project-first skills autocomplete (#380). */
  skillRunner?: Runner | undefined
  skillAccount?: string | null | undefined
  autocompleteSkills?: boolean
  /** Alt+A → "Yes, approved." / Alt+C → "Continue." — the legacy quick replies, window-global
   *  while the composer is enabled. */
  quickReplies?: boolean
  /** Allow @task and @@task. Without a file provider, offer the checkout's changed paths. */
  taskMentions?: boolean
  getMentionCandidates?: () => string[]
  /** Exposes `ComposerHandle` — see there for why this exists. */
  ref?: Ref<ComposerHandle>
}

/** The imperative seam a host needs when it wants to write INTO the draft the composer owns —
 *  today only the /new prompt-template menu (#413 follow-up), which must land a snippet at the
 *  caret the same way the GitHub composer do with their own textarea refs. */
export interface ComposerHandle {
  /** Insert `snippet` at the caret, blank-line separated (`insertTemplate`), then refocus with
   *  the caret parked end after it. */
  insertAtCaret: (snippet: string) => void
  focus: (options?: FocusOptions) => void
  /** Send the draft, as a press of the send button does. */
  submit: () => void
}

const QUICK_REPLIES: Record<string, string> = { KeyA: 'Yes, approved.', KeyC: 'Continue.' }

const COMPOSER_DEFAULTS = {
  retainDraftUntilSuccess: false,
  finishing: false,
  stopOnEmpty: false,
  stopping: false,
  compactFeedback: false,
  pendingLabel: 'Starting task…',
  failureHint: 'Your draft is kept.',
  clearOnSuccess: true,
  autoFocus: false,
  phoneRest: false,
  sendAriaLabel: 'Send',
  disabled: false,
  disabledReason: 'Session closed — Continue to reopen.',
  allowEmptySubmit: false,
  placeholder: 'Reply — / for skills, @ for files…',
  ariaLabel: 'Reply to the agent',
  autocompleteSkills: true,
  quickReplies: false,
  allowAttachments: true,
  showSend: true,
}

// Optionally controlled: `value` (when given) shadows the internal state, and every write is
// mirrored to both — updater functions resolve against whichever is authoritative end now.
function defined<T>(value: T | undefined, fallback: T): T {
  return value === undefined ? fallback : value
}

function focusPrompt(element: HTMLTextAreaElement | null, options?: FocusOptions) {
  if (!element) return
  // Text that was there before the first focus goes on at its end.
  if (element !== document.activeElement && element.selectionEnd === 0) element.setSelectionRange(element.value.length, element.value.length)
  element.focus(options)
}

/** What goes with the composer: text and attachments that no host stores, a dictation in progress. */
export function composerHoldsUnsentInput(text: string, attachments: number, dictating: boolean, textPersisted: boolean): boolean {
  return attachments > 0 || dictating || (!textPersisted && text.trim() !== '')
}

function composerInput(props: ComposerProps): Required<Pick<ComposerProps,
  'retainDraftUntilSuccess' | 'finishing' | 'stopOnEmpty' | 'stopping' | 'compactFeedback' | 'pendingLabel' | 'failureHint' | 'clearOnSuccess' | 'autoFocus' | 'phoneRest' | 'sendAriaLabel' | 'disabled' | 'disabledReason' | 'allowEmptySubmit' | 'placeholder' | 'ariaLabel' | 'autocompleteSkills' | 'quickReplies' | 'allowAttachments' | 'showSend'
>> & ComposerProps {
  return {
    ...props,
    retainDraftUntilSuccess: defined(props.retainDraftUntilSuccess, COMPOSER_DEFAULTS.retainDraftUntilSuccess),
    finishing: defined(props.finishing, COMPOSER_DEFAULTS.finishing),
    stopOnEmpty: defined(props.stopOnEmpty, COMPOSER_DEFAULTS.stopOnEmpty),
    stopping: defined(props.stopping, COMPOSER_DEFAULTS.stopping),
    compactFeedback: defined(props.compactFeedback, COMPOSER_DEFAULTS.compactFeedback),
    pendingLabel: defined(props.pendingLabel, COMPOSER_DEFAULTS.pendingLabel),
    failureHint: defined(props.failureHint, COMPOSER_DEFAULTS.failureHint),
    clearOnSuccess: defined(props.clearOnSuccess, COMPOSER_DEFAULTS.clearOnSuccess),
    autoFocus: defined(props.autoFocus, COMPOSER_DEFAULTS.autoFocus),
    phoneRest: defined(props.phoneRest, COMPOSER_DEFAULTS.phoneRest),
    sendAriaLabel: defined(props.sendAriaLabel, COMPOSER_DEFAULTS.sendAriaLabel),
    disabled: defined(props.disabled, COMPOSER_DEFAULTS.disabled),
    disabledReason: defined(props.disabledReason, COMPOSER_DEFAULTS.disabledReason),
    allowEmptySubmit: defined(props.allowEmptySubmit, COMPOSER_DEFAULTS.allowEmptySubmit),
    placeholder: defined(props.placeholder, COMPOSER_DEFAULTS.placeholder),
    ariaLabel: defined(props.ariaLabel, COMPOSER_DEFAULTS.ariaLabel),
    autocompleteSkills: defined(props.autocompleteSkills, COMPOSER_DEFAULTS.autocompleteSkills),
    quickReplies: defined(props.quickReplies, COMPOSER_DEFAULTS.quickReplies),
    allowAttachments: defined(props.allowAttachments, COMPOSER_DEFAULTS.allowAttachments),
    showSend: defined(props.showSend, COMPOSER_DEFAULTS.showSend),
  }
}

// Slash completion inserts a typed id. The task picker selects a specific path.
function composerMenuCandidates(
  trigger: TriggerState | null,
  skills: readonly RunnerSkill[],
  skillUsage: Parameters<typeof filterSkills>[2],
  getMentionCandidates: (() => string[]) | undefined,
): ComposerMenuCandidate[] {
  if (trigger === null) return []
  if (trigger.trigger === '/') {
    const seen = new Set<string>()
    return filterSkills(skills, trigger.query, skillUsage).filter((skill) => {
      if (seen.has(skill.id)) return false
      seen.add(skill.id)
      return true
    }).map((skill) => ({
      value: skill.id,
      insert: skill.id,
      label: skill.name,
      description: slashSkillDescription(skill, skills),
      emphasized: isProjectSkill(skill),
    }))
  }
  return (getMentionCandidates?.() ?? [])
    .filter((path) => fuzzyMatch(path, trigger.query))
    .map((path) => ({ value: path, insert: path, label: path, emphasized: false }))
}

function slashSkillDescription(skill: RunnerSkill, skills: readonly RunnerSkill[]): string {
  const copies = skills.filter((entry) => entry.id === skill.id)
  return [skill.description, ...copies.map((entry) => entry.path),
    copies.length > 1 ? 'Runner scope picks the copy. Use the task skill picker to choose a specific copy.' : undefined,
  ].filter(Boolean).join(' · ')
}

function composerActiveValue(candidates: readonly ComposerMenuCandidate[], menuValue: string): string | undefined {
  return candidates.some((candidate) => candidate.value === menuValue) ? menuValue : candidates[0]?.value
}

function composerClearSuccessfulDraft(
  mounted: boolean,
  retain: boolean,
  clearOnSuccess: boolean,
  textMatches: boolean,
  imagesMatch: boolean,
  clearText: () => void,
  clearImages: () => void,
): void {
  if (!mounted || !retain || !clearOnSuccess) return
  if (textMatches) clearText()
  if (imagesMatch) clearImages()
}

function composerRestoreFailedDraft(
  retain: boolean,
  restoreOnError: boolean,
  message: string,
  messageText: string,
  messageImages: PendingAttachment[],
  setError: (message: string) => void,
  setText: (next: string | ((current: string) => string)) => void,
  setImages: (next: PendingAttachment[] | ((current: PendingAttachment[]) => PendingAttachment[])) => void,
): void {
  if (retain) {
    setError(message)
    return
  }
  toast(message, { tone: 'danger' })
  if (!restoreOnError) return
  setText((current) => composerRestoreText(current, messageText))
  setImages((current) => [...messageImages, ...current].slice(0, MAX_ATTACHMENTS))
}

/**
 * The staged attachments, owned here or by the host. `imagesRef` mirrors them for reads inside
 * event handlers, and an update resolves against it rather than through a setState updater
 * (StrictMode double-invokes those in dev — see addFiles / #double-paste).
 */
function useComposerImages(
  value: PendingAttachment[] | undefined,
  onValueChange: ((attachments: PendingAttachment[]) => void) | undefined,
) {
  const [internalImages, setInternalImages] = useState<PendingAttachment[]>([])
  const images = value ?? internalImages
  const imagesRef = useRef(images)
  imagesRef.current = images
  const onValueChangeRef = useRef(onValueChange)
  onValueChangeRef.current = onValueChange
  const setImages = useCallback((next: PendingAttachment[] | ((current: PendingAttachment[]) => PendingAttachment[])) => {
    const resolved = typeof next === 'function' ? next(imagesRef.current) : next
    // Two pasted files can resolve before the next render: each reads the other's result.
    imagesRef.current = resolved
    setInternalImages(resolved)
    onValueChangeRef.current?.(resolved)
  }, [])
  return { images, imagesRef, setImages, unstored: value ? 0 : images.length }
}

function useComposerText(value: string | undefined, onValueChange: ((text: string) => void) | undefined) {
  const [internalText, setInternalText] = useState('')
  const text = value ?? internalText
  const textRef = useRef(text)
  textRef.current = text
  const onValueChangeRef = useRef(onValueChange)
  onValueChangeRef.current = onValueChange
  const setText = useCallback((next: string | ((current: string) => string)) => {
    const resolved = typeof next === 'function' ? next(textRef.current) : next
    setInternalText(resolved)
    onValueChangeRef.current?.(resolved)
  }, [])
  return { text, textRef, setText }
}

export function Composer(props: ComposerProps) {
  const {
    onSubmit, retainDraftUntilSuccess, onStop, onFinish, finishing, secondaryAction, stopOnEmpty,
    stopping, emptySubmitLabel, emptySubmitVariant, compactFeedback, idleFeedback, externalError, pendingLabel, failureHint,
    clearOnSuccess, onPendingChange, pending, hold, value, onValueChange, autoFocus, phoneRest,
    footerScope, footerStart, footerEnd, sessionControls, executionOptions, agentOptions,
    sendAriaLabel, disabled, disabledReason, allowEmptySubmit, placeholder, ariaLabel,
    autocompleteSkills, skillRunner, skillAccount, quickReplies, getMentionCandidates, ref,
    draftPersisted, attachments, onAttachmentsValueChange, onAttachmentRead, allowAttachments, showSend,
  } = composerInput(props)
  const { text, textRef, setText } = useComposerText(value, onValueChange)
  const { images, imagesRef, setImages, unstored } = useComposerImages(attachments, onAttachmentsValueChange)
  const [stoppingLocally, setStoppingLocally] = useState(false)
  const stopPending = stopping || stoppingLocally
  const stopPendingRef = useRef(stopPending)
  stopPendingRef.current = stopPending
  const [sending, setBusy] = useState(false)
  const busy = sending || pending === true
  const waiting = composerWaiting(busy, hold)
  const busyRef = useRef(false)
  const pendingRef = useRef(pending === true)
  pendingRef.current = pending === true
  const attachmentEpoch = useRef(0)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  const [submissionErrorState, setSubmissionErrorState] = useState<{ message: string; clearOnHostRecovery: boolean } | null>(null)
  const submissionError = submissionErrorState?.message ?? null
  const setSubmissionError = useCallback((message: string | null, clearOnHostRecovery = false) => {
    setSubmissionErrorState(message === null ? null : { message, clearOnHostRecovery })
  }, [])
  useOnHostRecover(() => {
    setSubmissionErrorState((current) => (current?.clearOnHostRecovery ? null : current))
  })
  const editsBlocked = () => composerEditsBlocked(stopPendingRef.current, retainDraftUntilSuccess, busyRef.current || pendingRef.current)
  const [trigger, setTrigger] = useState<TriggerState | null>(null)
  const mentions = useMentions(trigger, props.taskMentions === true, getMentionCandidates)
  const [menuValue, setMenuValue] = useState('')
  // Skills load on the FIRST `/` trigger and stay cached — not on every thread visit.
  const [skillsWanted, setSkillsWanted] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const textareaId = useId()
  const optionsId = useId()
  const attachInputRef = useRef<HTMLInputElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const engaged = useComposerEngaged(phoneRest, rootRef)
  const menuListRef = useRef<HTMLDivElement>(null)
  const pendingCaretRef = useRef<number | null>(null)

  // The `/` list orders most-used first (#519) and a pick bumps `skillUsage`, so this — the
  // highest-traffic skill surface — both reads and feeds the same stats as the pickers.
  const skills = useRunnerSkills(skillRunner, skillAccount, autocompleteSkills && skillsWanted)
  const uiState = useUiState()
  const projectId = useQueryScope()
  const hostId = useHostScope()
  const queryClient = useQueryClient()
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId
  const disabledRef = useRef(disabled)
  disabledRef.current = disabled
  // A recognition error leaves the draft alone; Try again goes through the same guard as the mic,
  // read at click time: the toast outlives the render that raised it.
  const dictation = useDictation((message, retry) =>
    toast(message, {
      tone: 'danger',
      ...(retry
        ? { action: { label: 'Try again', onAction: () => { if (!disabledRef.current && !editsBlocked()) retry() } } }
        : {}),
    }),
  )

  // On-mount only, by design: re-focusing on a later `autoFocus` flip would steal focus mid-visit.
  useEffect(() => {
    if (autoFocus) focusPrompt(textareaRef.current)
  }, []) // deliberately not [autoFocus]

  // ---- autocomplete ------------------------------------------------------------------------
  /** Re-read the trigger from the real textarea (value + caret) — the one source of truth. */
  const syncTrigger = useCallback(() => {
    const element = textareaRef.current
    if (!element || disabled || editsBlocked()) {
      setTrigger(null)
      return
    }
    const next = detectTrigger(element.value, composerCaret(element.selectionStart, element.value.length))
    if (next?.trigger === '/' && !autocompleteSkills) return setTrigger(null)
    if (next?.trigger === '@' && !props.taskMentions && getMentionCandidates === undefined) return setTrigger(null)
    if (next?.trigger === '/') setSkillsWanted(true)
    setTrigger(next)
  }, [props.taskMentions, autocompleteSkills, disabled, getMentionCandidates, retainDraftUntilSuccess])

  const legacyCandidates = useMemo(
    () => composerMenuCandidates(mentions ? null : trigger, skills.data ?? [], uiState.data?.skillUsage, getMentionCandidates),
    [mentions, getMentionCandidates, skills.data, trigger, uiState.data?.skillUsage],
  )
  const candidates = mentions?.candidates ?? legacyCandidates
  const activeValue = composerActiveValue(candidates, menuValue)
  const menuOpen = trigger !== null

  // Arrow keys are handled by the textarea, so cmdk never gets its own keyboard event to
  // scroll the active result. Read the committed selection before paint and keep it visible.
  useLayoutEffect(() => {
    if (!menuOpen || !activeValue) return
    const items = menuListRef.current?.querySelectorAll('[data-slot="composer-menu-item"]')
    const selected = [...(items ?? [])].find((item) => item.getAttribute('data-value') === activeValue)
    selected?.scrollIntoView({ block: 'nearest' })
  }, [activeValue, menuOpen])

  const selection = useRef(0)
  const closeMenu = useCallback(() => {
    selection.current++
    setTrigger(null)
  }, [])

  const pick = async (candidate: ComposerMenuCandidate) => {
    const element = textareaRef.current
    if (!element || trigger === null || editsBlocked()) return
    const caret = composerCaret(element.selectionStart, element.value.length)
    const request = ++selection.current
    let insert = candidate.insert
    if (candidate.task?.archived && !insert) {
      const address = runAddress(candidate.task.id, { projectId, hostId })
      const draft = element.value
      try {
        insert = await ensureSquawkCode(address)
      } catch {
        toast('Could not assign a task code. Try again.', { tone: 'danger' })
        return
      }
      if (selection.current !== request || disabledRef.current || textareaRef.current !== element || element.value !== draft || element.selectionStart !== caret
          || projectIdRef.current !== projectId || editsBlocked()) return
    }
    const next = applyCompletion(element.value, trigger, caret, insert)
    // Frequency sort (#519): a `/` completion is a skill pick, so it counts — same guard as
    // /new's submit (#408): only bump once the CURRENT map is known. The PUT merge is shallow,
    // so bumping off an unresolved/errored ui-state query would send a one-entry map and wipe
    // every accumulated count. Fire-and-forget; a lost bump costs one count, nothing more.
    if (trigger.trigger === '/' && uiState.data !== undefined) {
      putUiState({ skillUsage: bumpSkillUsage(uiState.data.skillUsage, candidate.insert) }, projectId, hostId)
        .then(() => queryClient.invalidateQueries({ queryKey: hostScopedKey(hostId, [projectId, 'ui-state']) }))
        .catch(() => {})
    }
    setText(next.text)
    pendingCaretRef.current = next.caret
    setTrigger(null)
    element.focus()
  }

  // Restore the caret after a completion replaced the token mid-draft.
  useLayoutEffect(() => {
    const caret = pendingCaretRef.current
    const element = textareaRef.current
    if (caret !== null && element) {
      element.setSelectionRange(caret, caret)
      pendingCaretRef.current = null
    }
  }, [text])

  // ---- sizing (44px phone / 54px desktop; the width observer follows the phone rest fold) ----
  useLayoutEffect(() => {
    const element = textareaRef.current
    if (!element || composerFieldSizing()) return
    // Native sizing follows line wrapping and font loading, including width-only changes.
    // Older Safari/Firefox keep the shipped growth behavior. Watch inline size only:
    // observing our own block-size writes would create a ResizeObserver feedback loop.
    const resize = () => {
      element.style.height = 'auto'
      element.style.height = `${Math.min(element.scrollHeight, 220)}px`
    }
    resize()
    let width = element.clientWidth
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
      if (!composerWidthChanged(element.clientWidth, width)) return
      width = element.clientWidth
      resize()
    })
    observer?.observe(element)
    let disposed = false
    void document.fonts?.ready.then(() => { if (!disposed) resize() })
    return () => { disposed = true; observer?.disconnect() }
  }, [text])

  // ---- attachments ---------------------------------------------------------------------------
  const addFiles = useCallback((files: readonly File[]) => {
    // Side effects (screening toasts + async encode) run OUTSIDE any setState updater: React
    // StrictMode double-invokes updater functions in dev, so screening here would encode and
    // append each pasted file twice (#double-paste). `imagesRef` gives the current count
    // without reading through state; each async append re-checks the cap functionally.
    if (!allowAttachments || disabled || editsBlocked()) return
    const epoch = attachmentEpoch.current
    const intake = screenFiles(files, imagesRef.current.length)
    for (const reason of intake.rejected) toast(reason, { tone: 'danger' })
    for (const file of intake.accepted) {
      void fileToPendingAttachment(file).then(
        (attachment) => {
          if (onAttachmentRead) return onAttachmentRead(attachment)
          // Stop never submits the draft: finish reads already accepted before it.
          const stale = !mounted.current
            || (retainDraftUntilSuccess && busyRef.current && !stopPendingRef.current)
            || epoch !== attachmentEpoch.current
          if (stale) return
          setImages((prev) => (prev.length >= MAX_ATTACHMENTS ? prev : [...prev, attachment]))
        },
        () => toast(composerAttachmentReadError(file.name), { tone: 'danger' }),
      )
    }
  }, [allowAttachments, disabled, onAttachmentRead, retainDraftUntilSuccess])

  const onDrop = (event: DragEvent) => {
    const files = composerDropFiles(event.dataTransfer?.files)
    if (files.length === 0) return
    event.preventDefault()
    addFiles(files)
  }

  // ---- submit --------------------------------------------------------------------------------
  /** The one rule for "a send would not start": the composer is disabled, stopping or busy, or
   *  the message is empty. `send` and the handle's `submit` both ask it, so they cannot differ. */
  const sendRefused = useCallback(
    (messageText: string, messageImages: PendingAttachment[]) => composerSendRefused(
      disabled, stopping, busyRef.current || pendingRef.current, allowEmptySubmit, messageText, messageImages.length,
    ),
    [disabled, stopping, allowEmptySubmit],
  )

  const send = useCallback(async (messageText: string, messageImages: PendingAttachment[], restoreOnError: boolean) => {
    const body = messageText.trim()
    if (sendRefused(messageText, messageImages)) return
    if (hold) {
      setSubmissionError(null)
      setTrigger(null)
      return hold.onSubmit()
    }
    // Lock before any callback/state update: two keyboard events can share a render.
    busyRef.current = true
    if (retainDraftUntilSuccess) attachmentEpoch.current += 1
    setBusy(true)
    setSubmissionError(null)
    onPendingChange?.(true)
    setTrigger(null)
    if (restoreOnError && !retainDraftUntilSuccess) {
      setText('')
      setImages([])
    }
    try {
      await onSubmit(body, messageImages.map(({ mediaType, data }) => ({ mediaType, data })))
      composerClearSuccessfulDraft(
        mounted.current, retainDraftUntilSuccess, clearOnSuccess,
        // A controlled host may have supplied a newer draft while the request was pending.
        textRef.current === messageText, imagesRef.current === messageImages,
        () => setText(''), () => setImages([]),
      )
    } catch (error) {
      if (retainDraftUntilSuccess && (!mounted.current || error instanceof HostReportedSubmitError)) return
      const clearOnHostRecovery = isHostConnectionError(error)
      composerRestoreFailedDraft(
        retainDraftUntilSuccess, restoreOnError, composerErrorMessage(error), messageText, messageImages,
        (message) => setSubmissionError(message, clearOnHostRecovery), setText, setImages,
      )
    } finally {
      busyRef.current = false
      if (mounted.current) {
        onPendingChange?.(false)
        setBusy(false)
      }
    }
  }, [sendRefused, hold, onSubmit, retainDraftUntilSuccess, clearOnSuccess, onPendingChange, setSubmissionError, setText])

  /** Returns whether the send started: false when `sendRefused` (disabled, stopping, busy, empty). */
  const submitDraft = useCallback(() => {
    if (sendRefused(textRef.current, imagesRef.current)) return false
    void send(textRef.current, imagesRef.current, true)
    return true
  }, [sendRefused, send])

  // Rides the same `pendingCaretRef` + layout-effect restore the `/` autocomplete uses, rather
  // than a rAF: the caret is set in the same paint as the text, so there is no window in which a
  // closing dropdown can take the focus back (the QA finding on #413's first cut).
  useImperativeHandle(ref, () => ({
    submit: submitDraft,
    focus: (options) => focusPrompt(textareaRef.current, options),
    insertAtCaret: (snippet: string) => {
      if (editsBlocked()) return
      const element = textareaRef.current
      const caret = composerCaret(element?.selectionStart ?? null, textRef.current.length)
      const result = insertTemplate(textRef.current, caret, snippet)
      setText(result.text)
      pendingCaretRef.current = result.caret
      element?.focus()
    },
  }), [setText, submitDraft, retainDraftUntilSuccess])

  const stop = async () => {
    if (composerStopRefused(onStop, stopping, busyRef.current)) return
    busyRef.current = true
    setBusy(true)
    setStoppingLocally(true)
    setSubmissionError(null)
    try {
      await onStop?.()
    } catch (error) {
      if (mounted.current) {
        setSubmissionError(composerErrorMessage(error), isHostConnectionError(error))
      }
    } finally {
      busyRef.current = false
      if (mounted.current) {
        setBusy(false)
        setStoppingLocally(false)
      }
    }
  }

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return
    if (menuOpen && moveMenu(event)) return
    const shouldSend = isSubmitShortcut({
      key: event.key,
      shiftKey: event.shiftKey,
      metaKey: event.metaKey,
      ctrlKey: event.ctrlKey,
      altKey: event.altKey,
      repeat: event.repeat,
      isComposing: event.nativeEvent.isComposing,
    })
    if (shouldSend) {
      event.preventDefault()
      submitDraft()
    }
  }

  const moveMenu = (event: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (mentions && !mentions.locked && event.key === 'Tab' && event.shiftKey) {
      event.preventDefault()
      mentions.setFilter(filters[(filters.indexOf(mentions.current) + 1) % filters.length]!)
      setMenuValue('')
      return true
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (candidates.length === 0) return true
      const at = candidates.findIndex((candidate) => candidate.value === activeValue)
      const delta = event.key === 'ArrowDown' ? 1 : -1
      const next = candidates[composerNextMenuIndex(at, delta, candidates.length)]!
      setMenuValue(next.value)
      return true
    }
    if (event.key === 'Escape') {
      event.preventDefault()
      closeMenu()
      return true
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
      const active = candidates.find((candidate) => candidate.value === activeValue)
      if (active) {
        event.preventDefault()
        void pick(active)
        return true
      }
      // No match to accept: the menu is inert — close it and let Enter mean "send".
      closeMenu()
    }
    return false
  }

  // ---- quick replies (legacy parity: window-global, only while the composer can send) --------
  useEffect(() => {
    if (!quickReplies || disabled) return
    const onWindowKeyDown = (event: globalThis.KeyboardEvent) => {
      // Option composes characters on macOS; leave typing and character insertion alone.
      if (!event.altKey || event.metaKey || event.ctrlKey || event.repeat) return
      if (isEditableTarget(event.target)) return
      const reply = QUICK_REPLIES[event.code]
      if (reply === undefined) return
      event.preventDefault()
      // Canned replies bypass the draft entirely — nothing to restore on failure.
      void send(reply, [], false)
    }
    window.addEventListener('keydown', onWindowKeyDown)
    return () => window.removeEventListener('keydown', onWindowKeyDown)
  }, [disabled, quickReplies, send])

  // ---- dictation actions -----------------------------------------------------------------------
  const insertTranscript = (alsoSend: boolean) => {
    if (composerDictationBlocked(disabled, stopPendingRef.current, busyRef.current || pendingRef.current, alsoSend, retainDraftUntilSuccess)) return
    const transcript = dictation.finish()
    if (transcript === '') return
    const merged = composerMergeTranscript(text, transcript)
    if (alsoSend) {
      if (retainDraftUntilSuccess) setText(merged)
      void send(merged, images, true)
      return
    }
    setText(merged)
    pendingCaretRef.current = merged.length
    textareaRef.current?.focus()
  }

  const hasContent = composerHasContent(text, images.length)
  const primaryStop = composerPrimaryStop(hasContent, onStop, stopOnEmpty, stopPending)
  const primaryFinish = composerPrimaryFinish(hasContent, primaryStop, onFinish)
  const mode: ComposerSubmitMode = {
    hasContent,
    primaryStop,
    primaryFinish,
    labelledStop: composerLabelledStop(primaryStop, primaryFinish, hasContent, emptySubmitLabel),
    submitLabel: composerSubmitLabel(hasContent, emptySubmitLabel, sendAriaLabel),
    busy,
    waiting: waiting !== null,
    stopPending,
    finishing,
    finishLabel: composerFinishLabel(finishing),
    finishTitle: 'Close the session and mark this task done',
    disabled,
    allowEmptySubmit,
    readOnly: composerReadOnly(stopPending, retainDraftUntilSuccess, busy),
    executionOptions: Boolean(executionOptions),
    sessionControls: Boolean(sessionControls),
    showStop: composerShowStop(onStop, stopPending),
  }
  const recording = dictation.recording
  const effectiveError = submissionError ?? (externalError || null)
  const hasCompactFeedback = composerHasCompactFeedback(stopPending, busy, effectiveError, idleFeedback)
  const atRest = composerAtRest(phoneRest && !engaged, text !== '' || images.length > 0, recording !== null, hasCompactFeedback)
  useUnsentDraft(composerHoldsUnsentInput(text, unstored, recording !== null, draftPersisted === true))
  const dictationButton = dictation.supported ? <ComposerDictationButton mode={mode} onStart={() => { if (!editsBlocked()) dictation.start() }} /> : null
  const finishControl = mode.primaryFinish ? <ComposerFinishButton mode={mode} onFinish={() => void onFinish?.()} /> : null
  const stopControl = mode.showStop ? <ComposerStopButton mode={mode} onStop={() => void stop()} /> : null
  const feedback = (
    <ComposerFeedback
      shown={composerFeedbackShown(retainDraftUntilSuccess, onStop, stopping)}
      compactFeedback={compactFeedback}
      hasCompactFeedback={hasCompactFeedback}
      textareaId={textareaId}
      submissionError={submissionError}
      externalError={externalError}
      stopPending={stopPending}
      busy={busy}
      waiting={waiting}
      pendingLabel={pendingLabel}
      failureHint={failureHint}
      idleFeedback={idleFeedback}
    />
  )
  const submissionControls = showSend ? (
    <ComposerSubmitRow
      mode={mode}
      emptySubmitLabel={emptySubmitLabel}
      emptySubmitVariant={emptySubmitVariant}
      optionsId={optionsId}
      footerEnd={footerEnd}
      stopControl={stopControl}
      secondaryAction={secondaryAction}
      finishControl={finishControl}
      onSubmit={submitDraft}
    />
  ) : null

  return (
    <ComposerRestContext value={atRest}>
      <ComposerFrame
        open={menuOpen}
        onClose={closeMenu}
        rootRef={rootRef}
        disabled={disabled}
        atRest={atRest}
        onDrop={onDrop}
        className={composerRootClass(executionOptions, sessionControls, disabled)}
        menu={(
          <ComposerMenuList
            menuListRef={menuListRef}
            trigger={trigger?.trigger}
            activeValue={activeValue}
            skillsPending={skills.isPending}
            candidates={candidates}
            onValueChange={setMenuValue}
            mentions={mentions}
            onPick={(candidate) => void pick(candidate)}
          />
        )}
      >
        <ComposerEditor
          mode={mode}
          executionOptions={executionOptions}
          sessionControls={sessionControls}
          images={images}
          onRemoveImage={(index) => { if (!editsBlocked()) setImages((current) => current.filter((_, item) => item !== index)) }}
          textareaId={textareaId}
          textareaRef={textareaRef}
          text={text}
          disabled={disabled}
          retainDraftUntilSuccess={retainDraftUntilSuccess}
          ariaLabel={ariaLabel}
          disabledReason={disabledReason}
          placeholder={placeholder}
          onTextChange={(next) => { if (!editsBlocked()) { setText(next); setMenuValue(''); syncTrigger() } }}
          onKeyDown={onKeyDown}
          onSelect={syncTrigger}
          onPaste={(event) => {
            const files = composerPasteFiles(event.clipboardData?.items)
            // Attachments refused: leave the default paste alone, so a clipboard with text and an image still pastes the text.
            if (!allowAttachments || files.length === 0) return
            event.preventDefault()
            addFiles(files)
          }}
          recording={recording}
          onCancelDictation={dictation.cancel}
          onInsertTranscript={() => insertTranscript(false)}
          onInsertAndSend={showSend ? () => insertTranscript(true) : undefined}
          stopControl={stopControl}
          footerScope={footerScope}
          footerStart={footerStart}
          attachInputRef={attachInputRef}
          addFiles={addFiles}
          allowAttachments={allowAttachments}
          dictationButton={dictationButton}
          submissionControls={submissionControls}
          feedback={feedback}
          agentOptions={agentOptions}
        />
      </ComposerFrame>
    </ComposerRestContext>
  )
}
