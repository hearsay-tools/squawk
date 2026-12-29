import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import type { RepoResponse } from '@open-mercato/cezar-api-client'
import { ACCOUNTS, CONFIG, heldJson, pickFrom, PROVIDERS_MULTI, REPO, serve, textarea, WORKFLOWS } from '@/routes/new-task.testkit'
import { ASSIGNED, CHANGED, DEFAULT_ACCOUNT, hold, isWaiting, ITEM, land, LINK, OM_FIX, OPTION, pick, pickerReady, press, REFERENCE, saveDraft, settle, startButton, startedAndClosed, status, TEMPLATE, toastText, toggle } from './new-task-panel-answers.testkit'
import { attached, client, closed, go, open, openItem, openPanel, paste, PROJECTS, ready, setUpPanel, start, starts, type } from './new-task-panel.testkit'

/** Start is pressed before all answers have landed, and the form changes or closes first. */

setUpPanel()

describe('a start before the answer', () => {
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
