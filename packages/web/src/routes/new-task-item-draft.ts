import { hostStorageKey } from '@/lib/host-storage'
import { composeGithubTask, githubTaskRef } from '@/lib/github-task'
import type { NewTaskItem } from '@/lib/new-task-item'

import {
  cacheDraft,
  resetCheckout,
  clearStartedDraft,
  draftRevision,
  draftStored,
  draftUnsaved,
  dropDraft,
  hasDraft,
  readDraft,
  readFreshDraft,
  writeDraft,
  type NewTaskDraft,
} from './new-task-draft'
import type { DraftTaskSource } from './new-task-form'

/**
 * The draft of an issue or a pull request (`.ai/specs/2026-12-27-hangar-intake-new-task.md` §8). It
 * starts with the reference of the item, and it is saved only after the user changes it or starts it:
 * an item that the user only opened leaves nothing behind.
 */

/** The draft that a form shows. */
export interface FormDraft {
  /** `newTaskDraftId` of the two below. */
  id: string | null
  projectId: string | null
  item: NewTaskItem | null
}

/** The choices that the next new item draft of a project starts with: those the user made last for an
 *  item. They are a draft without a text. */
const itemChoicesId = (projectId: string | null) => `${projectId ?? ''}:items`

/** The first draft of an item. Before the first choice for an item, it takes the choices of the
 *  general draft, but not its skill or workflow: that one is for the general task. */
function firstItemDraft(projectId: string | null, item: NewTaskItem): NewTaskDraft {
  takeOldChoice(projectId)
  if (hasDraft(itemChoicesId(projectId))) return { ...readFreshDraft(itemChoicesId(projectId)), text: githubTaskRef(item) }
  // The general form can point at an entirely different repository. An item cannot follow it.
  const general = readDraft(projectId)
  const choices = general.destination ? { ...general, ...resetCheckout(null) } : { ...general, source: null }
  return { ...choices, text: githubTaskRef(item) }
}

/** What a form shows when it opens, and after its text was sent. */
export function openFormDraft({ id, projectId, item }: FormDraft): NewTaskDraft {
  if (item === null) return readDraft(id)
  if (!hasDraft(id)) takeOldText(id, projectId, item)
  if (!hasDraft(id)) {
    const first = firstItemDraft(projectId, item)
    cacheDraft(first, id)
    return first
  }
  const draft = readFreshDraft(id)
  // An empty box means the default text, as an item without a draft does.
  return draft.text === '' ? { ...draft, text: githubTaskRef(item) } : draft
}

/** What the agent gets for a text of the form. A task of an item always carries its reference, also
 *  when the user took it out of the text. */
export const taskText = (item: NewTaskItem | null, text: string): string => item === null ? text : composeGithubTask(item, text)

/** Take away what a start has sent. */
export function clearSentDraft({ id, item }: FormDraft, expectedRevision?: number): void {
  if (item === null) clearStartedDraft(id, expectedRevision)
  else if (expectedRevision === undefined || draftRevision(id) === expectedRevision) dropDraft(id)
}

/** Keep a change. The change of a page, such as the template of a skill, is not a reason to store the
 *  draft of an item; a choice of the user is also the one that the next new item starts with. */
export function writeFormDraft(next: NewTaskDraft, { id, projectId, item }: FormDraft, patch: Partial<NewTaskDraft>, byUser: boolean): void {
  if (item === null || byUser || hasDraft(id)) writeDraft(next, id)
  else cacheDraft(next, id)
  if (item !== null && byUser && Object.keys(patch).some((field) => field !== 'text')) writeDraft({ ...next, text: '' }, itemChoicesId(projectId))
}

/** Does a reload of the page show the same text? An item that nobody changed shows its reference again. */
export const isFormDraftKept = ({ id, item }: FormDraft): boolean => item === null ? draftStored(id) : !draftUnsaved(id)

/*
 * The move of what the "Hand to agent" form saved: a text for each item, by its address, and one
 * choice for the whole host. The old key goes only after the new draft is in the storage.
 */
const OLD_TEXT = 'cez-followup-prompt:'
const OLD_CHOICE = 'cez-followup-selection'

function takeOldText(id: string | null, projectId: string | null, item: NewTaskItem): void {
  try {
    const key = hostStorageKey(OLD_TEXT + item.url)
    const text = localStorage.getItem(key)
    if (!text) return
    writeDraft({ ...firstItemDraft(projectId, item), text }, id)
    if (draftStored(id)) localStorage.removeItem(key)
  } catch {
    // Storage disabled: there is no old text to read.
  }
}

/** The workflow, else the skill when only one was chosen. A start takes no more than one. */
function oldChoice(): DraftTaskSource | null {
  try {
    const { workflow, skills } = JSON.parse(localStorage.getItem(hostStorageKey(OLD_CHOICE)) ?? '{}') as { workflow?: unknown; skills?: unknown }
    if (typeof workflow === 'string') return { source: 'workflow', ref: workflow }
    if (!Array.isArray(skills) || skills.length !== 1) return null
    const skill = skills[0] as string | { id?: unknown; path?: unknown } | null
    if (typeof skill === 'string') return { source: 'skill', ref: skill }
    if (typeof skill?.id !== 'string') return null
    return { source: 'skill', ref: skill.id, ...(typeof skill.path === 'string' ? { path: skill.path } : {}) }
  } catch {
    return null
  }
}

/** True when the project has choices for its items in the storage, or needs none. */
function takeOldChoice(projectId: string | null): boolean {
  const id = itemChoicesId(projectId)
  if (hasDraft(id)) return !draftUnsaved(id)
  const source = oldChoice()
  if (source === null) return true
  writeDraft({ ...readDraft(projectId), text: '', source }, id)
  return draftStored(id)
}

/** Give the old choice, which names no project, to every project of the host. */
export function moveOldItemChoice(projectIds: readonly string[]): void {
  try {
    const key = hostStorageKey(OLD_CHOICE)
    // Without a project, nobody has the choice yet.
    if (projectIds.length > 0 && localStorage.getItem(key) !== null && projectIds.map(takeOldChoice).every(Boolean)) localStorage.removeItem(key)
  } catch {
    // Storage disabled: there is no old choice to read.
  }
}
