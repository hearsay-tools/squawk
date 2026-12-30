import { QueryClientProvider, onlineManager } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import type { ProjectListEntry, ProjectsResponse } from '@open-mercato/cezar-api-client'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import { createQueryClient } from '@/api/query-client'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { AppShellContainer } from '@/components/app-shell-container'
import { ThemeProvider } from '@/components/theme-provider'
import { ProjectRouteMatcherContext } from '@/lib/project-route-matcher'
import { AppRoutes, matchProjectRoute } from '@/routes'
import { newTaskContentKey, readNewTaskContent, resetNewTaskContent, updateNewTaskContent } from '@/lib/new-task-content'
import { Toaster } from '@/components/ui/toaster'
import { holdFiles, takeFiles } from '@/routes/new-task-controller'
import { PLAN, PROVIDERS_CONNECTED, PROVIDERS_MULTI, REPO, SKILLS, WORKFLOWS } from '@/routes/new-task.testkit'
import { readDraft, resetDraft, writeDraft } from '@/routes/new-task-draft'
import { BUNDLED_FEATURE_CAPABILITIES } from '@/test/capabilities.testkit'
import { deliverQueries } from '@/test/deliver-queries'
import { installApiRoutes, jsonResponse, pendingResponse, type InstalledApiRoutes } from '@/test/fetch-routes'
import { makeHostRunSummary } from '@/test/multi-host.testkit'
import { bundledNavigation } from '@/test/navigation.testkit'
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { WORKSPACE_CONFIG } from '@/test/workspace-config.testkit'

const project = (id: string): ProjectListEntry => ({
  id, name: id, root: `/home/me/${id}`, addedAt: '', lastOpenedAt: '', source: 'local', status: 'ok',
  forge: 'github', repoUrl: `https://github.com/acme/${id}`,
})
const REGISTRY: ProjectsResponse = { projects: [project('boot'), project('shop')], bootProject: 'boot', projectsDir: '~/projects' }
const HEALTH = {
  navigation: bundledNavigation(), cockpitScreens: [], version: '0.0.0-test', repoRoot: '/home/me/boot', repo: null,
  checks: [], defaultRunner: 'claude', forge: null, projects: [], bootProject: 'boot',
  capabilities: { ...BUNDLED_FEATURE_CAPABILITIES, localHandoff: true, settingsAdmin: true, remoteSettingsAdmin: false },
}
const GITHUB = { available: true, repo: 'acme/shop', syncedAt: '2026-07-21T13:00:00.000Z', issues: [], prs: [], labelColors: {} }

let api: InstalledApiRoutes
/** The answer of `GET /api/v1/projects`. Each test sets it. */
const list = vi.fn<() => Response | Promise<Response>>()
const refused = (status = 403) => jsonResponse({ error: 'Unavailable' }, status)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 6, 21, 14) })
  resetDraft()
  resetNewTaskContent()
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
  list.mockReset().mockImplementation(() => refused())
  api = installApiRoutes([
    { path: '/api/v1/projects', respond: () => list() },
    { path: '/api/v1/workspace/config', respond: () => jsonResponse(WORKSPACE_CONFIG) },
    { path: /^\/api\/v1(\/p\/[^/]+)?\/run-summaries/, respond: () => jsonResponse([]) },
    { path: /^\/api\/v1\/p\/[^/]+\/github\?/, respond: () => jsonResponse(GITHUB) },
  ], { unmatched: pendingResponse })
})

afterEach(() => {
  cleanup()
  api.restore()
  vi.useRealTimers()
  setApiScope(null)
  vi.unstubAllGlobals()
  localStorage.clear()
})

function Probe() {
  const { pathname } = useLocation()
  const navigate = useNavigate()
  return <><output data-testid="path">{pathname}</output><button onClick={() => navigate('/p/boot/working')}>Go to boot</button></>
}

