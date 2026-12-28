import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { githubTaskRef } from '@/lib/github-task'
import type { NewTaskItem } from '@/lib/new-task-item'
import { ACCOUNTS, heldJson, serve, sourcePill, textarea, WORKFLOWS } from '@/routes/new-task.testkit'
import { attached, open, openItem, openPanel, paste, PROJECTS, ready, setUpPanel, start, started, starts, type } from './new-task-panel.testkit'

/** Each answer here lands only after the user changed the form. It must not undo the change. */

setUpPanel()

const ITEM: NewTaskItem = { kind: 'issue', number: 1, title: 'Header jumps', url: 'https://github.com/acme/shop/issues/1' }
const REFERENCE = githubTaskRef(ITEM)
const TEMPLATE = 'Follow the fix rules.'
const ASSIGNED = { promptTemplates: [{ id: 'fix', label: 'Fix rules', text: TEMPLATE, skills: ['om-fix'] }] }
const LINK = '/p/acme/new?skill=no-such-skill&ref=Linked%20text'
const EDITS = [['cleared', ''], ['typed', 'My own text']] as const
const ANSWERS = ['workflows', 'uiState'] as const

const OPTION = { id: 'review', group: 'run', kind: 'toggle', order: 10, label: 'Review', defaultValue: false, hint: 'Ask for review',
  slot: 'late-option-toggle', hintSlot: 'late-option-subtitle', title: 'Send', titleOn: 'Sent' }
const toggle = () => document.querySelector<HTMLElement>('[data-slot="late-option-toggle"]')

/** Serve the page with one answer held. */
function hold(name: 'workflows' | 'uiState' | 'agentProfiles', uiState: Record<string, unknown> = {}) {
  const answer = heldJson({ workflows: WORKFLOWS, uiState, agentProfiles: ACCOUNTS }[name])
  serve({ scoped: true, projects: PROJECTS, uiState, options: [OPTION], [name]: answer.fetch })
  return answer.release
}

const picker = () => sourcePill() as HTMLButtonElement
const pickerReady = () => waitFor(() => expect(picker().disabled).toBe(false))
async function land(release: () => void) {
  expect(picker().disabled).toBe(true)
  release()
  await pickerReady()
}
async function pick(skill: string) {
  await pickerReady()
  fireEvent.click(picker())
  await screen.findByPlaceholderText('search skills & workflows…')
  fireEvent.click(document.querySelector(`[data-slot="source-option"][data-source-ref="${skill}"]`)!)
  await waitFor(() => expect(picker().textContent).toContain(skill))
}
const toastText = () => screen.findByText(/^Unknown skill/).then((toast) => toast.textContent)
const UNKNOWN = (rest: string) => `Unknown skill "no-such-skill" — ${rest}`

describe.each(ANSWERS)('with %s held', (answer) => {
  it.each(EDITS)('the text of an item that the user %s stays', async (_name, text) => {
    const release = hold(answer)
    await open()
    openItem('acme', ITEM)
    await ready()
    expect(textarea().value).toBe(REFERENCE)
    type(text)
    await land(release)
    expect(textarea().value).toBe(text)
  })

  it.each(EDITS)('the text that the user %s stays when the skill has a template', async (_name, text) => {
    localStorage.setItem('cez-new-task-draft:acme', JSON.stringify({ text: 'Old text', source: { source: 'skill', ref: 'om-fix' }, draftVersion: 2 }))
    const release = hold(answer, ASSIGNED)
    await open()
    await openPanel()
    expect(textarea().value).toBe('Old text')
    type(text)
    await land(release)
    expect(textarea().value).toBe(text)
  })

  it.each(EDITS)('the text of a link that the user %s stays when the skill has a template', async (_name, text) => {
    const release = hold(answer, ASSIGNED)
    await open('/p/acme/new?skill=om-fix&ref=Linked%20text')
    await ready()
    expect(textarea().value).toBe('Linked text')
    type(text)
    await land(release)
    expect(textarea().value).toBe(text)
  })

  it.each(EDITS)('the text of a link with an unknown skill that the user %s stays', async (_name, text) => {
    const release = hold(answer)
    await open(LINK)
    await ready()
    type(text)
    await land(release)
    expect(await toastText()).toBe(UNKNOWN('no skill selected; review before starting'))
    expect(textarea().value).toBe(text)
    expect(picker().dataset.sourceKind).toBe('none')
  })
})

