import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { expect } from 'vitest'

import { githubTaskRef } from '@/lib/github-task'
import type { NewTaskItem } from '@/lib/new-task-item'
import { ACCOUNTS, heldJson, serve, sourcePill, WORKFLOWS } from '@/routes/new-task.testkit'
import { closed, open, openPanel, PROJECTS, start, started, starts, type } from './new-task-panel.testkit'

/** A New task panel whose answers land late, its source picker, and a start that waits for them. */

export const ITEM: NewTaskItem = { kind: 'issue', number: 1, title: 'Header jumps', url: 'https://github.com/acme/shop/issues/1' }
export const REFERENCE = githubTaskRef(ITEM)
export const TEMPLATE = 'Follow the fix rules.'
export const ASSIGNED = { promptTemplates: [{ id: 'fix', label: 'Fix rules', text: TEMPLATE, skills: ['om-fix'] }] }
export const LINK = '/p/acme/new?skill=no-such-skill&ref=Linked%20text'
export const ANSWERS = ['workflows', 'uiState'] as const

export const OPTION = { id: 'review', group: 'run', kind: 'toggle', order: 10, label: 'Review', defaultValue: false, hint: 'Ask for review',
  slot: 'late-option-toggle', hintSlot: 'late-option-subtitle', title: 'Send', titleOn: 'Sent' }
export const toggle = () => document.querySelector<HTMLElement>('[data-slot="late-option-toggle"]')

/** Serve the page with one answer held. */
export function hold(name: 'workflows' | 'uiState' | 'agentProfiles', uiState: Record<string, unknown> = {}) {
  const answer = heldJson({ workflows: WORKFLOWS, uiState, agentProfiles: ACCOUNTS }[name])
  serve({ scoped: true, projects: PROJECTS, uiState, options: [OPTION], [name]: answer.fetch })
  return answer.release
}

export const picker = () => sourcePill() as HTMLButtonElement
export const pickerReady = () => waitFor(() => expect(picker().disabled).toBe(false))
export async function land(release: () => void) {
  expect(picker().disabled).toBe(true)
  release()
  await pickerReady()
}
export async function pick(skill: string) {
  await pickerReady()
  fireEvent.click(picker())
  await screen.findByPlaceholderText('search skills & workflows…')
  fireEvent.click(document.querySelector(`[data-slot="source-option"][data-source-ref="${skill}"]`)!)
  await waitFor(() => expect(picker().textContent).toContain(skill))
}
export const toastText = () => screen.findByText(/^Unknown skill/).then((toast) => toast.textContent)

export const status = () => document.querySelector('[data-slot="composer-status"]')?.textContent
export const startButton = () => screen.getByRole('button', { name: 'Start task' }) as HTMLButtonElement
export const isWaiting = () => startButton().getAttribute('aria-disabled') === 'true' && startButton().getAttribute('aria-busy') === 'true'
export const CHANGED = 'Not started, because the form changed. Check it and start again.'
export const OM_FIX = { source: 'skill', ref: 'om-fix' }
export const saveDraft = (draft: Record<string, unknown>) =>
  localStorage.setItem('cez-new-task-draft:acme', JSON.stringify({ text: 'My own text', draftVersion: 2, ...draft }))
/** Everything that would start the task has had its turn. */
export const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await act(async () => { await Promise.resolve() }) }

/** The close of the panel is a step of the history. It must land before the next test. */
export const startedAndClosed = async () => {
  await started()
  await closed()
}

/** The panel with a text, and Start pressed. */
export async function press(text: string | null = 'My own text') {
  await open()
  await openPanel()
  if (text !== null) type(text)
  start()
  expect(isWaiting()).toBe(true)
  expect(status()).toBe('Your task starts when the form has loaded. Change or close the form to cancel.')
  expect(starts()).toHaveLength(0)
}

/** The project has a default account. */
export const DEFAULT_ACCOUNT = { ...ACCOUNTS, projectSelections: { acme: { claude: 'default' } } }