function open(entry: string, { registry, health = HEALTH }: { registry?: ProjectsResponse; health?: typeof HEALTH | null } = {}) {
  const client = createQueryClient()
  if (health) client.setQueryData(queryKeys.health, health)
  if (registry) client.setQueryData(workspaceQueryKeys.projects, registry)
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[entry]}>
          <ProjectRouteMatcherContext.Provider value={matchProjectRoute}>
            <AppShellContainer><AppRoutes /></AppShellContainer>
            <Probe />
            <Toaster />
          </ProjectRouteMatcherContext.Provider>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>,
  )
  return client
}

const banner = () => document.querySelector<HTMLElement>('[data-slot="project-list-banner"]')
const button = () => banner()!.querySelector('button')!
const path = () => screen.getByTestId('path').textContent
/** The phone bar names every station the project has. */
const intake = () => document.querySelector('a[href="/p/shop/github"]')

it.each([
  'needs-you', 'working', 'finished', 'new', 'git', 'github', 'github/prs/7', 'skills', 'workflows',
  'tasks/abc', 'tasks/abc/changes', 'settings', 'settings/worktrees',
])('says once on /p/shop/%s that the list is unavailable, with one Retry and one read', async page => {
  open(`/p/shop/${page}`)
  await waitFor(() => expect(banner()).not.toBeNull())
  await act(() => vi.dynamicImportSettled())
  expect(banner()!.textContent).toContain('Could not read the project list.')
  expect(screen.getAllByRole('button', { name: /^Retry/ })).toEqual([button()])
  expect(list).toHaveBeenCalledTimes(1)
})

it('reads the list once for each Retry, keeps the page, and restores GitHub after a success', async () => {
  open('/p/shop/new')
  await waitFor(() => expect(banner()).not.toBeNull())
  const text = () => screen.getByLabelText<HTMLTextAreaElement>('Describe a task for the agent')
  const field = text()
  fireEvent.change(field, { target: { value: 'Keep this text' } })
  expect(intake()).toBeNull()

  // A 5xx is not repeated behind the user's back: the notice returns after one request.
  list.mockImplementation(() => refused(500))
  fireEvent.click(button())
  await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
  await waitFor(() => expect(button().textContent).toBe('Retry'))
  expect(list).toHaveBeenCalledTimes(2)

  let answer!: (response: Response) => void
  list.mockImplementation(() => new Promise<Response>(resolve => { answer = resolve }))
  fireEvent.click(button())
  await waitFor(() => expect(button().textContent).toBe('Retrying…'))
  expect(button().disabled).toBe(true)
  fireEvent.click(button())
  expect(text()).toBe(field)

  await act(async () => answer(jsonResponse(REGISTRY)))
  await waitFor(() => expect(banner()).toBeNull())
  expect(intake()).not.toBeNull()
  expect(text()).toBe(field)
  expect(field.value).toBe('Keep this text')
  expect(list).toHaveBeenCalledTimes(3)
})

it('counts the tasks of the repository in the GitHub filters after Retry, without another notice', async () => {
  const issue = 'https://github.com/acme/shop/issues/12'
  api.prepend(
    { path: /^\/api\/v1\/p\/shop\/run-summaries/, respond: () => jsonResponse([makeHostRunSummary('linked', { referencedIssueUrl: issue })]) },
    { path: /^\/api\/v1\/p\/shop\/github\?/, respond: () => jsonResponse({ ...GITHUB, issues: [
      { kind: 'issue', number: 12, title: 'Fix it', author: 'ann', createdAt: GITHUB.syncedAt, labels: [], body: '', url: issue, comments: 0 },
    ] }) },
  )
  open('/p/shop/github')
  await waitFor(() => expect(banner()).not.toBeNull())
  const count = () => document.querySelector('[data-gh-filter="has-task"] [data-slot="gh-filter-count"]')?.textContent
  await waitFor(() => expect(count()).toBe('0'))
  expect(screen.queryByText('Could not read the project address.')).toBeNull()

  list.mockImplementation(() => jsonResponse(REGISTRY))
  fireEvent.click(button())
  await waitFor(() => expect(count()).toBe('1'))
  expect(intake()).not.toBeNull()
})

