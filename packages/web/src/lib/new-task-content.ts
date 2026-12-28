import type { AttachmentInput } from '@open-mercato/cezar-api-client'
import type { CockpitNewTaskOption } from '@open-mercato/cezar-api-client/contract/cockpit-items'

import { useSyncExternalStore } from 'react'

import { MAX_ATTACHMENTS, type PendingAttachment } from '@/components/composer/composer-attachments'
import { getActiveHostId } from '@/lib/host-context'
import type { PendingPlan } from '@/routes/new-task-plan'

/**
 * What the New task form holds beside its saved draft, for each host and draft. It lives until the
 * browser page is closed or loaded again: the panel and `/new` show the same content, and closing
 * either loses nothing (`.ai/specs/2026-12-27-hangar-intake-new-task.md` §7).
 *
 * What replaces the text replaces the files, the plan and the options; what keeps the text keeps the
 * files.
 */
export interface NewTaskContent {
  /** Goes up when another task takes the form: a file that is still being read belongs to the earlier one. */
  task: number
  attachments: PendingAttachment[]
  plan: PendingPlan | null
  options: ReadonlyMap<string, OptionChoice>
  /** Why the last start was refused. Also shown in a form that opens after the refusal. */
  error: StartError | null
  /** The request on its way. One at a time: the form is locked until it ends. */
  running: RunningRequest | null
  /** Goes up when a late answer emptied the saved draft: an open form reads it again. */
  emptied: number
  /** The last task that started from this draft. The pages of an item read it, because the list of
   *  tasks has the new task a little later. */
  started: StartedTask | null
}

export interface StartedTask {
  runId: string
  /** A read of the list that began after the start had the task. If the task goes from the list then, it is gone. */
  listed: boolean
}

/** The object is the identity of the request: a request that no longer owns the form ends no other. */
export interface RunningRequest {
  kind: 'start' | 'plan'
  since: number
  /** Unlock the form. The request itself goes on. */
  stop: () => void
}

export type OptionChoice = { label: string } & (
  | { state: 'chosen'; description: CockpitNewTaskOption; on: boolean }
  | { state: 'absent'; on: false }
  /** The page took the choice back, because the option changed. `was` is what the user chose. */
  | { state: 'review'; on: false; was: OptionChoice }
)

export interface StartError {
  message: string
  /** The host did not answer. The error goes when the host is back, unless it is unconfirmed. */
  connection: boolean
  /** The connection failed, so the task may have started. */
  unconfirmed: boolean
  /** The request that the user stopped waiting for. Its late end takes the error away. */
  unanswered: RunningRequest | null
}

const EMPTY: NewTaskContent = { task: 0, attachments: [], plan: null, options: new Map(), error: null, running: null, emptied: 0, started: null }

const contents = new Map<string, NewTaskContent>()
const listeners = new Set<() => void>()

/** The key of the content for a draft (`newTaskDraftId`). Null is a form without a project: the test of one page. */
export function newTaskContentKey(draftId: string | null): string {
  return JSON.stringify([getActiveHostId(), draftId])
}

export function readNewTaskContent(key: string): NewTaskContent {
  return contents.get(key) ?? EMPTY
}

export function updateNewTaskContent(key: string, patch: Partial<NewTaskContent>): void {
  contents.set(key, { ...readNewTaskContent(key), ...patch })
  for (const listener of listeners) listener()
}

function subscribeNewTaskContent(listener: () => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function useNewTaskContent(key: string): NewTaskContent {
  return useSyncExternalStore(subscribeNewTaskContent, () => readNewTaskContent(key))
}

/** The task in a form, for something that starts now and ends later. */
export interface TaskOwner {
  key: string
  task: number
}

export type OwnerState = 'open' | 'requested' | 'reviewing' | 'replaced'

/** Everything that ends late asks this first: does its task still have the form, and can the form change? */
export function ownerState({ key, task }: TaskOwner): OwnerState {
  const { task: now, running, plan } = readNewTaskContent(key)
  if (now !== task) return 'replaced'
  if (running !== null) return 'requested'
  return plan === null ? 'open' : 'reviewing'
}

/** Add a file. False when the form has no room for it. */
export function addNewTaskAttachment(key: string, file: PendingAttachment): boolean {
  const { attachments } = readNewTaskContent(key)
  if (attachments.length >= MAX_ATTACHMENTS) return false
  updateNewTaskContent(key, { attachments: [...attachments, file] })
  return true
}

/** Take away the files that a start has sent. A file added since stays. */
export function clearSentAttachments(key: string, sent: readonly AttachmentInput[]): void {
  const attachments = [...readNewTaskContent(key).attachments]
  for (const file of sent) {
    const at = attachments.findIndex(({ data, mediaType }) => data === file.data && mediaType === file.mediaType)
    if (at >= 0) attachments.splice(at, 1)
  }
  updateNewTaskContent(key, { attachments })
}

/** Would a reload of the page lose something that a form holds, open or closed? */
export function holdsNewTaskContent(): boolean {
  return [...contents.values()].some(({ attachments, plan, running }) => attachments.length > 0 || plan !== null || running !== null)
}

/** The form on the page. There is never more than one. */
let shown: { key: string; focus: () => void } | null = null

export function showNewTaskForm(key: string, focus: () => void): () => void {
  const form = shown = { key, focus }
  return () => { if (shown === form) shown = null }
}

export function isNewTaskFormShown(key: string): boolean {
  return shown?.key === key
}

export function focusNewTaskPrompt(): void {
  shown?.focus()
}

/** Test isolation: a page that was just loaded. */
export function resetNewTaskContent(): void {
  contents.clear()
  shown = null
  for (const listener of listeners) listener()
}