describe('a link with an unknown skill', () => {
  it('starts the text that the user typed, without the unknown skill', async () => {
    const release = hold('workflows')
    await open(LINK)
    await ready()
    type('My own text')
    await land(release)
    await toastText()
    start()
    await started()
    expect(starts()[0]!.body).toMatchObject({ workflow: 'quick-task', task: 'My own text' })
  })

  it.each([['a typed text', 'My own text'], ['the text of the link', null]])('keeps the skill that the user chose, with %s', async (_name, text) => {
    const release = hold('agentProfiles')
    await open(LINK)
    await ready()
    if (text !== null) type(text)
    await pick('deploy')
    release()
    expect(await toastText()).toBe(UNKNOWN('your own choice stays; review before starting'))
    expect(textarea().value).toBe(text ?? 'Linked text')
    expect(picker().textContent).toContain('deploy')
  })

  it.each<[string, () => void | Promise<unknown>]>([
    ['the text', () => type('My own text')],
    ['a setting', () => { fireEvent.click(screen.getByRole('radio', { name: 'Plan first' })) }],
    ['the files', async () => {
      paste()
      await waitFor(() => expect(attached()).not.toBeNull())
    }],
    ['an option of a plugin', async () => {
      await waitFor(() => expect(toggle()).not.toBeNull())
      fireEvent.click(toggle()!)
    }],
    ['nothing, after a click into it', () => { fireEvent.pointerDown(textarea()) }],
    ['nothing, after a key in it', () => { fireEvent.keyDown(textarea(), { key: 'ArrowLeft' }) }],
  ])('leaves the focus in the text after the user changed %s', async (_name, change) => {
    const release = hold('workflows')
    await open(LINK)
    await ready()
    await act(async () => { await change() })
    textarea().focus()
    await land(release)
    await toastText()
    expect(document.activeElement).toBe(textarea())
  })

  it('leaves the focus in the skill search that the user opened', async () => {
    const release = hold('agentProfiles')
    await open(LINK)
    await ready()
    await pickerReady()
    fireEvent.click(picker())
    const search = await screen.findByPlaceholderText('search skills & workflows…')
    search.focus()
    release()
    await toastText()
    expect(document.activeElement).toBe(search)
  })

  it('leaves the focus on the page beside the form', async () => {
    const release = hold('workflows')
    await open(LINK)
    await ready()
    const beside = screen.getByRole('button', { name: 'On the page' })
    beside.focus()
    await land(release)
    await toastText()
    expect(document.activeElement).toBe(beside)
  })

  it('moves the focus to Start in a form that the user did not use', async () => {
    const release = hold('workflows')
    await open(LINK)
    await ready()
    await land(release)
    expect(await toastText()).toBe(UNKNOWN('prefilled for quick-task; review and press Start'))
    expect(textarea().value).toBe('Use the "no-such-skill" skill on: Linked text')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Start task' }))
  })
})

it('a later choice of a skill fills a cleared text', async () => {
  const release = hold('workflows', ASSIGNED)
  await open()
  openItem('acme', ITEM)
  await ready()
  type('')
  await land(release)
  await pick('om-fix')
  await waitFor(() => expect(textarea().value).toBe(`${REFERENCE}\n\n${TEMPLATE}`))
})

it('a start before the answer is refused, and keeps the text', async () => {
  const release = hold('workflows')
  await open()
  openItem('acme', ITEM)
  await ready()
  type('My own text')
  start()
  await waitFor(() => expect(document.querySelector('[data-slot="composer-status"]')?.textContent).toContain('Still loading workflows'))
  await land(release)
  expect([textarea().value, starts().length]).toEqual(['My own text', 0])
})