it.each([
  ['needs-you', '/api/v1/workspace/config', 'Could not load decisions.', 'Retry'],
  ['github', /^\/api\/v1\/p\/shop\/run-summaries/, 'Could not read the tasks of this project.', 'Retry reading tasks'],
] as const)('keeps the other read error on /p/shop/%s, with its own Retry that does not read the list', async (page, failing, text, name) => {
  const other = vi.fn(() => refused())
  api.prepend({ path: failing, respond: other })
  open(`/p/shop/${page}`)
  await waitFor(() => expect(banner()).not.toBeNull())
  const notice = (await screen.findByText(text)).parentElement!
  expect(banner()!.contains(notice)).toBe(false)
  const reads = other.mock.calls.length
  fireEvent.click(within(notice).getByRole('button', { name }))
  await waitFor(() => expect(other).toHaveBeenCalledTimes(reads + 1))
  expect(list).toHaveBeenCalledTimes(1)
  expect(button().textContent).toBe('Retry')
})

it('keeps the notice and reads nothing when the user opens another project', async () => {
  open('/p/shop/finished')
  await waitFor(() => expect(banner()).not.toBeNull())
  fireEvent.click(screen.getByRole('button', { name: 'Go to boot' }))
  await waitFor(() => expect(document.querySelector('[data-route="working"]')).not.toBeNull())
  expect(banner()).not.toBeNull()
  expect(list).toHaveBeenCalledTimes(1)

  list.mockImplementation(() => jsonResponse(REGISTRY))
  fireEvent.click(button())
  await waitFor(() => expect(banner()).toBeNull())
  expect(path()).toBe('/p/boot/working')
  expect(list).toHaveBeenCalledTimes(2)
})

it.each(['default', 'boot'])('keeps Tower open on /p/%s/ and does not call it clear until Retry succeeds', async id => {
  open(`/p/${id}/`, { health: null })
  await waitFor(() => expect(banner()).not.toBeNull())
  await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Tower is not complete'))
  expect(screen.queryByText('Could not load decisions.')).toBeNull()
  expect(screen.queryByRole('region', { name: 'No remaining decisions' })).toBeNull()
  expect(list).toHaveBeenCalledTimes(1)

  list.mockImplementation(() => jsonResponse(REGISTRY))
  fireEvent.click(button())
  await screen.findByRole('region', { name: 'No remaining decisions' })
  expect(path()).toBe('/p/boot/needs-you')
  expect(list).toHaveBeenCalledTimes(2)
})

it('keeps the navigation and Tower of a known list when a later read fails', async () => {
  const client = open('/p/shop/needs-you', { registry: REGISTRY })
  await screen.findByRole('region', { name: 'No remaining decisions' })
  await deliverQueries(() => client.refetchQueries({ queryKey: workspaceQueryKeys.projects }))
  expect(client.getQueryState(workspaceQueryKeys.projects)?.status).toBe('error')
  expect(banner()).toBeNull()
  expect(intake()).not.toBeNull()
  expect(screen.getByRole('region', { name: 'No remaining decisions' })).toBeTruthy()
})

it('does not take an empty list or the first read for a failure', async () => {
  let answer!: (response: Response) => void
  list.mockImplementation(() => new Promise<Response>(resolve => { answer = resolve }))
  open('/p/shop/working')
  await waitFor(() => expect(list).toHaveBeenCalled())
  expect(document.querySelector('[data-route="scope-resolving"]')).not.toBeNull()
  expect(banner()).toBeNull()
  await act(async () => answer(jsonResponse({ ...REGISTRY, projects: [] })))
  await waitFor(() => expect(document.querySelector('[data-route="unknown-project"]')).not.toBeNull())
  expect(banner()).toBeNull()
})

