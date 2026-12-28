import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { BrowserRouter, Route, Routes, useNavigate, useParams, type NavigateFunction } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { workspaceQueryKeys } from '@/api/query-keys'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { AppShell } from '@/components/app-shell'
import { resetToasts, Toaster } from '@/components/ui/toaster'
import { newTaskContentKey, readNewTaskContent, updateNewTaskContent, type NewTaskContent, type OwnerState } from '@/lib/new-task-content'
import { NewTaskPanelRouter } from '@/lib/new-task-panel'
import { DESKTOP_MEDIA_QUERY } from '@/lib/use-desktop'
import { hasUnsavedPageInput, hasUnsentInput } from '@/lib/version-reload'
import { NewTaskPanelForm, NewTaskRoute } from '@/routes/new-task'
import { NO_ANSWER_MS } from '@/routes/new-task-request'
import { readDraft, resetDraft } from '@/routes/new-task-draft'
import { deferredJson, HEALTH, LocationProbe, location, PLAN, requests, serve, sourcePill, textarea } from '@/routes/new-task.testkit'

const project = (id: string) => ({ id, name: `${id} name`, root: `/${id}`, status: 'ok' })
const PROJECTS = { bootProject: 'acme', projects: [project('acme'), project('other')] }

let go: NavigateFunction
let width = 1440

function Page({ name }: { name: string }) {
  go = useNavigate()
  return <><h1>{name}</h1><button type="button">On the page</button></>
}

function Scoped({ children }: { children: ReactNode }) {
  const { projectId = '' } = useParams()
  return <ProjectScopeProvider key={projectId} projectId={projectId}>{children}</ProjectScopeProvider>
}

let client: QueryClient

/** `usr` is the state of the history entry: with a panel in it, this is a reload. */
async function open(at = '/p/acme/needs-you', usr: unknown = null) {
  window.history.pushState({ usr, key: 'page', idx: 0 }, '', at)
  client = createQueryClient()
  render(
    <QueryClientProvider client={client}>
      <BrowserRouter>
        <NewTaskPanelRouter>
          <AppShell newTaskForm={NewTaskPanelForm}>
            <Routes>
              <Route path="/p/:projectId/new" element={<Scoped><NewTaskRoute /><Page name="Full page" /></Scoped>} />
              <Route path="/p/:projectId/*" element={<Scoped><Page name="Project page" /></Scoped>} />
              <Route path="*" element={<Page name="All projects page" />} />
            </Routes>
          </AppShell>
          <LocationProbe />
          <Toaster />
        </NewTaskPanelRouter>
      </BrowserRouter>
    </QueryClientProvider>,
  )
  await waitFor(() => expect(requests.some(({ url }) => url === '/api/v1/projects')).toBe(true))
  await act(async () => {})
}

const newTaskButton = () => within(document.querySelector('[data-slot="station-bar"]') as HTMLElement).getByRole('link', { name: 'New task' })
const panel = () => document.querySelector<HTMLElement>('[data-slot="new-task-panel"]')
const ready = () => waitFor(() => expect(textarea().disabled).toBe(false))

async function openPanelLocked() {
  fireEvent.click(newTaskButton())
  await waitFor(() => expect(textarea().readOnly).toBe(true))
}

async function openPanel() {
  // On All projects, New task opens the full page until the list names its project.
  await waitFor(() => expect(client.getQueryData(workspaceQueryKeys.projects)).toBeDefined())
  newTaskButton().focus()
  fireEvent.click(newTaskButton())
  await waitFor(() => expect(panel()).not.toBeNull())
  await ready()
}

const closed = () => waitFor(() => expect(panel()).toBeNull())
async function closePanel() {
  fireEvent.click(screen.getByRole('button', { name: 'Close' }))
  await closed()
}

const type = (text: string) => fireEvent.change(textarea(), { target: { value: text } })
const paste = (name = 'notes.txt', mediaType = 'text/plain') => fireEvent.paste(textarea(), {
  clipboardData: { items: [{ kind: 'file', getAsFile: () => new File(['notes'], name, { type: mediaType }) }] },
})
const fileNames = () => readNewTaskContent(newTaskContentKey('acme')).attachments.map(({ name }) => name)
const attached = () => screen.queryByRole('button', { name: 'Remove notes.txt' })
async function fill() {
  type('Fix the header')
  paste()
  await waitFor(() => expect(attached()).not.toBeNull())
}
/** From a text in the prompt to the reviewed plan. */
async function reviewPlan() {
  fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
  fireEvent.click(screen.getByRole('button', { name: 'Plan task' }))
  return screen.findByText('Proposed chain')
}
const startPlan = () => fireEvent.click(document.querySelector('[data-slot="plan-start"]') as HTMLElement)
const start = () => fireEvent.click(screen.getByRole('button', { name: 'Start task' }))
const starts = () => requests.filter(({ method, url }) => method === 'POST' && url.endsWith('/runs'))
const refusal = (error: string) => new Response(JSON.stringify({ error }), { status: 503, headers: { 'content-type': 'application/json' } })
const started = () => waitFor(() => expect(starts().length).toBeGreaterThan(0))

beforeEach(() => {
  width = 1440
  resetDraft()
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === DESKTOP_MEDIA_QUERY ? width >= 768 : query.startsWith('(min-width:') && width >= Number(/\d+/.exec(query)?.[0]),
    addEventListener: () => {}, removeEventListener: () => {},
  }))
  serve({ scoped: true, projects: PROJECTS })
})
afterEach(() => {
  cleanup()
  resetToasts()
  resetDraft()
  vi.unstubAllGlobals()
})

