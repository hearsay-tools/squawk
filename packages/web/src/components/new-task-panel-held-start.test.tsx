import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { ACCOUNTS, CONFIG, heldJson, PROVIDERS_CONNECTED, REPO, serve, textarea, WORKFLOWS } from '@/routes/new-task.testkit'
import { ANSWERS, ASSIGNED, DEFAULT_ACCOUNT, hold, isWaiting, ITEM, OM_FIX, picker, pickerReady, press, REFERENCE, saveDraft, settle, startButton, startedAndClosed, status } from './new-task-panel-answers.testkit'
import { client, newTaskButton, open, openItem, openPanel, PROJECTS, ready, setUpPanel, start, starts, type } from './new-task-panel.testkit'

/** Start is pressed before all answers have landed, and the task starts when they are there. */

setUpPanel()

describe('a start before the answer', () => {
  const STRICT = { ...CONFIG, effectiveAllowWorkers: false, effectiveAllowMessaging: false, wakeLimit: 5 }

  it.each(ANSWERS)('waits for %s, and then starts one task with the shown text', async (answer) => {
    const release = hold(answer)
    await press()
    expect([textarea().readOnly, startButton().disabled]).toEqual([false, false])
    // A second click, and the shortcut pressed again and again.
    start()
    for (const repeat of [false, false, true]) fireEvent.keyDown(textarea(), { key: 'Enter', ctrlKey: true, repeat })
    release()
    await startedAndClosed()
    await settle()
    expect(starts().map(({ body }) => body)).toMatchObject([{ workflow: 'quick-task', task: 'My own text' }])
  })

  it('starts the draft of an item with its reference', async () => {
    const release = hold('workflows')
    await open()
    openItem('acme', ITEM)
    await ready()
    start()
    release()
    await startedAndClosed()
    expect(starts().map(({ body }) => body)).toMatchObject([{ task: REFERENCE }])
  })

  it('waits for the account that the draft names', async () => {
    saveDraft({ runner: 'claude', agentProfile: 'klaudiusz' })
    const release = hold('agentProfiles')
    await open()
    await openPanel()
    await pickerReady()
    start()
    expect(isWaiting()).toBe(true)
    release()
    await startedAndClosed()
    expect(starts().map(({ body }) => body)).toMatchObject([{ agentProfile: 'klaudiusz' }])
  })

  it('makes a plan when Plan first is on', async () => {
    const release = hold('workflows')
    await open()
    await openPanel()
    type('My own text')
    fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
    fireEvent.click(screen.getByRole('button', { name: 'Plan task' }))
    expect(status()).toContain('Planning starts when the form has loaded.')
    release()
    await screen.findByText('Proposed chain')
    expect(starts()).toHaveLength(0)
  })

  it('goes out on the next press after a change', async () => {
    const release = hold('workflows')
    await press()
    type('Another text')
    start()
    expect(isWaiting()).toBe(true)
    release()
    await startedAndClosed()
    expect(starts().map(({ body }) => body)).toMatchObject([{ task: 'Another text' }])
  })

  it('starts without the saved settings when they do not load', async () => {
    let refuse!: () => void
    const refused = new Promise<void>((resolve) => { refuse = resolve })
    serve({ scoped: true, projects: PROJECTS, uiState: async () => {
      await refused
      return new Response('{"error":"gone"}', { status: 404, headers: { 'content-type': 'application/json' } })
    } })
    await press()
    refuse()
    await startedAndClosed()
    expect(starts().map(({ body }) => body)).toMatchObject([{ task: 'My own text' }])
  })

  it('takes no template that lands after the press', async () => {
    const release = hold('uiState', ASSIGNED)
    localStorage.setItem('cez-new-task-draft:acme:items', JSON.stringify({ text: '', source: OM_FIX, draftVersion: 2 }))
    await open()
    openItem('acme', ITEM)
    await ready()
    expect(picker().textContent).toContain('om-fix')
    start()
    release()
    await startedAndClosed()
    expect(starts().map(({ body }) => body)).toMatchObject([{ task: REFERENCE, steps: [{ skill: 'om-fix' }] }])
  })

  it.each([['uiState', 'agentProfiles'], ['agentProfiles', 'uiState']] as const)('takes no template while it waits, when %s lands before %s', async (first, second) => {
    const answers = { uiState: heldJson(ASSIGNED), agentProfiles: heldJson(ACCOUNTS) }
    serve({ scoped: true, projects: PROJECTS, uiState: answers.uiState.fetch, agentProfiles: answers.agentProfiles.fetch })
    localStorage.setItem('cez-new-task-draft:acme:items', JSON.stringify({ text: '', source: OM_FIX, runner: 'claude', agentProfile: 'klaudiusz', draftVersion: 2 }))
    await open()
    openItem('acme', ITEM)
    await ready()
    start()
    const value = { uiState: ASSIGNED, agentProfiles: ACCOUNTS }[first]
    answers[first].release()
    await waitFor(() => expect(client.getQueryCache().getAll().some(({ state }) => JSON.stringify(state.data) === JSON.stringify(value))).toBe(true))
    await settle()
    expect([isWaiting(), textarea().value]).toEqual([true, REFERENCE])
    answers[second].release()
    await startedAndClosed()
    expect(starts().map(({ body }) => body)).toMatchObject([{ task: REFERENCE, agentProfile: 'klaudiusz' }])
  })

  it('shows and starts the saved workflow', async () => {
    saveDraft({ source: { source: 'workflow', ref: 'fix-and-verify' } })
    const release = hold('workflows')
    await open()
    await openPanel()
    expect(picker().textContent).toContain('fix-and-verify')
    start()
    release()
    await startedAndClosed()
    expect(starts().map(({ body }) => body)).toMatchObject([{ workflow: 'fix-and-verify' }])
  })

  it.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    ['account', { runner: 'claude', agentProfile: 'klaudiusz' }, { agentProfiles: DEFAULT_ACCOUNT }],
    ['access', { allowWorkers: true, allowMessaging: true, wakeLimit: 10 }, { config: STRICT }],
  ])('goes out when a default lands that the chosen %s overrides', async (_name, chosen, answers) => {
    saveDraft(chosen)
    const workflows = heldJson(WORKFLOWS)
    const [[name, value]] = Object.entries(answers) as [[string, unknown]]
    const answer = heldJson(value)
    serve({ scoped: true, projects: PROJECTS, workflows: workflows.fetch, [name]: answer.fetch })
    await press(null)
    answer.release()
    await waitFor(() => expect(client.getQueryCache().getAll().some(({ state }) => JSON.stringify(state.data) === JSON.stringify(value))).toBe(true))
    await settle()
    expect(isWaiting()).toBe(true)
    workflows.release()
    await startedAndClosed()
    expect(starts().map(({ body }) => body)).toMatchObject([chosen])
  })

  it('goes out when another branch is checked out and a base branch is saved', async () => {
    const release = hold('workflows')
    const saved = { ...REPO, baseBranch: 'develop' }
    await open()
    await openPanel()
    await waitFor(() => expect(client.getQueryData(['acme', 'repo'])).toBeDefined())
    act(() => { client.setQueryData(['acme', 'repo'], saved) })
    type('My own text')
    start()
    act(() => { client.setQueryData(['acme', 'repo'], { ...saved, info: { root: '/repo', branch: 'other' } }) })
    await settle()
    expect(isWaiting()).toBe(true)
    release()
    await startedAndClosed()
    expect(starts()).toHaveLength(1)
  })
})

it('Start stays disabled while the providers load', async () => {
  const providers = heldJson(PROVIDERS_CONNECTED)
  serve({ scoped: true, projects: PROJECTS, providerStatus: providers.fetch })
  saveDraft({})
  await open()
  fireEvent.click(newTaskButton())
  await waitFor(() => expect(startButton().disabled).toBe(true))
  start()
  providers.release()
  await ready()
  await settle()
  expect([isWaiting(), starts().length]).toEqual([false, 0])
})