const promptField = () => screen.getByLabelText<HTMLTextAreaElement>('Describe a task for the agent')
const READING = 'Reading the project list. You can edit again if it fails.'
/** The next answer of the project list, when the test gives it. */
function holdList() {
  let answer!: (response: Response) => void
  list.mockImplementation(() => new Promise<Response>(resolve => { answer = resolve }))
  return (response: Response) => act(async () => answer(response))
}
function later<Value>() {
  let resolve!: (value: Value) => void
  const promise = new Promise<Value>(done => { resolve = done })
  return { promise, resolve }
}
const DEFAULT_KEY = newTaskContentKey('default')
const files = (key = DEFAULT_KEY) => readNewTaskContent(key).attachments.map(({ name }) => name)
/** Attach a file whose read ends when the test says so. */
function attach(name: string) {
  const bytes = later<ArrayBuffer>()
  const file = Object.assign(new File(['x'], name, { type: 'text/plain' }), { arrayBuffer: () => bytes.promise })
  fireEvent.paste(promptField(), { clipboardData: { items: [{ kind: 'file', getAsFile: () => file }] } })
  return () => act(async () => bytes.resolve(new ArrayBuffer(1)))
}
const retryAndLock = async () => {
  const answer = holdList()
  fireEvent.click(button())
  await waitFor(() => expect(promptField().readOnly).toBe(true))
  return answer
}
const unlocked = () => waitFor(() => expect(promptField().readOnly).toBe(false))
const posts = () => api.requests.filter(({ method }) => method === 'POST').map(({ url }) => url)

type Answer = () => Response | Promise<Response>
/** `/new` with a runner that can start, while the list failed and nobody names the start project. */
async function openForm(project = 'default', { search = '', providers = PROVIDERS_CONNECTED, ...answers }: { search?: string; providers?: typeof PROVIDERS_CONNECTED; workflows?: Answer; uiState?: Answer; runners?: Answer } = {}) {
  api.prepend(
    { path: RUNNERS_PATH, respond: answers.runners ?? (() => jsonResponse(RUNNERS_RESPONSE)) },
    { path: '/api/v1/providers/status', respond: () => jsonResponse(providers) },
    { path: '/api/v1/workspace/agent-profiles', respond: () => jsonResponse({ error: 'none' }, 404) },
    { path: /\/runner-skills\?/, respond: () => jsonResponse({ runner: 'claude', skills: SKILLS, problems: [], source: 'live' }) },
    { path: /\/ui-state$/, respond: answers.uiState ?? (() => jsonResponse({})) },
    { path: /\/repo$/, respond: () => jsonResponse(REPO) },
    { path: /\/new-task-options$/, respond: () => jsonResponse([]) },
    { method: 'GET', path: /\/workflows$/, respond: answers.workflows ?? (() => jsonResponse(WORKFLOWS)) },
    { method: 'POST', path: /\/plan$/, respond: () => jsonResponse(PLAN) },
  )
  open(`/p/${project}/new${search}`, { health: null })
  await waitFor(() => expect(banner()).not.toBeNull())
  if (!answers.runners) await waitFor(() => expect(promptField().disabled).toBe(false))
}

it('locks the draft of /p/default while the list is read, and gives it back when the read fails', async () => {
  await openForm()
  const field = promptField()
  fireEvent.change(field, { target: { value: 'Typed before' } })
  const answer = holdList()
  fireEvent.click(button())
  await waitFor(() => expect(field.readOnly).toBe(true))
  expect(promptField()).toBe(field)
  expect(screen.getByText(READING).getAttribute('role')).toBe('status')
  fireEvent.change(field, { target: { value: 'Typed during' } })
  fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true })
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Start task' }).disabled).toBe(true)
  expect(readDraft('default').text).toBe('Typed before')
  expect(posts()).toEqual([])

  await answer(refused())
  await waitFor(() => expect(field.readOnly).toBe(false))
  expect(promptField()).toBe(field)
  expect(field.value).toBe('Typed before')
  expect(screen.queryByText(READING)).toBeNull()
  fireEvent.change(field, { target: { value: 'Typed after' } })
  expect(readDraft('default').text).toBe('Typed after')
})

// Guard: true before the lock too.
it('shows the draft of the start project after the read, and moves nothing from /p/default', async () => {
  writeDraft({ ...readDraft('boot'), text: 'Text of boot' }, 'boot')
  await openForm()
  fireEvent.change(promptField(), { target: { value: 'Text of default' } })
  const answer = holdList()
  fireEvent.click(button())
  await waitFor(() => expect(promptField().readOnly).toBe(true))
  await answer(jsonResponse(REGISTRY))
  await waitFor(() => expect(path()).toBe('/p/boot/new'))
  await waitFor(() => expect(promptField().value).toBe('Text of boot'))
  expect(promptField().readOnly).toBe(false)
  expect(readDraft('default').text).toBe('Text of default')
})

