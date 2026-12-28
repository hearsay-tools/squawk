import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { newTaskContentKey, readNewTaskContent, updateNewTaskContent } from '@/lib/new-task-content'
import { hasUnsavedPageInput, hasUnsentInput } from '@/lib/version-reload'
import { readDraft } from '@/routes/new-task-draft'
import { deferredJson, HEALTH, location, requests, serve, textarea } from '@/routes/new-task.testkit'
import {
  attached, brokenAnswer, client, closed, closePanel, fill, go, newTaskButton, open, openPanel, panel, paste,
  PROJECTS, ready, refusal, reviewPlan, setUpPanel, setWidth, start, started, starts, type,
} from './new-task-panel.testkit'

setUpPanel()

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
    ['refuses with an answer that breaks off', () => brokenAnswer(500), '500 request failedYour draft is kept.', '500 request failed'],
    ['starts it with an answer that breaks off', () => brokenAnswer(201),
      /broke off.*Could not confirm the start\. Check In flight before you start again\. Your draft is kept\.$/,
      /^Could not confirm the start\. Check In flight before you start again\. \(.*broke off\)/],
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

  it.each([
    ['no answer', () => Promise.reject(new TypeError('Failed to fetch'))],
    ['a 201 that breaks off', () => Promise.resolve(brokenAnswer(201))],
  ])('does not say "Not started" in the notice after %s, when nobody knows', async (_name, end) => {
    let fail!: () => void
    serve({ scoped: true, projects: PROJECTS, createRun: () => new Promise((resolve) => { fail = () => resolve(end()) }) })
    await open()
    await openPanel()
    type('Fix the header')
    start()
    await started()
    await closePanel()
    await act(async () => { fail() })
    const notice = await screen.findByText(/Fix the header/)
    expect(notice.textContent).toContain('Could not confirm the start. Check In flight')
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
    setWidth(px)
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
    setWidth(1024)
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
    setWidth(1024)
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
    setWidth(390)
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

  it('Ctrl+N puts the focus back in the prompt, also below 1280 px where the panel is a dialog', async () => {
    setWidth(1024)
    await open()
    await openPanel()
    const close = screen.getByRole('button', { name: 'Close' })
    close.focus()
    fireEvent.keyDown(close, { key: 'n', ctrlKey: true })
    expect(document.activeElement).toBe(textarea())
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
