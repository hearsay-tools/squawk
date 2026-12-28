// @vitest-environment jsdom -- uses localStorage
import { afterEach, describe, expect, it, vi } from 'vitest'

import { githubTaskRef } from '@/lib/github-task'
import { newTaskDraftId, type NewTaskItem } from '@/lib/new-task-item'

import { draftRevision, draftUnsaved, hasDraft, readDraft, resetDraft, type NewTaskDraft } from './new-task-draft'
import { clearSentDraft, isFormDraftKept, moveOldItemChoice, openFormDraft, taskText, writeFormDraft, type FormDraft } from './new-task-item-draft'

const issue = (number: number): NewTaskItem => ({ kind: 'issue', number, title: `Issue ${number}`, url: `https://github.com/acme/shop/issues/${number}` })
const form = (item: NewTaskItem | null, projectId = 'shop'): FormDraft => ({ id: newTaskDraftId(projectId, item), projectId, item })
const A = form(issue(1))
const B = form(issue(2))
const GENERAL = form(null)

/** An edit in the form, as the page does it. */
const edit = (draft: FormDraft, patch: Partial<NewTaskDraft>, byUser = true) => writeFormDraft({ ...openFormDraft(draft), ...patch }, draft, patch, byUser)
/** Read the storage again, as a new page does. */
const reload = () => {
  const kept = Object.entries({ ...localStorage }) as [string, string][]
  resetDraft()
  for (const [key, value] of kept) localStorage.setItem(key, value)
}
const OLD_TEXT = `cez-followup-prompt:${issue(1).url}`
const OLD_CHOICE = 'cez-followup-selection'
const full = () => vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('Quota exceeded', 'QuotaExceededError') })

afterEach(() => {
  vi.restoreAllMocks()
  resetDraft()
  localStorage.clear()
})

describe('the draft of an item', () => {
  it('starts with the reference and leaves nothing in the storage until the user changes it', () => {
    expect(openFormDraft(A).text).toBe(githubTaskRef(issue(1)))
    edit(A, { text: `${githubTaskRef(issue(1))}\n\nFrom a template` }, false)
    expect(readDraft(A.id).text).toContain('From a template')
    expect(localStorage).toHaveLength(0)
    expect(isFormDraftKept(A)).toBe(true)
    edit(A, { text: 'Mine' })
    reload()
    expect(openFormDraft(A).text).toBe('Mine')
  })

  it('never replaces the general draft or the draft of another item', () => {
    edit(GENERAL, { text: 'General' })
    edit(A, { text: 'For A' })
    edit(B, { text: 'For B' })
    edit(form(issue(1), 'other'), { text: 'For A in another project' })
    reload()
    expect([GENERAL, A, B].map((draft) => openFormDraft(draft).text)).toEqual(['General', 'For A', 'For B'])
    clearSentDraft(B)
    expect([GENERAL, A, B].map((draft) => openFormDraft(draft).text)).toEqual(['General', 'For A', githubTaskRef(issue(2))])
  })

  it('shows the reference again when the user emptied the text', () => {
    edit(A, { text: '' })
    expect(openFormDraft(A).text).toBe(githubTaskRef(issue(1)))
  })

  it('shows what another window wrote since', () => {
    openFormDraft(A)
    const other = JSON.stringify({ ...readDraft(A.id), text: 'From the other window' })
    localStorage.setItem(`cez-new-task-draft:${A.id}`, other)
    expect(openFormDraft(A).text).toBe('From the other window')
  })

  it('stays in the page when the storage is full, and says so', () => {
    full()
    edit(A, { text: 'Mine' })
    expect(openFormDraft(A).text).toBe('Mine')
    expect(isFormDraftKept(A)).toBe(false)
  })

  it('goes after a start, but not when it changed since', () => {
    edit(A, { text: 'Sent' })
    const sent = draftRevision(A.id)
    edit(A, { text: 'Changed since' })
    clearSentDraft(A, sent)
    expect(openFormDraft(A).text).toBe('Changed since')
    clearSentDraft(A, draftRevision(A.id))
    expect(openFormDraft(A).text).toBe(githubTaskRef(issue(1)))
    expect(hasDraft(A.id)).toBe(false)
  })

  it('always gives the agent the reference, also when the user took it out', () => {
    expect(taskText(null, 'Do {{number}}')).toBe('Do {{number}}')
    expect(taskText(issue(1), '')).toBe(githubTaskRef(issue(1)))
    expect(taskText(issue(1), 'Do {{number}}')).toBe(`${githubTaskRef(issue(1))}\n\nDo #1`)
    expect(taskText(issue(1), githubTaskRef(issue(1)))).toBe(githubTaskRef(issue(1)))
  })
})

describe('the choices of a new item draft', () => {
  const workflow = { source: 'workflow', ref: 'deep' } as const

  it('are those of the general draft without its workflow, and then the last ones for an item', () => {
    edit(GENERAL, { source: workflow, runner: 'codex', planFirst: true })
    expect(openFormDraft(A)).toMatchObject({ source: null, runner: 'codex', planFirst: true })
    edit(A, { source: workflow })
    edit(A, { planFirst: false })
    expect(openFormDraft(B)).toMatchObject({ source: workflow, runner: 'codex', planFirst: false, text: githubTaskRef(issue(2)) })
    expect(readDraft(GENERAL.id)).toMatchObject({ planFirst: true })
    expect(openFormDraft(form(issue(1), 'other'))).toMatchObject({ source: null, runner: null })
  })

  it('stay as they are in a draft that the user has already changed, and on an edit of a text', () => {
    edit(A, { runner: 'codex' })
    edit(B, { runner: 'claude' })
    expect(openFormDraft(A).runner).toBe('codex')
    edit(A, { text: 'More' })
    expect(openFormDraft(form(issue(3))).runner).toBe('claude')
  })
})