// Guard: true before the lock too.
it('does not lock a named project', async () => {
  await openForm('shop')
  holdList()
  fireEvent.click(button())
  await waitFor(() => expect(button().textContent).toBe('Retrying…'))
  expect(promptField().readOnly).toBe(false)
  fireEvent.change(promptField(), { target: { value: 'Typed during' } })
  expect(readDraft('shop').text).toBe('Typed during')
  expect(screen.queryByText(READING)).toBeNull()
})

it('locks the draft of /p/default only when a read that waited for the network starts', async () => {
  await openForm()
  const answer = holdList()
  try {
    act(() => onlineManager.setOnline(false))
    fireEvent.click(button())
    await act(async () => {})
    expect(list).toHaveBeenCalledTimes(1)
    expect(promptField().readOnly).toBe(false)
  } finally {
    act(() => onlineManager.setOnline(true))
  }
  await waitFor(() => expect(promptField().readOnly).toBe(true))
  await answer(refused())
  await waitFor(() => expect(promptField().readOnly).toBe(false))
})

it('keeps a start that waits until the list was read', async () => {
  const workflows = later<Response>()
  await openForm('default', { workflows: () => workflows.promise })
  fireEvent.change(promptField(), { target: { value: 'Start me' } })
  fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
  await screen.findByText(/^Your task starts when the form has loaded/)
  const answer = holdList()
  fireEvent.click(button())
  await waitFor(() => expect(promptField().readOnly).toBe(true))
  await act(async () => workflows.resolve(jsonResponse(WORKFLOWS)))
  await act(() => vi.dynamicImportSettled())
  expect(posts()).toEqual([])

  await answer(refused())
  await waitFor(() => expect(posts()).toEqual(['/api/v1/p/default/runs']))
})

it('locks the plan of /p/default for the same time, and keeps it when the read fails', async () => {
  await openForm()
  fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
  fireEvent.change(promptField(), { target: { value: 'Plan me' } })
  fireEvent.click(screen.getByRole('button', { name: 'Plan task' }))
  await screen.findByText('Proposed chain')
  const remove = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Remove step 1' })
  const steps = () => document.querySelectorAll('[data-slot="plan-step"]').length
  const answer = holdList()
  fireEvent.click(button())
  await waitFor(() => expect(remove().disabled).toBe(true))
  const review = document.querySelector<HTMLElement>('[data-slot="plan-review"]')!
  expect(within(review).getByText(READING)).toBeTruthy()
  fireEvent.keyDown(review, { key: 'Escape' })
  expect(steps()).toBe(3)

  await answer(refused())
  await waitFor(() => expect(remove().disabled).toBe(false))
  fireEvent.click(remove())
  expect(steps()).toBe(2)
})

const TEMPLATES = { promptTemplates: [{ id: 'fix', label: 'Fix', text: 'Follow the rules.', skills: ['om-fix'] }] }

it('applies an automatic template once, and only after the lock', async () => {
  writeDraft({ ...readDraft('default'), source: { source: 'skill', ref: 'om-fix' } }, 'default')
  const uiState = later<void>()
  await openForm('default', { uiState: () => uiState.promise.then(() => jsonResponse(TEMPLATES)) })
  const answer = await retryAndLock()
  await act(async () => uiState.resolve())
  await act(() => vi.dynamicImportSettled())
  expect(promptField().value).toBe('')

  await answer(refused())
  await waitFor(() => expect(promptField().value).toBe('Follow the rules.'))
  const again = await retryAndLock()
  await again(refused())
  await unlocked()
  expect(promptField().value).toBe('Follow the rules.')
})

