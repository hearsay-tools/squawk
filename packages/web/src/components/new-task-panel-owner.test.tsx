import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { newTaskContentKey, readNewTaskContent, updateNewTaskContent, type NewTaskContent, type OwnerState } from '@/lib/new-task-content'
import { NO_ANSWER_MS } from '@/routes/new-task-request'
import { readDraft } from '@/routes/new-task-draft'
import { PLAN, requests, serve, textarea } from '@/routes/new-task.testkit'
import {
  client, closed, open, openPanel, paste, PROJECTS, setUpPanel, start, started, starts, type,
} from './new-task-panel.testkit'

setUpPanel()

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