describe('the old text of an item', () => {
  it('moves to its draft once, and the old key goes', () => {
    localStorage.setItem(OLD_TEXT, 'An old text')
    openFormDraft(B)
    expect(localStorage.getItem(OLD_TEXT)).toBe('An old text')
    expect(openFormDraft(A).text).toBe('An old text')
    expect(localStorage.getItem(OLD_TEXT)).toBeNull()
    reload()
    expect(openFormDraft(A).text).toBe('An old text')
  })

  it('never replaces a newer draft, and shows after that draft was started', () => {
    edit(A, { text: 'Newer' })
    localStorage.setItem(OLD_TEXT, 'An old text')
    expect(openFormDraft(A).text).toBe('Newer')
    reload()
    expect(openFormDraft(A).text).toBe('Newer')
    expect(localStorage.getItem(OLD_TEXT)).toBe('An old text')
    clearSentDraft(A)
    expect(openFormDraft(A).text).toBe('An old text')
    clearSentDraft(A)
    expect(openFormDraft(A).text).toBe(githubTaskRef(issue(1)))
  })

  it('stays under its key while the storage is full', () => {
    localStorage.setItem(OLD_TEXT, 'An old text')
    full()
    expect(openFormDraft(A).text).toBe('An old text')
    expect(draftUnsaved(A.id)).toBe(true)
    expect(localStorage.getItem(OLD_TEXT)).toBe('An old text')
    vi.restoreAllMocks()
    reload()
    expect(openFormDraft(A).text).toBe('An old text')
    expect(localStorage.getItem(OLD_TEXT)).toBeNull()
  })
})

describe('the old choice of the host', () => {
  const save = (choice: unknown) => localStorage.setItem(OLD_CHOICE, typeof choice === 'string' ? choice : JSON.stringify(choice))

  it.each([
    ['the workflow before the skills', { workflow: 'deep', skills: ['fix'] }, { source: 'workflow', ref: 'deep' }],
    ['the only skill', { workflow: null, skills: ['fix'] }, { source: 'skill', ref: 'fix' }],
    ['the only skill with its path', { workflow: null, skills: [{ id: 'fix', path: '/skills/fix' }] }, { source: 'skill', ref: 'fix', path: '/skills/fix' }],
    ['nothing of several skills', { workflow: null, skills: ['fix', 'test'] }, null],
    ['nothing of a broken value', '{', null],
  ])('gives %s to each project, and goes', (_name, old, source) => {
    save(old)
    moveOldItemChoice(['shop', 'other'])
    expect(localStorage.getItem(OLD_CHOICE)).toBeNull()
    expect(openFormDraft(A).source).toEqual(source)
    expect(openFormDraft(form(issue(1), 'other')).source).toEqual(source)
    expect(openFormDraft(GENERAL).source).toBeNull()
  })

  it('does not replace a choice that the user made in between, also in another window', () => {
    save({ workflow: 'deep', skills: [] })
    const other = JSON.stringify({ ...readDraft('shop:items'), source: { source: 'skill', ref: 'mine' } })
    localStorage.setItem('cez-new-task-draft:shop:items', other)
    moveOldItemChoice(['shop', 'other'])
    expect(openFormDraft(A).source).toEqual({ source: 'skill', ref: 'mine' })
    expect(openFormDraft(form(issue(1), 'other')).source).toEqual({ source: 'workflow', ref: 'deep' })
  })

  it('is there before the list of projects, and stays for the other projects', () => {
    save({ workflow: 'deep', skills: [] })
    expect(openFormDraft(A).source).toEqual({ source: 'workflow', ref: 'deep' })
    expect(localStorage.getItem(OLD_CHOICE)).not.toBeNull()
    edit(A, { source: null })
    moveOldItemChoice(['shop', 'other'])
    expect(openFormDraft(B).source).toBeNull()
    expect(openFormDraft(form(issue(1), 'other')).source).toEqual({ source: 'workflow', ref: 'deep' })
  })

  it('stays while the host has no project', () => {
    save({ workflow: 'deep', skills: [] })
    moveOldItemChoice([])
    expect(localStorage.getItem(OLD_CHOICE)).not.toBeNull()
    moveOldItemChoice(['shop'])
    expect(localStorage.getItem(OLD_CHOICE)).toBeNull()
    expect(openFormDraft(A).source).toEqual({ source: 'workflow', ref: 'deep' })
  })

  it('stays when a write fails, for the next load of the page', () => {
    save({ workflow: 'deep', skills: [] })
    full()
    moveOldItemChoice(['shop'])
    expect(localStorage.getItem(OLD_CHOICE)).not.toBeNull()
    vi.restoreAllMocks()
    reload()
    expect(hasDraft('shop:items')).toBe(false)
    moveOldItemChoice(['shop'])
    expect(localStorage.getItem(OLD_CHOICE)).toBeNull()
    expect(openFormDraft(A).source).toEqual({ source: 'workflow', ref: 'deep' })
  })
})
