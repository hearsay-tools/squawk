import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { newTaskContentKey, readNewTaskContent } from '@/lib/new-task-content'
import { hasUnsentInput } from '@/lib/version-reload'
import { NO_ANSWER_MS } from '@/routes/new-task-request'
import { readDraft } from '@/routes/new-task-draft'
import { deferredJson, location, PLAN, requests, serve, sourcePill, textarea } from '@/routes/new-task.testkit'
import {
  attached, closePanel, fileNames, fill, go, newTaskButton, open, openPanel, openPanelLocked, panel,
  paste, PROJECTS, ready, refusal, reviewPlan, setUpPanel, start, started, startPlan, type,
} from './new-task-panel.testkit'

setUpPanel()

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
