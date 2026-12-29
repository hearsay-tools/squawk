import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import type { RepoResponse } from '@open-mercato/cezar-api-client'
import { githubTaskRef } from '@/lib/github-task'
import type { NewTaskItem } from '@/lib/new-task-item'
import { ACCOUNTS, CONFIG, heldJson, pickFrom, PROVIDERS_CONNECTED, PROVIDERS_MULTI, REPO, serve, sourcePill, textarea, WORKFLOWS } from '@/routes/new-task.testkit'
import { attached, client, closed, go, newTaskButton, open, openItem, openPanel, paste, PROJECTS, ready, setUpPanel, start, started, starts, type } from './new-task-panel.testkit'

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

const status = () => document.querySelector('[data-slot="composer-status"]')?.textContent
const startButton = () => screen.getByRole('button', { name: 'Start task' }) as HTMLButtonElement
const isWaiting = () => startButton().getAttribute('aria-disabled') === 'true' && startButton().getAttribute('aria-busy') === 'true'
const CHANGED = 'Not started, because the form changed. Check it and start again.'
const OM_FIX = { source: 'skill', ref: 'om-fix' }
const saveDraft = (draft: Record<string, unknown>) =>
  localStorage.setItem('cez-new-task-draft:acme', JSON.stringify({ text: 'My own text', draftVersion: 2, ...draft }))
/** Everything that would start the task has had its turn. */
const settle = async () => { for (let turn = 0; turn < 5; turn += 1) await act(async () => { await Promise.resolve() }) }

/** The close of the panel is a step of the history. It must land before the next test. */
const startedAndClosed = async () => {
  await started()
  await closed()
}