it('does not put an automatic template over text that the user typed before the lock', async () => {
  writeDraft({ ...readDraft('default'), source: { source: 'skill', ref: 'om-fix' } }, 'default')
  const uiState = later<void>()
  await openForm('default', { uiState: () => uiState.promise.then(() => jsonResponse(TEMPLATES)) })
  fireEvent.change(promptField(), { target: { value: 'My words' } })
  const answer = await retryAndLock()
  await act(async () => uiState.resolve())
  await answer(refused())
  await unlocked()
  await act(() => vi.dynamicImportSettled())
  expect(promptField().value).toBe('My words')
})

it('takes the runner of a link only after the lock', async () => {
  const runners = later<Response>()
  await openForm('default', { search: '?runner=codex', runners: () => runners.promise })
  const answer = holdList()
  fireEvent.click(button())
  await waitFor(() => expect(button().textContent).toBe('Retrying…'))
  await act(async () => runners.resolve(jsonResponse(RUNNERS_RESPONSE)))
  // The list of runners has arrived: the field is off no more, only locked.
  await waitFor(() => expect(promptField().disabled).toBe(false))
  expect(promptField().readOnly).toBe(true)
  expect(readDraft('default').runner).not.toBe('codex')

  await answer(refused())
  await waitFor(() => expect(readDraft('default').runner).toBe('codex'))
})

it('looks for the skill of a link in the list of its late runner, not in that of the runner before', async () => {
  const runners = later<Response>()
  await openForm('default', { search: '?runner=codex&skill=codex-only&ref=Review', runners: () => runners.promise, providers: PROVIDERS_MULTI })
  api.prepend({ path: /\/runner-skills\?.*runner=codex/, respond: () => jsonResponse({ runner: 'codex', skills: [{ ...SKILLS[0]!, id: 'codex-only', name: 'codex-only' }], problems: [], source: 'live' }) })
  const answer = holdList()
  fireEvent.click(button())
  await act(async () => runners.resolve(jsonResponse(RUNNERS_RESPONSE)))
  await waitFor(() => expect(promptField().disabled).toBe(false))
  await waitFor(() => expect(api.requests.some(({ url }) => /runner-skills\?.*runner=claude/.test(url))).toBe(true))
  await act(() => vi.dynamicImportSettled())

  await answer(refused())
  await waitFor(() => expect(api.requests.some(({ url }) => /runner-skills\?.*runner=codex/.test(url))).toBe(true))
  await unlocked()
  await act(() => vi.dynamicImportSettled())
  expect(readDraft('default')).toMatchObject({ text: 'Review', runner: 'codex', source: { source: 'skill', ref: 'codex-only' } })
})

it.each(['fails', 'opens the start project'])('adds a file once to its own draft when the read of the list %s', async end => {
  await openForm()
  const ready = attach('late.txt')
  const answer = await retryAndLock()
  await ready()
  expect(files()).toEqual([])
  if (end === 'fails') {
    await answer(refused())
    await unlocked()
  } else {
    await answer(jsonResponse(REGISTRY))
    await waitFor(() => expect(path()).toBe('/p/boot/new'))
  }
  expect(files()).toEqual(['late.txt'])
  expect(files(newTaskContentKey('boot'))).toEqual([])
})

it('holds Add again during the lock, and keeps a file whose task was replaced out of the next one', async () => {
  await openForm()
  const replaced = attach('replaced.txt')
  act(() => updateNewTaskContent(DEFAULT_KEY, { task: readNewTaskContent(DEFAULT_KEY).task + 1 }))
  await replaced()
  const again = await screen.findByRole('button', { name: 'Add again' })
  const answer = await retryAndLock()
  fireEvent.click(again)
  expect(files()).toEqual([])
  await answer(refused())
  await unlocked()
  expect(files()).toEqual(['replaced.txt'])

  const late = attach('late.txt')
  const next = await retryAndLock()
  await late()
  act(() => updateNewTaskContent(DEFAULT_KEY, { task: readNewTaskContent(DEFAULT_KEY).task + 1, attachments: [] }))
  await next(refused())
  await unlocked()
  expect(files()).toEqual([])
  expect(await screen.findByText(/“late.txt” was not added: your task was already sent or replaced/)).toBeTruthy()
})