describe('what the panel keeps', () => {
  it('shows the same text and attachment after it closes and opens', async () => {
    await open()
    await openPanel()
    await fill()
    await closePanel()
    await openPanel()
    expect(textarea().value).toBe('Fix the header')
    expect(textarea().selectionStart).toBe('Fix the header'.length)
    expect(attached()).not.toBeNull()
  })

  it('takes no content before the boot project has its name, and then keeps it after the redirect', async () => {
    const projects = deferredJson<unknown>()
    serve({ scoped: true, projects: projects.fetch, health: () => new Promise(() => {}) })
    await open('/p/default/working')
    act(() => { void go('/p/default/new') })
    await waitFor(() => expect(panel()).not.toBeNull())
    expect(within(panel()!).getByText('Loading…')).not.toBeNull()
    expect(within(panel()!).queryByRole('textbox')).toBeNull()
    await act(async () => projects.release(PROJECTS))
    await waitFor(() => expect(textarea()).toBe(document.activeElement))
    await fill()
    act(() => { void go('/p/acme/working', { replace: true }) })
    await waitFor(() => expect(location()).toBe('/p/acme/working'))
    expect(textarea().value).toBe('Fix the header')
    await closePanel()
    await openPanel()
    expect(textarea().value).toBe('Fix the header')
    expect(attached()).not.toBeNull()
  })

  it.each([
    ['the projects', { projects: () => Promise.resolve(Response.json(PROJECTS)) }],
    ['health', { health: { ...HEALTH, bootProject: 'acme' } }],
  ])('says that the project did not load, and opens the form when %s answers again', async (_name, answer) => {
    const fail = () => Promise.resolve(refusal('Not now'))
    serve({ scoped: true, projects: fail, health: fail })
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      await open('/p/default/working')
      act(() => { void go('/p/default/new') })
      await waitFor(() => expect(panel()).not.toBeNull())
      // The queries ask twice.
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(within(panel()!).getByText('The project did not load.')).not.toBeNull()
      // The project gate reads a failed list again: failed, loading, failed.
      act(() => { void client.refetchQueries({ predicate: ({ queryKey }) => queryKey.includes('projects') }) })
      await act(async () => {})
      expect(within(panel()!).queryByText('The project did not load.')).not.toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(within(panel()!).queryByText('The project did not load.')).not.toBeNull()
      const again = within(panel()!).getByRole('button', { name: 'Try again' })
      again.focus()
      fireEvent.click(again)
      await act(async () => {})
      // The queries are pending again. The message and the button stay.
      expect(document.activeElement).toBe(again)
      expect(within(panel()!).getByText('The project did not load.')).not.toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      expect(within(panel()!).getByText('The project did not load.')).not.toBeNull()
      serve({ scoped: true, projects: fail, health: fail, ...answer })
      fireEvent.click(within(panel()!).getByRole('button', { name: 'Try again' }))
      await act(async () => { await vi.advanceTimersByTimeAsync(5_000) })
      await ready()
      expect(textarea()).toBe(document.activeElement)
      type('Fix the header')
      expect(readDraft('acme').text).toBe('Fix the header')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a file that is still being read when it closes', async () => {
    await open()
    await openPanel()
    let read!: () => void
    const bytes = vi.spyOn(File.prototype, 'arrayBuffer').mockImplementation(() => new Promise((resolve) => { read = () => resolve(new ArrayBuffer(4)) }))
    paste()
    await closePanel()
    await act(async () => { read() })
    bytes.mockRestore()
    await openPanel()
    expect(attached()).not.toBeNull()
  })

  it('shows the reviewed plan again', async () => {
    await open()
    await openPanel()
    type('Plan this')
    fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
    fireEvent.click(screen.getByRole('button', { name: 'Plan task' }))
    await screen.findByText('Proposed chain')
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await closed()
    fireEvent.click(newTaskButton())
    expect(await screen.findByText('Proposed chain')).not.toBeNull()
  })

  it('shares its content with the full page', async () => {
    await open()
    await openPanel()
    await fill()
    act(() => { void go('/p/acme/new', { replace: true }) })
    await waitFor(() => expect(panel()).toBeNull())
    await ready()
    expect(textarea().value).toBe('Fix the header')
    expect(attached()).not.toBeNull()
  })

  it('a link with a text starts another task without the files, and a notice gives them back', async () => {
    await open()
    await openPanel()
    await fill()
    act(() => { void go('/p/acme/new?ref=Another%20task') })
    await waitFor(() => expect(textarea().value).toBe('Another task'))
    await ready()
    expect(attached()).toBeNull()
    expect(screen.getByText('The file of your earlier task was removed.')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add again' }))
    expect(attached()).not.toBeNull()
  })

  it('does not add a file to another task when it is read late, and offers it again', async () => {
    await open()
    await openPanel()
    let read!: () => void
    const bytes = vi.spyOn(File.prototype, 'arrayBuffer').mockImplementation(() => new Promise((resolve) => { read = () => resolve(new ArrayBuffer(4)) }))
    type('Fix the header')
    paste()
    act(() => { void go('/p/acme/new?ref=Another%20task') })
    await waitFor(() => expect(textarea().value).toBe('Another task'))
    await ready()
    await act(async () => { read() })
    bytes.mockRestore()
    expect(attached()).toBeNull()
    expect(screen.getByText('“notes.txt” was not added: your task was already sent or replaced.')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Add again' }))
    expect(attached()).not.toBeNull()
  })

  it('does not add a file to the next task when a start took the one it was picked for', async () => {
    const answer = deferredJson<{ id: string }>()
    serve({ scoped: true, projects: PROJECTS, createRun: answer.fetch })
    await open()
    await openPanel()
    let read!: () => void
    const bytes = vi.spyOn(File.prototype, 'arrayBuffer').mockImplementation(() => new Promise((resolve) => { read = () => resolve(new ArrayBuffer(4)) }))
    type('Fix the header')
    paste()
    await closePanel()
    await openPanel()
    start()
    await started()
    await act(async () => answer.release({ id: 'r9' }))
    await closed()
    await act(async () => { read() })
    bytes.mockRestore()
    expect(screen.getByText(/“notes.txt” was not added/)).not.toBeNull()
    await openPanel()
    expect(attached()).toBeNull()
  })

  it('a link with only a skill keeps the text and its files', async () => {
    await open()
    await openPanel()
    await fill()
    act(() => { void go('/p/acme/new?skill=om-fix') })
    await waitFor(() => expect(panel()).toBeNull())
    await ready()
    expect(textarea().value).toBe('Fix the header')
    expect(attached()).not.toBeNull()
  })

  it('stays with its content on another page of the project, and leaves the text with it on the way to another project', async () => {
    await open()
    await openPanel()
    await fill()
    const form = textarea()
    act(() => { void go('/p/acme/working') })
    await waitFor(() => expect(location()).toBe('/p/acme/working'))
    expect(textarea()).toBe(form)
    act(() => { void go('/p/other/working') })
    await closed()
    await openPanel()
    expect(textarea().value).toBe('')
    expect(attached()).toBeNull()
    expect(readDraft('acme').text).toBe('Fix the header')
  })

  it('holds back the reload of a new version, also while it is closed, but no key of the page', async () => {
    await open()
    await openPanel()
    await fill()
    expect(hasUnsentInput()).toBe(true)
    expect(hasUnsavedPageInput()).toBe(false)
    await closePanel()
    expect(hasUnsentInput()).toBe(true)
    expect(hasUnsavedPageInput()).toBe(false)
  })
})

describe('a start', () => {
  it('closes the panel, keeps the page and links to the task', async () => {
    await open()
    await openPanel()
    await fill()
    start()
    await closed()
    expect(location()).toBe('/p/acme/needs-you')
    expect(starts()[0]?.body).toMatchObject({ task: 'Fix the header' })
    expect(readDraft('acme').text).toBe('')
    expect(hasUnsentInput()).toBe(false)
    expect(screen.getByText('Task started')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open task' }))
    await waitFor(() => expect(location()).toBe('/p/acme/tasks/r1'))
  })

  it.each([
    ['the server refuses', () => refusal('No free slot'), 'No free slot'],
    ['the request fails', () => { throw new TypeError('Failed to fetch') }, /./],
  ])('keeps everything and shows the reason when %s', async (_name, answer, reason) => {
    let end!: () => void
    serve({ scoped: true, projects: PROJECTS, createRun: () => new Promise<void>((resolve) => { end = resolve }).then(answer) })
    await open()
    await openPanel()
    await fill()
    screen.getByRole('button', { name: 'Start task' }).focus()
    start()
    // The browser takes the focus from a disabled button. jsdom does not.
    await started()
    await waitFor(() => expect(textarea().readOnly).toBe(true))
    act(() => { (document.activeElement as HTMLElement).blur() })
    await act(async () => { end() })
    await waitFor(() => expect(within(panel()!).getByRole('alert').textContent).toMatch(reason))
    expect(textarea().value).toBe('Fix the header')
    expect(textarea().readOnly).toBe(false)
    expect(attached()).not.toBeNull()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Start task' }))
    await closePanel()
    await openPanel()
    expect(within(panel()!).getByRole('alert').textContent).toMatch(reason)
    type('Fix the header again')
    expect(within(panel()!).queryByRole('alert')).toBeNull()
  })

  it('turns off every control that changes the draft while a request runs, and on again after it', async () => {
    let refuse!: () => void
    serve({ scoped: true, projects: PROJECTS,
      createRun: () => new Promise((resolve) => { refuse = () => resolve(refusal('No free slot')) }) })
    await open()
    await openPanel()
    await screen.findByRole('button', { name: 'Insert a prompt template' })
    const controls = () => [
      ...['prompt-template-trigger', 'source-pill', 'model-pill', 'effort-pill', 'mode-plan', 'worktree-toggle', 'autonomous-toggle'].map((slot) => panel()!.querySelector<HTMLElement>(`[data-slot="${slot}"]`)!),
      screen.getByRole('button', { name: 'Attach files' }),
      screen.getByRole('switch', { name: 'Archive when Done', hidden: true }),
    ]
    const off = (control: HTMLElement) => control.closest('[inert]') !== null || (control as HTMLButtonElement).disabled
    type('Fix the header')
    expect(controls().filter(off)).toEqual([])
    start()
    await started()
    await waitFor(() => expect(controls().filter((control) => !off(control))).toEqual([]))
    expect(['Close', 'Project'].map((name) => screen.getByRole('button', { name })).filter(off)).toEqual([])
    await act(async () => { refuse() })
    await waitFor(() => expect(controls().filter(off)).toEqual([]))
  })

  it.each([
    ['refuses', () => refusal('No free slot'), 'No free slotYour draft is kept.', 'No free slot'],
    ['does not answer', () => { throw new TypeError('Failed to fetch') },
      /^cannot reach the Squawk server .*Could not confirm the start\. Check In flight before you start again\. Your draft is kept\.$/,
      /^Could not confirm the start\. Check In flight before you start again\. \(cannot reach/],
  ])('says what the user can do when the server %s, also in a form that opens again', async (_name, answer, now, later) => {
    serve({ scoped: true, projects: PROJECTS, createRun: async () => answer() })
    await open()
    await openPanel()
    type('Fix the header')
    start()
    await waitFor(() => expect(within(panel()!).getByRole('alert').textContent).toMatch(now))
    await closePanel()
    await openPanel()
    expect(within(panel()!).getByRole('alert').textContent).toMatch(later)
  })

  it('does not say "Not started" in the notice when nobody knows', async () => {
    let fail!: () => void
    serve({ scoped: true, projects: PROJECTS, createRun: () => new Promise((_, reject) => { fail = () => reject(new TypeError('Failed to fetch')) }) })
    await open()
    await openPanel()
    type('Fix the header')
    start()
    await started()
    await closePanel()
    await act(async () => { fail() })
    const notice = await screen.findByText(/Fix the header/)
    expect(notice.textContent).toContain('Could not confirm the start.')
    expect(notice.textContent).not.toContain('Not started')
  })

  it('locks a panel that opens during the start, and closes it with an empty form after the answer', async () => {
    const answer = deferredJson<{ id: string }>()
    serve({ scoped: true, projects: PROJECTS, createRun: answer.fetch })
    await open()
    await openPanel()
    await fill()
    start()
    await started()
    await closePanel()
    await openPanel()
    expect(textarea().readOnly).toBe(true)
    fireEvent.keyDown(textarea(), { key: 'Enter', ctrlKey: true })
    expect(starts()).toHaveLength(1)
    await act(async () => answer.release({ id: 'r9' }))
    await closed()
    await openPanel()
    expect(textarea().value).toBe('')
    expect(textarea().readOnly).toBe(false)
    expect(attached()).toBeNull()
  })

  it('names the task in the notice when it is refused while the panel is closed', async () => {
    let refuse!: () => void
    serve({ scoped: true, projects: PROJECTS, createRun: () => new Promise((resolve) => {
      refuse = () => resolve(refusal('No free slot'))
    }) })
    await open()
    await openPanel()
    await fill()
    start()
    await started()
    await closePanel()
    await act(async () => { refuse() })
    expect((await screen.findByText(/Fix the header/)).textContent).toContain('No free slot')
    fireEvent.click(screen.getByRole('button', { name: 'Open New task' }))
    await waitFor(() => expect(panel()).not.toBeNull())
    await ready()
    expect(location()).toBe('/p/acme/needs-you')
    expect(textarea().value).toBe('Fix the header')
    expect(attached()).not.toBeNull()
  })
})

describe('a link that opens during a request', () => {
  const answer = async (kind: string, response: () => Response) => {
    let end!: () => void
    const held = () => new Promise<Response>((resolve) => { end = () => resolve(response()) })
    serve({ scoped: true, projects: PROJECTS, ...(kind === 'plan' ? { plan: held } : { createRun: held }) })
    await open()
    await openPanel()
    await fill()
    if (kind === 'plan') fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
    fireEvent.click(screen.getByRole('button', { name: kind === 'plan' ? 'Plan task' : 'Start task' }))
    await waitFor(() => expect(requests.some(({ method, url }) => method === 'POST' && url.endsWith(kind === 'plan' ? '/plan' : '/runs'))).toBe(true))
    return () => act(async () => { end() })
  }
  const json = (body: unknown, status = 200) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  const follow = async (query: string) => {
    act(() => { void go(`/p/acme/new?${query}`) })
    await waitFor(() => expect(panel()).toBeNull())
  }

  it.each([
    ['start is answered', 'start', json({ id: 'r1' }, 201), 'Task started'],
    ['start is refused', 'start', () => refusal('No free slot'), 'Not started: “Fix the header”. No free slot'],
    ['plan is answered', 'plan', json({ steps: [{ id: 'a', name: 'Do it', prompt: '{{task}}' }], rationale: '', fallback: false }), null],
  ])('can be edited at once, and keeps its text when the %s', async (_name, kind, response, notice) => {
    const end = await answer(kind, response)
    await follow('ref=Another%20task')
    await waitFor(() => expect(textarea().value).toBe('Another task'))
    await ready()
    expect(textarea().readOnly).toBe(false)
    type('Another task, now')
    await end()
    expect(textarea().value).toBe('Another task, now')
    expect(readDraft('acme').text).toBe('Another task, now')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByText('Proposed chain')).toBeNull()
    expect(location()).toBe('/p/acme/new')
    if (notice !== null) expect(screen.getByText(notice)).not.toBeNull()
  })

  it('with only a skill waits for the start, and then has the skill without the sent text', async () => {
    const end = await answer('start', json({ id: 'r1' }, 201))
    await follow('skill=om-fix')
    expect(textarea().readOnly).toBe(true)
    await end()
    expect(screen.getByText('Task started')).not.toBeNull()
    expect(textarea().readOnly).toBe(false)
    expect(readDraft('acme')).toMatchObject({ text: '', source: { source: 'skill', ref: 'om-fix' } })
    expect(textarea().value).toBe('')
  })
})

describe('a request without an answer', () => {
  const answers: { answer: (id: string) => void; refuse: () => void }[] = []
  const held = (body?: unknown) => new Promise<Response>((resolve) => {
    answers.push({
      answer: (id) => resolve(new Response(JSON.stringify(body ?? { id }), { status: 201, headers: { 'content-type': 'application/json' } })),
      refuse: () => resolve(refusal('No free slot')),
    })
  })
  const stop = () => screen.findByRole('button', { name: 'Stop waiting' })
  /** Start, wait until the form offers the way out, and take it. */
  async function giveUp() {
    const before = answers.length
    start()
    await waitFor(() => expect(answers).toHaveLength(before + 1))
    expect(screen.queryByRole('button', { name: 'Stop waiting' })).toBeNull()
    act(() => { vi.advanceTimersByTime(NO_ANSWER_MS) })
    fireEvent.click(await stop())
    await waitFor(() => expect(textarea().readOnly).toBe(false))
  }
  const NO_ANSWER = 'No answer to the start. Check In flight before you start again.'
  const reason = () => within(panel()!).queryByRole('alert')?.textContent

  beforeEach(async () => {
    answers.length = 0
    vi.useFakeTimers({ shouldAdvanceTime: true })
    serve({ scoped: true, projects: PROJECTS, createRun: () => held() })
    await open()
    await openPanel()
  })
  afterEach(() => { vi.useRealTimers() })

  it('can be left, also from a form that opened again: the content stays, and the reload waits only for the files', async () => {
    type('Fix the header')
    start()
    await waitFor(() => expect(answers).toHaveLength(1))
    expect(hasUnsentInput()).toBe(true)
    await closePanel()
    act(() => { vi.advanceTimersByTime(NO_ANSWER_MS) })
    await openPanelLocked()
    fireEvent.click(await stop())
    await waitFor(() => expect(textarea().readOnly).toBe(false))
    expect(textarea().value).toBe('Fix the header')
    expect(reason()).toContain(NO_ANSWER)
    expect(screen.queryByRole('button', { name: 'Stop waiting' })).toBeNull()
    expect(hasUnsentInput()).toBe(false)
    paste()
    await waitFor(() => expect(attached()).not.toBeNull())
    expect(hasUnsentInput()).toBe(true)
  })

  it('empties an unchanged form when the answer comes late, and leaves the panel open', async () => {
    await fill()
    await giveUp()
    await act(async () => { answers[0]!.answer('r1') })
    expect(textarea().value).toBe('')
    expect(attached()).toBeNull()
    expect(reason()).toBeUndefined()
    expect(panel()).not.toBeNull()
    expect(screen.getByText('Task started')).not.toBeNull()
    type('The next task')
    expect(textarea().value).toBe('The next task')
  })

  it('empties an unchanged form that closed and opened again', async () => {
    await fill()
    await giveUp()
    await closePanel()
    await openPanel()
    await act(async () => { answers[0]!.answer('r1') })
    expect(textarea().value).toBe('')
    expect(attached()).toBeNull()
  })

  describe.each(['a start', 'a plan', 'a start of a plan'])('%s', (kind) => {
    it.each([
      ['with files', 'open', true, false],
      ['without files', 'open', false, false],
      ['with files', 'closed and opened again', true, true],
      ['without files', 'closed and opened again', false, true],
    ])('lands late in an unchanged form %s, %s', async (_files, _panel, files, again) => {
      if (kind === 'a plan') serve({ scoped: true, projects: PROJECTS, plan: () => held(PLAN) })
      if (files) await fill()
      else type('Fix the header')
      if (kind === 'a start of a plan') {
        await reviewPlan()
        startPlan()
      } else if (kind === 'a plan') {
        fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
        fireEvent.click(screen.getByRole('button', { name: 'Plan task' }))
      } else start()
      await waitFor(() => expect(answers).toHaveLength(1))
      act(() => { vi.advanceTimersByTime(NO_ANSWER_MS) })
      fireEvent.click(await stop())
      await waitFor(() => expect(readNewTaskContent(newTaskContentKey('acme')).running).toBeNull())
      if (again) {
        await closePanel()
        fireEvent.click(newTaskButton())
        await waitFor(() => expect(panel()).not.toBeNull())
      }
      expect(fileNames()).toEqual(files ? ['notes.txt'] : [])
      await act(async () => { answers[0]!.answer('r1') })
      if (kind === 'a plan') {
        expect(within(panel()!).getByText('Proposed chain')).not.toBeNull()
        return
      }
      expect(screen.queryByText('Proposed chain')).toBeNull()
      expect(textarea().value).toBe('')
      expect(fileNames()).toEqual([])
    })
  })

  it('keeps a form whose plan the user discarded when the answer comes late', async () => {
    type('Fix the header')
    await reviewPlan()
    startPlan()
    await waitFor(() => expect(answers).toHaveLength(1))
    act(() => { vi.advanceTimersByTime(NO_ANSWER_MS) })
    fireEvent.click(await stop())
    await waitFor(() => expect(readNewTaskContent(newTaskContentKey('acme')).running).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Discard the plan' }))
    await act(async () => { answers[0]!.answer('r1') })
    expect(textarea().value).toBe('Fix the header')
  })

  it('keeps the same text when it is a new task', async () => {
    type('Fix the header')
    await giveUp()
    await giveUp()
    await act(async () => { answers[1]!.answer('r2') })
    type('Fix the header')
    await act(async () => { answers[0]!.answer('r1') })
    expect(textarea().value).toBe('Fix the header')
  })

  it.each([
    ['text', () => { type('Something else') }],
    ['files', () => { fireEvent.click(attached()!) }],
    ['type of a file', async () => {
      fireEvent.click(attached()!)
      paste('notes.md', 'text/markdown')
      await waitFor(() => expect(fileNames()).toEqual(['notes.md']))
    }],
    ['skill', async () => {
      fireEvent.click(sourcePill())
      fireEvent.click(await screen.findByText('om-fix'))
      await waitFor(() => expect(readDraft('acme').source?.ref).toBe('om-fix'))
    }],
    ['setting', () => { fireEvent.click(screen.getByRole('radio', { name: 'Plan first' })) }],
  ])('keeps a form whose %s the user changed when the answer comes late', async (_name, edit) => {
    await fill()
    await giveUp()
    await act(async () => { await edit() })
    const draft = readDraft('acme')
    const files = fileNames()
    await act(async () => { answers[0]!.answer('r1') })
    expect([textarea().value, readDraft('acme'), fileNames()]).toEqual([draft.text, draft, files])
    expect(panel()).not.toBeNull()
    expect(screen.getByText('Task started')).not.toBeNull()
  })

  it('does not end the lock of a second request, or replace its error', async () => {
    await fill()
    await giveUp()
    await giveUp()
    start()
    await waitFor(() => expect(answers).toHaveLength(3))
    await act(async () => { answers[0]!.refuse() })
    expect(textarea().readOnly).toBe(true)
    expect(screen.getByText(/Not started: “Fix the header”/)).not.toBeNull()
    await act(async () => { answers[1]!.answer('r2') })
    expect(textarea().readOnly).toBe(true)
    expect(textarea().value).toBe('Fix the header')
    await act(async () => { answers[2]!.refuse() })
    await waitFor(() => expect(textarea().readOnly).toBe(false))
    expect(reason()).toContain('No free slot')
    expect(attached()).not.toBeNull()
  })

  it('keeps the error of the newer request when the older one is refused late', async () => {
    type('Fix the header')
    await giveUp()
    await giveUp()
    await act(async () => { answers[0]!.refuse() })
    expect(reason()).toContain(NO_ANSWER)
    await act(async () => { answers[1]!.refuse() })
    expect(reason()).toBeUndefined()
  })
})

it.each([
  ['shows the late plan of an unchanged text', 'Plan this', true],
  ['drops the late plan of a text that changed', 'Plan that', false],
])('on /new, after the user stopped waiting, %s', async (_name, text, shown) => {
  const plan = deferredJson<unknown>()
  vi.useFakeTimers({ shouldAdvanceTime: true })
  try {
    serve({ scoped: true, projects: PROJECTS, plan: plan.fetch })
    await open('/p/acme/new')
    await ready()
    type('Plan this')
    fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
    fireEvent.click(screen.getByRole('button', { name: 'Plan task' }))
    await waitFor(() => expect(requests.some(({ url }) => url.endsWith('/plan'))).toBe(true))
    act(() => { vi.advanceTimersByTime(NO_ANSWER_MS) })
    fireEvent.click(await screen.findByRole('button', { name: 'Stop waiting' }))
    expect((await screen.findByRole('alert')).textContent).toBe('No answer to the plan.')
    type(text)
    await act(async () => plan.release({ steps: [{ id: 'a', name: 'Do it', prompt: '{{task}}' }], rationale: '', fallback: false }))
    expect(screen.queryByText('Proposed chain') !== null).toBe(shown)
    expect(textarea().value).toBe(text)
  } finally {
    vi.useRealTimers()
  }
})

it('during the start of a plan the plan cannot change', async () => {
  let refuse!: () => void
  serve({ scoped: true, projects: PROJECTS, createRun: () => new Promise((resolve) => { refuse = () => resolve(refusal('No free slot')) }) })
  await open()
  await openPanel()
  type('Plan this')
  fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
  fireEvent.click(screen.getByRole('button', { name: 'Plan task' }))
  await screen.findByText('Proposed chain')
  const discard = () => ['Discard', 'Discard the plan', 'Remove step 1'].map((name) => (screen.getByRole('button', { name }) as HTMLButtonElement).disabled)
  expect(discard()).toEqual([false, false, false])
  fireEvent.click(document.querySelector('[data-slot="plan-start"]') as HTMLElement)
  await started()
  expect(discard()).toEqual([true, true, true])
  await act(async () => { refuse() })
  await waitFor(() => expect(discard()).toEqual([false, false, false]))
})

it('a refused start of a plan leaves the text open to edits', async () => {
  serve({ scoped: true, projects: PROJECTS, createRun: { error: 'No free slot' }, createRunStatus: 503 })
  await open()
  await openPanel()
  type('Plan this')
  fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
  fireEvent.click(screen.getByRole('button', { name: 'Plan task' }))
  await screen.findByText('Proposed chain')
  fireEvent.click(document.querySelector('[data-slot="plan-start"]') as HTMLElement)
  await screen.findByText('No free slot', { selector: '[data-slot="toast"] *' })
  fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
  type('Plan that')
  expect(textarea().value).toBe('Plan that')
})

describe('the project of the panel', () => {
  it('is named on All projects, and gets every request of the form', async () => {
    serve({ scoped: true, projects: PROJECTS, plan: { steps: [{ id: 'a', name: 'Do it', prompt: '{{task}}' }], rationale: '', fallback: false } })
    await open('/needs-you')
    await openPanel()
    expect(within(panel()!).getByRole('heading', { name: 'New task in acme name' })).not.toBeNull()
    // The skill list and the tasks and files of the prompt.
    for (const text of ['/om', '@x']) {
      type(text)
      textarea().setSelectionRange(text.length, text.length)
      fireEvent.select(textarea())
      await act(async () => {})
      if (text === '/om') fireEvent.keyDown(textarea(), { key: 'Enter' })
      else fireEvent.keyDown(textarea(), { key: 'Escape' })
    }
    // The base branch is a setting of the project.
    fireEvent.pointerDown(document.querySelector('[data-slot="base-pill"]') as HTMLElement)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /develop/ }))
    await waitFor(() => expect(requests.some(({ method, url }) => method === 'PUT' && url.endsWith('/config'))).toBe(true))
    // Plan, save the chain, start it.
    type('Plan this')
    fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
    fireEvent.click(screen.getByRole('button', { name: 'Plan task' }))
    await screen.findByText('Proposed chain')
    fireEvent.click(screen.getByRole('button', { name: 'Save as chain' }))
    fireEvent.change(screen.getByLabelText('Chain name'), { target: { value: 'mine' } })
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^Save/ }))
    await waitFor(() => expect(requests.some(({ method, url }) => method === 'POST' && url.endsWith('/workflows'))).toBe(true))
    fireEvent.click(document.querySelector('[data-slot="plan-start"]') as HTMLElement)
    await closed()
    // A plain start also writes the skill that it used.
    await openPanel()
    fireEvent.click(screen.getByRole('radio', { name: 'Run now' }))
    type('Start this')
    start()
    await closed()

    const other = requests.map(({ url }) => url.replace(/\?.*/, '')).filter((url) => !url.startsWith('/api/v1/p/acme/'))
    expect([...new Set(other)].sort().filter((url) => !/^\/api\/v1\/(health|models|runners|projects|providers\/|workspace\/|hosts)/.test(url))).toEqual([])
    const sent = requests.filter(({ method }) => method !== 'GET').map(({ method, url }) => `${method} ${url}`)
    for (const request of ['POST runs', 'POST plan', 'POST workflows', 'PUT config', 'PUT ui-state']) {
      expect(sent).toContain(request.replace(' ', ' /api/v1/p/acme/'))
    }
  })

  it.each([
    ['the list', { projects: PROJECTS }],
    ['health, when the list fails', { projects: () => Promise.resolve(refusal('Not now')), health: { ...HEALTH, bootProject: 'acme' } }],
  ])('has the draft of an old version on All projects when %s names the boot project', async (_name, answer) => {
    localStorage.setItem('cez-new-task-draft', JSON.stringify({ text: 'Written before the update' }))
    serve({ scoped: true, ...answer })
    await open('/needs-you', { newTaskPanel: { project: 'acme' } })
    await ready()
    expect(textarea().value).toBe('Written before the update')
    type('Written after the update')
    expect(readDraft('acme').text).toBe('Written after the update')
    expect(localStorage.getItem('cez-new-task-draft')).toBeNull()
  })

  it('changes through the full page of the other project', async () => {
    await open()
    await openPanel()
    await fill()
    fireEvent.click(screen.getByRole('button', { name: 'Project' }))
    fireEvent.click(await screen.findByText('other name'))
    await closed()
    expect(location()).toBe('/p/other/new')
    expect(readDraft('acme').text).toBe('Fix the header')
  })
})