describe('a start before the answer', () => {
  /** The panel with a text, and Start pressed. */
  async function press(text: string | null = 'My own text') {
    await open()
    await openPanel()
    if (text !== null) type(text)
    start()
    expect(isWaiting()).toBe(true)
    expect(status()).toBe('Your task starts when the form has loaded. Change or close the form to cancel.')
    expect(starts()).toHaveLength(0)
  }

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

  it.each<[string, () => void | Promise<unknown>]>([
    ['the text', () => type('Another text')],
    ['a setting', () => { fireEvent.click(document.querySelector('[data-slot="worktree-toggle"]')!) }],
    ['the mode', () => { fireEvent.click(screen.getByRole('radio', { name: 'Plan first' })) }],
    ['the files', async () => {
      paste()
      await waitFor(() => expect(attached()).not.toBeNull())
    }],
    ['an option of a plugin', async () => {
      await waitFor(() => expect(toggle()).not.toBeNull())
      fireEvent.click(toggle()!)
    }],
  ])('is cancelled when the user changes %s', async (_name, change) => {
    const release = hold('workflows')
    await press()
    await act(async () => { await change() })
    await waitFor(() => expect(status()).toBe(CHANGED))
    // It says so while the user types on.
    type('A longer text')
    expect(status()).toBe(CHANGED)
    await land(release)
    await settle()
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

  it.each([
    ['Close', () => { fireEvent.click(screen.getByRole('button', { name: 'Close' })) }],
    ['Escape on the pressed button', () => {
      startButton().focus()
      fireEvent.keyDown(startButton(), { key: 'Escape' })
    }],
    ['another project', () => { act(() => { void go('/p/other/needs-you') }) }],
  ])('is cancelled by %s, and the text stays', async (_name, leave) => {
    const release = hold('workflows')
    await press()
    leave()
    await closed()
    release()
    await settle()
    expect(starts()).toHaveLength(0)
    act(() => { void go('/p/acme/needs-you') })
    await openPanel()
    await pickerReady()
    expect([textarea().value, isWaiting(), starts().length]).toEqual(['My own text', false, 0])
  })

  it('is cancelled when the user leaves the full page', async () => {
    const release = hold('workflows')
    await open('/p/acme/new')
    await ready()
    type('My own text')
    start()
    act(() => { void go('/p/acme/needs-you') })
    release()
    await settle()
    expect(starts()).toHaveLength(0)
  })

  it('says why when the workflows do not load, keeps the text, and tries again on the next press', async () => {
    let refuse!: () => void
    const refused = new Promise<void>((resolve) => { refuse = resolve })
    let broken = true
    serve({ scoped: true, projects: PROJECTS, workflows: async () => {
      if (broken) await refused
      return new Response(JSON.stringify(broken ? { error: 'The workflow folder cannot be read' } : WORKFLOWS), { status: broken ? 404 : 200, headers: { 'content-type': 'application/json' } })
    } })
    await press()
    refuse()
    await waitFor(() => expect(status()).toBe('The workflows did not load, so nothing started. The workflow folder cannot be read'))
    expect([textarea().value, starts().length, isWaiting()]).toEqual(['My own text', 0, false])
    broken = false
    start()
    await startedAndClosed()
    await settle()
    expect(starts()).toHaveLength(1)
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

  it('is cancelled by another skill while it waits for the account, and the skill brings its template', async () => {
    const accounts = heldJson(ACCOUNTS)
    serve({ scoped: true, projects: PROJECTS, uiState: ASSIGNED, agentProfiles: accounts.fetch })
    localStorage.setItem('cez-new-task-draft:acme:items', JSON.stringify({ text: '', runner: 'claude', agentProfile: 'klaudiusz', draftVersion: 2 }))
    await open()
    openItem('acme', ITEM)
    await ready()
    await pickerReady()
    start()
    expect(isWaiting()).toBe(true)
    await pick('om-fix')
    await waitFor(() => expect(textarea().value).toContain(TEMPLATE))
    expect(status()).toBe(CHANGED)
    accounts.release()
    await settle()
    expect(starts()).toHaveLength(0)
  })

  it.each<[string, () => unknown]>([
    ['another skill with the same template', () => pick('deploy')],
    ['a setting', () => { fireEvent.click(document.querySelector('[data-slot="worktree-toggle"]')!) }],
  ])('applies the template that landed while it waited when %s cancels it', async (_name, change) => {
    const uiState = heldJson({ promptTemplates: [{ ...ASSIGNED.promptTemplates[0], skills: ['om-fix', 'deploy'] }] })
    const accounts = heldJson(ACCOUNTS)
    serve({ scoped: true, projects: PROJECTS, uiState: uiState.fetch, agentProfiles: accounts.fetch })
    localStorage.setItem('cez-new-task-draft:acme:items', JSON.stringify({ text: '', source: OM_FIX, runner: 'claude', agentProfile: 'klaudiusz', draftVersion: 2 }))
    await open()
    openItem('acme', ITEM)
    await ready()
    start()
    uiState.release()
    await pickerReady()
    await settle()
    expect([isWaiting(), textarea().value]).toEqual([true, REFERENCE])
    await act(async () => { await change() })
    await waitFor(() => expect(textarea().value).toContain(TEMPLATE))
    expect(status()).toBe(CHANGED)
    accounts.release()
    await settle()
    expect(starts()).toHaveLength(0)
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

  it.each([
    ['workflow', { workflows: [WORKFLOWS.workflows[0]!], issues: [] }, WORKFLOWS.workflows[1]!.name],
    ['access of the workflow', { workflows: [WORKFLOWS.workflows[0]!, { ...WORKFLOWS.workflows[1]!, allowWorkers: false }], issues: [] }, WORKFLOWS.workflows[1]!.name],
    ['delegation of the workflow', { workflows: [WORKFLOWS.workflows[0]!, { ...WORKFLOWS.workflows[1]!, spawnGrant: { kinds: ['shared'], live: 1 } }], issues: [] }, WORKFLOWS.workflows[1]!.name],
  ])('is cancelled when the answer changes the shown %s', async (_name, workflows, ref) => {
    saveDraft({ source: { source: 'workflow', ref } })
    const answer = heldJson(workflows)
    serve({ scoped: true, projects: PROJECTS, workflows: answer.fetch })
    await press(null)
    await land(answer.release)
    await waitFor(() => expect(status()).toBe(CHANGED))
    await settle()
    expect([textarea().value, starts().length]).toEqual(['My own text', 0])
  })

  it('is cancelled when a saved setting lands and changes the runner', async () => {
    const workflows = heldJson(WORKFLOWS)
    const config = heldJson({ ...CONFIG, defaultRunner: 'codex' })
    serve({ scoped: true, projects: PROJECTS, providerStatus: PROVIDERS_MULTI, workflows: workflows.fetch, config: config.fetch })
    await press()
    config.release()
    await waitFor(() => expect(status()).toBe(CHANGED))
    await land(workflows.release)
    await settle()
    expect(starts()).toHaveLength(0)
  })

  it('is cancelled when a plugin option that is on by default lands', async () => {
    const workflows = heldJson(WORKFLOWS)
    const options = heldJson([{ ...OPTION, defaultValue: true }])
    serve({ scoped: true, projects: PROJECTS, workflows: workflows.fetch, options: options.fetch })
    await press()
    options.release()
    await waitFor(() => expect(status()).toBe(CHANGED))
    await land(workflows.release)
    await settle()
    expect(starts()).toHaveLength(0)
  })

  it('is cancelled by another base branch before its save is answered', async () => {
    const release = hold('workflows')
    await press()
    const base = await waitFor(() => screen.getByRole('button', { name: /^Base branch/ }))
    // The save is answered later, and every read still names the old branch.
    await pickFrom(base, 'develop')
    expect(status()).toBe(CHANGED)
    await land(release)
    await settle()
    expect(starts()).toHaveLength(0)
  })

  it.each<[string, boolean, RepoResponse]>([
    ['a saved base branch', true, { ...REPO, baseBranch: 'develop' }],
    ['only the checked-out branch', false, REPO],
  ])('with %s landing after the press, cancelled is %s', async (_name, cancelled, repo) => {
    const workflows = heldJson(WORKFLOWS)
    const answer = heldJson(repo)
    serve({ scoped: true, projects: PROJECTS, workflows: workflows.fetch, repo: answer.fetch })
    await press()
    answer.release()
    await waitFor(() => expect(document.querySelector('[data-slot="base-pill"]')).not.toBeNull())
    expect(status() === CHANGED).toBe(cancelled)
    workflows.release()
    if (!cancelled) return startedAndClosed()
    await pickerReady()
    await settle()
    expect(starts()).toHaveLength(0)
  })

  it('is cancelled by a second checked-out branch when both land after the press, not by a pick of the same base', async () => {
    const workflows = heldJson(WORKFLOWS)
    const repo = heldJson(REPO)
    serve({ scoped: true, projects: PROJECTS, workflows: workflows.fetch, repo: repo.fetch })
    await press()
    repo.release()
    await pickFrom(await waitFor(() => screen.getByRole('button', { name: /^Base branch/ })), 'follow checked-out branch (main)')
    expect(isWaiting()).toBe(true)
    act(() => { client.setQueryData(['acme', 'repo'], { ...REPO, info: { root: '/repo', branch: 'develop' } }) })
    await waitFor(() => expect(status()).toBe(CHANGED))
    await land(workflows.release)
    await settle()
    expect(starts()).toHaveLength(0)
  })

  it.each([
    ['the checked-out branch', ['acme', 'repo'], { ...REPO, info: { root: '/repo', branch: 'develop' } }],
    ['the text of an option that is on', ['acme', 'new-task-options', null], [{ ...OPTION, defaultValue: true, hint: 'Ask two reviewers' }]],
  ])('is cancelled when a later read changes %s', async (_name, key, next) => {
    const release = heldJson(WORKFLOWS)
    serve({ scoped: true, projects: PROJECTS, workflows: release.fetch, options: [{ ...OPTION, defaultValue: true }] })
    await open()
    await openPanel()
    await waitFor(() => expect([toggle(), document.querySelector('[data-slot="base-pill"]')]).not.toContain(null))
    type('My own text')
    start()
    expect(isWaiting()).toBe(true)
    expect(client.getQueryData(key)).toBeDefined()
    act(() => { client.setQueryData(key, next) })
    await waitFor(() => expect(status()).toBe(CHANGED))
    await land(release.release)
    await settle()
    expect(starts()).toHaveLength(0)
  })

  it.each<[string, Partial<typeof CONFIG>]>([
    ['locks the model', { modelsLocked: true }],
    ['turns workers off', { effectiveAllowWorkers: false }],
    ['turns messages off', { effectiveAllowMessaging: false }],
    ['has another wake-up limit', { wakeLimit: 5 }],
  ])('is cancelled when a saved setting %s', async (_name, setting) => {
    const workflows = heldJson(WORKFLOWS)
    const config = heldJson({ ...CONFIG, ...setting })
    serve({ scoped: true, projects: PROJECTS, workflows: workflows.fetch, config: config.fetch })
    await press()
    config.release()
    await waitFor(() => expect(status()).toBe(CHANGED))
    await land(workflows.release)
    await settle()
    expect(starts()).toHaveLength(0)
  })

  const DEFAULT_ACCOUNT = { ...ACCOUNTS, projectSelections: { acme: { claude: 'default' } } }
  const STRICT = { ...CONFIG, effectiveAllowWorkers: false, effectiveAllowMessaging: false, wakeLimit: 5 }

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

  it('is cancelled when the saved base branch is cleared', async () => {
    const release = hold('workflows')
    await open()
    await openPanel()
    await waitFor(() => expect(client.getQueryData(['acme', 'repo'])).toBeDefined())
    act(() => { client.setQueryData(['acme', 'repo'], { ...REPO, baseBranch: 'develop' }) })
    type('My own text')
    start()
    expect(isWaiting()).toBe(true)
    act(() => { client.setQueryData(['acme', 'repo'], REPO) })
    await waitFor(() => expect(status()).toBe(CHANGED))
    await land(release)
    await settle()
    expect(starts()).toHaveLength(0)
  })

  it.each<[string, Record<string, unknown>, unknown]>([
    ['the chosen account does not exist', { runner: 'claude', agentProfile: 'gone' }, DEFAULT_ACCOUNT],
    ['no account is chosen and the default account lands', {}, DEFAULT_ACCOUNT],
    ['the chosen account and the default account are the same one, which does not exist', { runner: 'claude', agentProfile: 'gone' }, { ...ACCOUNTS, projectSelections: { acme: { claude: 'gone' } } }],
  ])('is cancelled when %s', async (_name, chosen, value) => {
    saveDraft(chosen)
    const workflows = heldJson(WORKFLOWS)
    const accounts = heldJson(value)
    serve({ scoped: true, projects: PROJECTS, workflows: workflows.fetch, agentProfiles: accounts.fetch })
    await press(null)
    accounts.release()
    await waitFor(() => expect(status()).toBe(CHANGED))
    await land(workflows.release)
    await settle()
    expect(starts()).toHaveLength(0)
  })

  it('is cancelled when a link turns out to name an unknown skill', async () => {
    const release = hold('workflows')
    await open(LINK)
    await ready()
    start()
    await land(release)
    await toastText()
    await waitFor(() => expect(status()).toBe(CHANGED))
    await settle()
    expect(starts()).toHaveLength(0)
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
