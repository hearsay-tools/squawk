import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { githubTaskRef } from '@/lib/github-task'
import type { NewTaskItem } from '@/lib/new-task-item'
import { hasUnsavedPageInput, hasUnsentInput, trackTyping } from '@/lib/version-reload'
import { requests, serve, sourcePill, textarea } from '@/routes/new-task.testkit'

import { closed, open, openItem, PROJECTS, ready, setUpPanel, start, started, starts, type } from './new-task-panel.testkit'

setUpPanel()

const ITEM: NewTaskItem = { kind: 'issue', number: 1, title: 'Header jumps', url: 'https://github.com/acme/shop/issues/1' }
const REFERENCE = githubTaskRef(ITEM)
const below = (...texts: string[]) => [REFERENCE, ...texts].join('\n\n')

async function show(uiState: Record<string, unknown> = {}) {
  serve({ scoped: true, projects: PROJECTS, uiState })
  await open()
  openItem('acme', ITEM)
  await waitFor(() => expect(textarea().value).toBe(REFERENCE))
  await ready()
  await waitFor(() => expect((sourcePill() as HTMLButtonElement).disabled).toBe(false))
}

const option = (id: string) => document.querySelector<HTMLElement>(`[data-slot="prompt-template-option"][data-template="${id}"]`)
async function openTemplates() {
  fireEvent.click(screen.getByRole('button', { name: 'Insert a prompt template' }))
  await screen.findByPlaceholderText('search templates…')
}
async function insert(id: string) {
  await openTemplates()
  fireEvent.click(await waitFor(() => { const row = option(id); expect(row).not.toBeNull(); return row! }))
  await waitFor(() => expect(option(id)).toBeNull())
}
const row = (ref: string) => document.querySelector<HTMLElement>(`[data-slot="source-option"][data-source-ref="${ref}"]`)
async function openSources() {
  fireEvent.click(sourcePill())
  await screen.findByPlaceholderText('search skills & workflows…')
}
async function pick(ref: string) {
  await openSources()
  fireEvent.click(row(ref)!)
  await waitFor(() => expect(row(ref)).toBeNull())
}

describe('templates in the text of an item', () => {
  const ASSIGNED = { promptTemplates: [{ id: 'assigned', label: 'Fix rules', text: 'Follow the fix rules.', skills: ['om-fix'] }] }

  it('go below the reference, one after the other, at the caret that the panel puts at its end', async () => {
    await show()
    const tests = 'Also add or update tests covering this change.'
    await insert('add-tests')
    expect(textarea().value).toBe(below(tests))
    await insert('update-docs')
    expect(textarea().value).toBe(below(tests, 'Also update any relevant documentation or comments.'))
  })

  it('go to the caret of a text that the user changed', async () => {
    await show()
    type('ALPHA OMEGA')
    textarea().focus()
    textarea().setSelectionRange(5, 5)
    await insert('add-tests')
    expect(textarea().value).toBe('ALPHA\n\nAlso add or update tests covering this change.\n\nOMEGA')
  })

  it('are those of the settings, and the search reads their text', async () => {
    await show({ promptTemplates: [{ id: 'one', label: 'Mine', text: 'Custom instructions.' }, { id: 'two', label: 'Other', text: 'Something else.' }] })
    await openTemplates()
    const shown = () => [...document.querySelectorAll('[data-slot="prompt-template-option"]')].map((element) => element.getAttribute('data-template'))
    expect(shown()).toEqual(['one', 'two'])
    fireEvent.change(screen.getByPlaceholderText('search templates…'), { target: { value: 'custom instructions' } })
    await waitFor(() => expect(shown()).toEqual(['one']))
  })

  it('of a skill come and go with the skill, below the reference, and the start counts the skill', async () => {
    await show({ ...ASSIGNED, skillUsage: { 'om-fix': 2 } })
    await pick('om-fix')
    await waitFor(() => expect(textarea().value).toBe(below('Follow the fix rules.')))
    await pick('deploy')
    await waitFor(() => expect(textarea().value).toBe(REFERENCE))
    await pick('om-fix')
    await waitFor(() => expect(textarea().value).toBe(below('Follow the fix rules.')))
    start()
    await closed()
    expect(starts()[0]!.body).toMatchObject({ task: below('Follow the fix rules.'), steps: [{ skill: 'om-fix' }] })
    await waitFor(() => expect(requests.find(({ method, url }) => method === 'PUT' && url.endsWith('/ui-state'))?.body)
      .toMatchObject({ skillUsage: { 'om-fix': 3 } }))
  })

  it('of a skill never replace a text of the user', async () => {
    await show(ASSIGNED)
    type('My own words')
    await pick('om-fix')
    expect(sourcePill().textContent).toContain('om-fix')
    expect(textarea().value).toBe('My own words')
  })
})

it('shows what a skill does without choosing it', async () => {
  await show()
  await openSources()
  fireEvent.click(row('om-fix')!.querySelector('[data-slot="source-skill-view"]')!)
  await waitFor(() => expect(document.querySelector('[data-slot="skill-preview"] [data-slot="skill-detail"]')?.textContent).toContain('om-fix'))
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
  await waitFor(() => expect(sourcePill().getAttribute('data-source-kind')).toBe('none'))
})

it.each([['Shift+Enter', { shiftKey: true }, 0], ['Ctrl+Enter', { ctrlKey: true }, 1]])('%s in the text starts %d task', async (_name, keys, count) => {
  await show()
  await act(async () => { fireEvent.keyDown(textarea(), { key: 'Enter', ...keys }) })
  if (count > 0) await started()
  expect(starts()).toHaveLength(count)
  if (count > 0) await closed()
})

describe('the reload of the page on an update', () => {
  const refuse = () => {
    for (const method of ['getItem', 'setItem', 'removeItem'] as const) {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => { throw new DOMException('refused', 'QuotaExceededError') })
    }
  }
  const write = (value: string) => { fireEvent.focusIn(textarea()); fireEvent.input(textarea(), { target: { value } }) }
  let stop = () => {}
  beforeEach(() => { stop = trackTyping() })
  afterEach(() => stop())

  it('does not wait for a reference that nobody changed, also without a storage', async () => {
    refuse()
    await show()
    expect([hasUnsavedPageInput(), hasUnsentInput()]).toEqual([false, false])
  })

  it('waits for a text that the storage refused, until a task takes it', async () => {
    await show()
    write('Saved')
    expect(hasUnsentInput()).toBe(false)
    refuse()
    write('Not saved')
    expect(hasUnsentInput()).toBe(true)
    start()
    await closed()
    expect([hasUnsavedPageInput(), hasUnsentInput()]).toEqual([false, false])
  })
})
