import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { githubTaskRef } from '@/lib/github-task'
import { newTaskContentKey, readNewTaskContent } from '@/lib/new-task-content'
import { newTaskDraftId, type NewTaskItem } from '@/lib/new-task-item'
import { hasDraft, readDraft } from '@/routes/new-task-draft'
import { location, PLAN, requests, serve, sourcePill, textarea } from '@/routes/new-task.testkit'
import {
  attached, client, closed, closePanel, newTaskButton, open, openItem, panel, paste, PROJECTS, ready, refusal, setUpPanel, start, started, starts, type,
} from './new-task-panel.testkit'

setUpPanel()

const A: NewTaskItem = { kind: 'issue', number: 1, title: 'Header jumps', url: 'https://github.com/acme/shop/issues/1' }
// oxlint-disable-next-line cez/test-enum-literal -- the kind of a GitHub item, not of a wait
const B: NewTaskItem = { kind: 'pr', number: 2, title: 'Fix the footer', url: 'https://github.com/acme/shop/pull/2' }
const saved = (item: NewTaskItem | null) => readDraft(newTaskDraftId('acme', item)).text
const content = (item: NewTaskItem) => readNewTaskContent(newTaskContentKey(newTaskDraftId('acme', item)))
const heading = () => document.querySelector('[data-slot="new-task-item"]')?.textContent
const body = () => starts()[0]!.body as Record<string, unknown>

async function show(item: NewTaskItem) {
  openItem('acme', item)
  await waitFor(() => expect(heading()).toContain(`#${item.number} `))
  await ready()
}

/** Answers of the server that the test gives later. */
function heldStarts() {
  const answers: ((response: Response) => void)[] = []
  serve({ scoped: true, projects: PROJECTS, createRun: () => new Promise<Response>((resolve) => { answers.push(resolve) }) })
  const accept = (id: string) => Response.json({ id }, { status: 201 })
  return { answer: (at: number, response: Response) => act(async () => { answers[at]!(response) }), accept }
}

describe('the panel of an item', () => {
  it('names the item, shows its reference and starts nothing', async () => {
    await open()
    await show(A)
    expect(panel()!.getAttribute('aria-label')).toBe('New task for issue #1')
    expect(textarea().value).toBe(githubTaskRef(A))
    expect(document.querySelector('[data-slot="project-pill"]')).toBeNull()
    await closePanel()
    expect(starts()).toEqual([])
    expect(hasDraft(newTaskDraftId('acme', A))).toBe(false)
  })

  it('keeps the text and the files of each item and of the general draft', async () => {
    await open()
    await show(A)
    type('For A')
    paste()
    await waitFor(() => expect(attached()).not.toBeNull())
    await show(B)
    expect(textarea().value).toBe(githubTaskRef(B))
    expect(attached()).toBeNull()
    type('For B')
    fireEvent.click(screen.getByRole('button', { name: 'Go to your general draft' }))
    await waitFor(() => expect(textarea().value).toBe(''))
    expect(heading()).toBeUndefined()
    type('General')
    await show(A)
    expect(textarea().value).toBe('For A')
    expect(attached()).not.toBeNull()
    expect([saved(B), saved(null)]).toEqual(['For B', 'General'])
    fireEvent.click(newTaskButton())
    await waitFor(() => expect(textarea().value).toBe('General'))
  })

  it('shows the text without a workflow that is gone', async () => {
    const id = newTaskDraftId('acme', A)
    localStorage.setItem(`cez-new-task-draft:${id}`, JSON.stringify({ text: 'For A', source: { source: 'workflow', ref: 'gone' } }))
    await open()
    await show(A)
    expect(textarea().value).toBe('For A')
    await waitFor(() => expect(sourcePill().getAttribute('data-source-kind')).toBe('none'))
    start()
    await started()
    expect(body()).toMatchObject({ workflow: 'quick-task' })
    await closed()
  })
})