describe('keys and focus', () => {
  it('names the region, focuses the prompt, and gives the focus back to the control that opened it', async () => {
    await open()
    await openPanel()
    expect(screen.getByRole('region', { name: 'New task' })).toBe(panel())
    await waitFor(() => expect(document.activeElement).toBe(textarea()))
    fireEvent.keyDown(textarea(), { key: 'Escape' })
    await closed()
    expect(document.activeElement).toBe(newTaskButton())
  })

  it('leaves the focus of the user on the page alone when it closes', async () => {
    await open()
    await openPanel()
    const button = screen.getByRole('button', { name: 'On the page' })
    act(() => button.focus())
    act(() => { void go(-1) })
    await closed()
    expect(document.activeElement).toBe(button)
  })

  it('Escape in an open menu of the form closes only the menu, and on the page it does not close the panel', async () => {
    await open()
    await openPanel()
    type('Fix')
    fireEvent.click(screen.getByRole('button', { name: 'Choose a skill or workflow' }))
    const search = await screen.findByPlaceholderText('search skills & workflows…')
    fireEvent.keyDown(search, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByPlaceholderText('search skills & workflows…')).toBeNull())
    expect(panel()).not.toBeNull()
    fireEvent.keyDown(screen.getByRole('button', { name: 'On the page' }), { key: 'Escape' })
    await act(async () => {})
    expect(panel()).not.toBeNull()
    fireEvent.keyDown(textarea(), { key: 'Escape' })
    await closed()
  })

  it.each([1440, 1024])('Escape discards the reviewed plan, but in a dialog of the plan closes only that dialog, at %i px', async (px) => {
    width = px
    serve({ scoped: true, projects: PROJECTS, saveWorkflow: [{ status: 409, body: { error: 'exists', exists: true } }] })
    await open()
    await openPanel()
    type('Plan this')
    const review = await reviewPlan()
    fireEvent.click(screen.getByRole('button', { name: 'Save as chain' }))
    fireEvent.change(screen.getByLabelText('Chain name'), { target: { value: 'mine' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save chain' }))
    await waitFor(() => expect(screen.getByRole('alertdialog').contains(document.activeElement)).toBe(true))
    // The dialog has the focus before it is the one that takes Escape.
    await act(async () => {})
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(review.isConnected).toBe(true)
    // The Save dialog is still there.
    fireEvent.keyDown(screen.getByLabelText('Chain name'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByLabelText('Chain name')).toBeNull())
    expect(review.isConnected).toBe(true)
    fireEvent.keyDown(review, { key: 'Escape' })
    expect(review.isConnected).toBe(false)
    expect(panel()).not.toBeNull()
    expect(textarea().value).toBe('Plan this')
  })

  const chainDialog = () => screen.queryByLabelText('Chain name')
  const saved = { status: 201, body: { path: 'mine.yaml', name: 'mine' } }
  const exists = { status: 409, body: { error: 'exists', exists: true } }
  const save = () => {
    fireEvent.change(chainDialog()!, { target: { value: 'mine' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save chain' }))
  }
  it.each([
    ['Cancel', [saved], () => { fireEvent.click(screen.getByRole('button', { name: 'Cancel' })) }, 'button'],
    ['Escape', [saved], () => { fireEvent.keyDown(chainDialog()!, { key: 'Escape' }) }, 'button'],
    ['a save', [saved], save, 'button'],
    ['a save that overwrites', [exists, saved], async () => {
      save()
      fireEvent.click(await screen.findByRole('button', { name: 'Overwrite chain' }))
    }, 'button'],
    ['Escape while the button is off', [saved], () => {
      const key = newTaskContentKey('acme')
      act(() => updateNewTaskContent(key, { plan: { ...readNewTaskContent(key).plan!, steps: [] } }))
      fireEvent.keyDown(chainDialog()!, { key: 'Escape' })
    }, 'review'],
  ])('the focus is back in the plan when its Save dialog closes with %s', async (_name, saveWorkflow, close, target) => {
    serve({ scoped: true, projects: PROJECTS, saveWorkflow })
    await open()
    await openPanel()
    type('Plan this')
    await reviewPlan()
    const button = screen.getByRole('button', { name: 'Save as chain' })
    fireEvent.click(button)
    await waitFor(() => expect(document.activeElement).toBe(chainDialog()))
    await close()
    await waitFor(() => expect(chainDialog()).toBeNull())
    await waitFor(() => expect(document.activeElement).toBe(target === 'button' ? button : button.closest('[data-slot="plan-review"]')))
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByText('Proposed chain')).toBeNull()
    expect(panel()).not.toBeNull()
  })

  it('keeps Tab inside below 1280 px, and lets it go on to the page beside the panel', async () => {
    await open()
    await openPanel()
    const tab = (shiftKey: boolean) => fireEvent.keyDown(document.activeElement!, { key: 'Tab', shiftKey })
    const close = () => screen.getByRole('button', { name: 'Close' })
    close().focus()
    expect(tab(true)).toBe(true)
    await closePanel()
    width = 1024
    fireEvent(window, new Event('resize'))
    await openPanel()
    close().focus()
    expect(tab(true)).toBe(false)
    expect(document.activeElement).not.toBe(close())
    expect(panel()!.contains(document.activeElement)).toBe(true)
    expect(tab(false)).toBe(false)
    expect(document.activeElement).toBe(close())
  })

  it('below 1280 px it is a dialog, and the page behind it is out of use', async () => {
    width = 1024
    await open()
    await openPanel()
    expect(screen.getByRole('dialog', { name: 'New task' })).toBe(panel())
    expect(screen.getByText('On the page').closest('[inert]')).not.toBeNull()
    expect(panel()!.closest('[inert]')).toBeNull()
    const dim = document.querySelector('[data-slot="new-task-panel-dim"]') as HTMLElement
    fireEvent.pointerDown(dim)
    fireEvent.click(dim)
    await closed()
    expect(screen.getByText('On the page').closest('[inert]')).toBeNull()
    expect(document.activeElement).toBe(newTaskButton())
  })

  it('ends above the keyboard of a phone that lays it over the page', async () => {
    width = 390
    const viewport = Object.assign(new EventTarget(), { height: window.innerHeight, offsetTop: 0, scale: 1 })
    vi.stubGlobal('visualViewport', viewport)
    const inset = () => document.documentElement.style.getPropertyValue('--kb')
    await open()
    fireEvent.click(screen.getAllByRole('link', { name: 'New task' })[0]!)
    await waitFor(() => expect(panel()).not.toBeNull())
    viewport.height -= 336
    act(() => { viewport.dispatchEvent(new Event('resize')) })
    expect(inset()).toBe('336px')
    expect(panel()!.className).toContain('var(--kb,0px)')
    await closePanel()
    expect(inset()).toBe('0px')
  })

  it('never shows two forms: New task on the full page focuses its form', async () => {
    await open()
    await openPanel()
    const forms = () => document.querySelectorAll('[data-new-task-form]').length
    expect(forms()).toBe(1)
    act(() => { void go('/p/acme/new', { replace: true }) })
    await waitFor(() => expect(location()).toBe('/p/acme/new'))
    expect(forms()).toBe(1)
    await ready()
    act(() => textarea().blur())
    fireEvent.click(newTaskButton())
    expect(document.activeElement).toBe(textarea())
    expect(forms()).toBe(1)
  })
})

describe('what ends late asks whose form it is', () => {
  const key = () => newTaskContentKey('acme')
  const content = () => readNewTaskContent(key())
  const file = { name: 'notes.txt', isImage: false, mediaType: 'text/plain', data: 'bm90ZXM=' }
  /** The form when the late end comes. */
  const states: Record<OwnerState, () => Partial<NewTaskContent>> = {
    open: () => ({}),
    requested: () => ({ running: { kind: 'start', since: Date.now(), stop: () => {} } }),
    reviewing: () => ({ plan: { task: 'Fix the header', images: [], steps: [], rationale: '', fallback: false } as NonNullable<NewTaskContent['plan']> }),
    replaced: () => ({ task: content().task + 1 }),
  }
  const files = () => content().attachments.map(({ name }) => name)
  const notAdded = () => screen.queryByText(/not added/)?.textContent ?? null

  /** Start something that ends later, in an open form with a text. The result ends it. */
  const ends = {
    'a file read': async () => {
      let read!: () => void
      const bytes = vi.spyOn(File.prototype, 'arrayBuffer').mockImplementation(() => new Promise((resolve) => { read = () => resolve(new ArrayBuffer(4)) }))
      paste()
      bytes.mockRestore()
      return { end: () => read(), result: () => [files(), notAdded()] }
    },
    '"Add again"': async () => {
      // The notice of a file whose task went away while it was read.
      const { end } = await ends['a file read']()
      act(() => updateNewTaskContent(key(), { task: content().task + 1 }))
      await act(async () => { end() })
      const again = screen.getByRole('button', { name: 'Add again' })
      return { end: () => { fireEvent.click(again) }, result: () => [files(), notAdded()] }
    },
    'a start': async () => {
      start()
      const answer = await stopWaiting('/runs')
      return { end: () => answer({ id: 'r1' }), result: () => readDraft('acme').text }
    },
    'a plan': async () => {
      fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
      fireEvent.click(screen.getByRole('button', { name: 'Plan task' }))
      const answer = await stopWaiting('/plan')
      return { end: () => answer(PLAN), result: () => content().plan?.rationale ?? null }
    },
  }
  let release: (body: unknown) => void
  async function stopWaiting(path: string) {
    await waitFor(() => expect(requests.some(({ method, url }) => method === 'POST' && url.endsWith(path))).toBe(true))
    act(() => { vi.advanceTimersByTime(NO_ANSWER_MS) })
    fireEvent.click(await screen.findByRole('button', { name: 'Stop waiting' }))
    await waitFor(() => expect(textarea().readOnly).toBe(false))
    return (body: unknown) => release(body)
  }

  /** The notice that was pressed goes with a short animation. */
  const land = async (end: () => void) => {
    await act(async () => { end() })
    act(() => { vi.advanceTimersByTime(250) })
  }
  const added = [['notes.txt'], null]
  const refused = (why: string) => [[], `“notes.txt” was not added: ${why}.`]
  const rules: Record<keyof typeof ends, Record<OwnerState, unknown>> = {
    'a file read': {
      open: added,
      requested: refused('a request is on its way'),
      reviewing: refused('a plan is under review'),
      replaced: refused('your task was already sent or replaced'),
    },
    // The press is a new choice, so the task that is in the form now takes the file.
    '"Add again"': {
      open: added,
      requested: refused('a request is on its way'),
      reviewing: refused('a plan is under review'),
      replaced: added,
    },
    'a start': { open: '', requested: 'Fix the header', reviewing: 'Fix the header', replaced: 'Fix the header' },
    'a plan': { open: PLAN.rationale, requested: null, reviewing: '', replaced: null },
  }

  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const held = () => new Promise<Response>((resolve) => { release = (body) => resolve(Response.json(body, { status: 201 })) })
    serve({ scoped: true, projects: PROJECTS, createRun: held, plan: held })
    await open()
    await openPanel()
    type('Fix the header')
  })
  afterEach(() => { vi.useRealTimers() })

  it.each(Object.keys(ends).flatMap((end) => Object.keys(states).map((state) => [end, state] as [keyof typeof ends, OwnerState])))(
    '%s, form %s', async (name, state) => {
      const { end, result } = await ends[name]()
      act(() => updateNewTaskContent(key(), states[state]()))
      await land(end)
      expect(result()).toEqual(rules[name][state])
    })

  it('offers a file again when the start of its own form took the task first', async () => {
    const { end } = await ends['a file read']()
    start()
    await started()
    await act(async () => { end() })
    expect(notAdded()).toBe('“notes.txt” was not added: a request is on its way.')
    fireEvent.click(screen.getByRole('button', { name: 'Add again' }))
    expect(files()).toEqual([])
    await act(async () => { release({ id: 'r1' }) })
    await closed()
    expect(files()).toEqual([])
  })

  it('says that a task has no room for the file, and offers it again', async () => {
    const { end } = await ends['"Add again"']()
    act(() => updateNewTaskContent(key(), { attachments: ['1', '2', '3', '4'].map((name) => ({ ...file, name })) }))
    await land(end)
    expect(files()).toEqual(['1', '2', '3', '4'])
    expect(notAdded()).toBe('“notes.txt” was not added: a task takes at most 4 files.')
    fireEvent.click(screen.getByRole('button', { name: 'Remove 1' }))
    fireEvent.click(screen.getByRole('button', { name: 'Add again' }))
    expect(files()).toEqual(['2', '3', '4', 'notes.txt'])
  })
})

describe('the plugin options of a task', () => {
  const option = { id: 'review', group: 'run', kind: 'toggle', order: 10, label: 'Request review', defaultValue: false,
    hint: 'Ask for review', slot: 'review-option-toggle', hintSlot: 'review-option-subtitle',
    title: 'Send to review.example', titleOn: 'Goes to review.example' }
  const toggle = () => document.querySelector<HTMLElement>('[data-slot="review-option-toggle"]')
  const on = () => toggle()?.getAttribute('aria-checked')
  let answer: (body: unknown) => void
  let options: unknown[]

  beforeEach(async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    options = [option]
    const held = () => new Promise<Response>((resolve) => { answer = (body) => resolve(Response.json(body, { status: 201 })) })
    serve({ scoped: true, projects: PROJECTS, createRun: held, options: () => Promise.resolve(Response.json(options)) })
    await open()
    await openPanel()
    type('Fix the header')
    await waitFor(() => expect(toggle()).not.toBeNull())
    fireEvent.click(toggle()!)
    expect(on()).toBe('true')
    start()
    await started()
    expect(starts()[0]!.body).toMatchObject({ pluginOptions: { review: true } })
  })
  afterEach(() => { vi.useRealTimers() })
  const stopWaiting = async () => {
    act(() => { vi.advanceTimersByTime(NO_ANSWER_MS) })
    fireEvent.click(await screen.findByRole('button', { name: 'Stop waiting' }))
    await waitFor(() => expect(textarea().readOnly).toBe(false))
  }

  it('go with a start', async () => {
    await act(async () => { answer({ id: 'r1' }) })
    await closed()
    await openPanel()
    await waitFor(() => expect(on()).toBe('false'))
  })

  it('go with a late answer to an unchanged form', async () => {
    await stopWaiting()
    await act(async () => { answer({ id: 'r1' }) })
    expect([textarea().value, on()]).toEqual(['', 'false'])
  })

  it('stay with a form that the user changed', async () => {
    await stopWaiting()
    type('Something else')
    await act(async () => { answer({ id: 'r1' }) })
    expect([textarea().value, on()]).toEqual(['Something else', 'true'])
  })

  it.each([
    ['is no change by the user', 'none', ''],
    ['is a change after the user decided', 'after', 'Fix the header'],
    ['does not hide what the user changed before', 'before', 'Fix the header'],
  ])('a review that the page asks for %s, and holds the next start', async (_name, change, text) => {
    await stopWaiting()
    if (change === 'before') fireEvent.click(toggle()!)
    options = [{ ...option, titleOn: 'Goes to new.example' }]
    await act(async () => { await client.invalidateQueries({ predicate: ({ queryKey }) => queryKey.includes('new-task-options') }) })
    const decide = await screen.findByRole('button', { name: 'Use updated option' })
    await act(async () => { fireEvent.keyDown(textarea(), { key: 'Enter', ctrlKey: true }) })
    expect(starts()).toHaveLength(1)
    if (change === 'after') fireEvent.click(decide)
    await act(async () => { answer({ id: 'r1' }) })
    expect(textarea().value).toBe(text)
  })
})