it('releases held files once, in order, when the last holder lets go', () => {
  const file = (name: string) => [{ name, mediaType: 'text/plain', data: '', isImage: false }]
  const owner = { key: DEFAULT_KEY, task: readNewTaskContent(DEFAULT_KEY).task }
  const first = holdFiles(DEFAULT_KEY)
  const second = holdFiles(DEFAULT_KEY)
  takeFiles(owner, file('a.txt'))
  first()
  first()
  takeFiles(owner, file('b.txt'))
  expect(files()).toEqual([])
  second()
  expect(files()).toEqual(['a.txt', 'b.txt'])

  // An old release does not end a later hold.
  const third = holdFiles(DEFAULT_KEY)
  second()
  takeFiles(owner, file('c.txt'))
  expect(files()).toEqual(['a.txt', 'b.txt'])
  third()
  takeFiles(owner, file('d.txt'))
  expect(files()).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt'])
})

it.each([
  { end: 'the list names no start project', registry: { ...REGISTRY, bootProject: null } },
  { end: 'the list is empty', registry: { ...REGISTRY, projects: [], bootProject: null } },
])('leaves the form, sends no waiting start and keeps a file when $end', async ({ registry }) => {
  const workflows = later<Response>()
  await openForm('default', { workflows: () => workflows.promise })
  fireEvent.change(promptField(), { target: { value: 'Start me' } })
  const ready = attach('late.txt')
  fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
  await screen.findByText(/^Your task starts when the form has loaded/)
  const answer = await retryAndLock()
  await act(async () => workflows.resolve(jsonResponse(WORKFLOWS)))
  await ready()
  await answer(jsonResponse(registry))
  await waitFor(() => expect(screen.queryByLabelText('Describe a task for the agent')).toBeNull())
  await act(() => vi.dynamicImportSettled())
  expect(posts()).toEqual([])
  expect(files()).toEqual(['late.txt'])
  expect(readDraft('default').text).toBe('Start me')
})

it.each([
  { end: 'the start project opens', file: false },
  { end: 'a file arrived', file: true },
])('sends no waiting start when $end', async ({ file }) => {
  const workflows = later<Response>()
  await openForm('default', { workflows: () => workflows.promise })
  fireEvent.change(promptField(), { target: { value: 'Start me' } })
  const ready = file ? attach('late.txt') : async () => {}
  fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
  await screen.findByText(/^Your task starts when the form has loaded/)
  const answer = await retryAndLock()
  await act(async () => workflows.resolve(jsonResponse(WORKFLOWS)))
  await ready()
  await answer(file ? refused() : jsonResponse(REGISTRY))
  if (file) await screen.findByText(/^Not started, because the form changed/)
  else await waitFor(() => expect(path()).toBe('/p/boot/new'))
  await act(() => vi.dynamicImportSettled())
  expect(posts()).toEqual([])
})

it('closes an open Base branch menu when the lock begins, saves nothing and keeps a waiting start', async () => {
  const workflows = later<Response>()
  await openForm('default', { workflows: () => workflows.promise })
  fireEvent.change(promptField(), { target: { value: 'Start me' } })
  fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
  await screen.findByText(/^Your task starts when the form has loaded/)
  const answer = holdList()
  const retry = button()
  const pill = () => document.querySelector<HTMLButtonElement>('[data-slot="base-pill"]')!
  await waitFor(() => expect(pill()).not.toBeNull())
  fireEvent.pointerDown(pill())
  const develop = (await screen.findAllByRole('menuitemradio')).find(item => item.textContent?.includes('develop'))!
  fireEvent.click(retry)
  await waitFor(() => expect(pill().disabled).toBe(true))
  fireEvent.click(develop)
  expect(screen.queryAllByRole('menuitemradio')).toEqual([])
  expect(pill().textContent).toContain('main')
  await act(async () => workflows.resolve(jsonResponse(WORKFLOWS)))
  await answer(refused())
  await waitFor(() => expect(posts()).toEqual(['/api/v1/p/default/runs']))
  expect(api.requests.filter(({ method }) => method === 'PUT')).toEqual([])
})