describe('a start from an item', () => {
  it('sends the reference with the text, closes the panel and keeps the task', async () => {
    await open()
    await show(A)
    type('Only {{number}}')
    start()
    await closed()
    expect(body().task).toBe(`${githubTaskRef(A)}\n\nOnly #1`)
    expect(location()).toBe('/p/acme/needs-you')
    expect(screen.getByText('Task started')).not.toBeNull()
    expect(content(A).started?.runId).toBe('r1')
    expect(hasDraft(newTaskDraftId('acme', A))).toBe(false)
    await show(A)
    expect(textarea().value).toBe(githubTaskRef(A))
  })

  it('plans with the reference, and starts the plan with it', async () => {
    await open()
    await show(B)
    type('Rebase it')
    fireEvent.click(screen.getByRole('radio', { name: 'Plan first' }))
    fireEvent.click(screen.getByRole('button', { name: 'Plan task' }))
    await screen.findByText('Proposed chain')
    const task = `${githubTaskRef(B)}\n\nRebase it`
    expect(requests.find(({ url }) => url.endsWith('/plan'))?.body).toMatchObject({ task })
    fireEvent.click(document.querySelector('[data-slot="plan-start"]') as HTMLElement)
    await closed()
    expect(body()).toMatchObject({ task, steps: PLAN.steps.map(({ id }) => expect.objectContaining({ id })) })
    expect(content(B).plan).toBeNull()
  })

  it('leaves the panel of another item open, with its text', async () => {
    const { answer, accept } = heldStarts()
    await open()
    await show(A)
    type('For A')
    start()
    await started()
    await show(B)
    type('For B')
    await answer(0, accept('r1'))
    expect(heading()).toContain('#2')
    expect(textarea().value).toBe('For B')
    expect([content(A).started?.runId, content(B).started]).toEqual(['r1', null])
    expect(hasDraft(newTaskDraftId('acme', A))).toBe(false)
  })

  it('two starts at the same time each end their own form', async () => {
    const { answer, accept } = heldStarts()
    await open()
    await show(A)
    start()
    await started()
    await show(B)
    start()
    await waitFor(() => expect(starts()).toHaveLength(2))
    await answer(1, refusal('No free slot'))
    expect(within(panel()!).getByRole('alert').textContent).toContain('No free slot')
    expect(content(A).running).not.toBeNull()
    await answer(0, accept('r1'))
    expect(content(A)).toMatchObject({ running: null, started: { runId: 'r1' } })
    expect(textarea().value).toBe(githubTaskRef(B))
  })

  it('refused while another draft shows, names its task and opens it again', async () => {
    const { answer } = heldStarts()
    await open()
    await show(A)
    type('For A')
    start()
    await started()
    fireEvent.click(newTaskButton())
    await waitFor(() => expect(heading()).toBeUndefined())
    await answer(0, refusal('No free slot'))
    expect(screen.getByText(/^Not started: “Fix GitHub issue #1: Header jumps/)).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Open New task' }))
    await waitFor(() => expect(textarea().value).toBe('For A'))
    expect(heading()).toContain('#1')
  })

  it('keeps the reference after a reload when the server refused it', async () => {
    serve({ scoped: true, projects: PROJECTS, createRun: () => Promise.resolve(refusal('No free slot')) })
    await open()
    await show(A)
    start()
    await waitFor(() => expect(within(panel()!).getByRole('alert').textContent).toContain('No free slot'))
    expect(JSON.parse(localStorage.getItem(`cez-new-task-draft:${newTaskDraftId('acme', A)}`)!)).toMatchObject({ text: githubTaskRef(A) })
  })

  it.each([A, B])('keeps the newer $kind start when the first answers last, with a notice for each', async item => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { answer, accept } = heldStarts()
    await open()
    await show(item)
    start()
    await started()
    act(() => { vi.advanceTimersByTime(30_000) })
    fireEvent.click(await screen.findByRole('button', { name: 'Stop waiting' }))
    await ready()
    start()
    await waitFor(() => expect(starts()).toHaveLength(2))
    await answer(1, accept('second'))
    await closed()
    expect(content(item).started).toEqual({ runId: 'second', listed: false })
    await answer(0, accept('first'))
    vi.useRealTimers()
    expect(screen.getAllByText('Task started')).toHaveLength(2)
    fireEvent.click(screen.getAllByRole('button', { name: 'Open task' })[1]!)
    await waitFor(() => expect(location()).toBe('/p/acme/tasks/first'))
    expect(content(item).started).toEqual({ runId: 'second', listed: false })
    await act(async () => { await client.fetchQuery({ queryKey: ['acme', 'runs', 'list'], queryFn: () => [] }) })
    expect(content(item).started).toBeNull()
  })

  it('answered late, empties only an unchanged form of its item', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const { answer, accept } = heldStarts()
    await open()
    await show(A)
    type('For A')
    start()
    await started()
    act(() => { vi.advanceTimersByTime(30_000) })
    fireEvent.click(await screen.findByRole('button', { name: 'Stop waiting' }))
    await show(B)
    await answer(0, accept('r1'))
    expect(textarea().value).toBe(githubTaskRef(B))
    expect(content(A).started?.runId).toBe('r1')
    await show(A)
    expect(textarea().value).toBe(githubTaskRef(A))
    vi.useRealTimers()
  })
})
