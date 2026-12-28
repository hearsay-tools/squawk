import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { hasUnsavedPageInput, trackTyping } from '@/lib/version-reload'
import { seedRunners } from '@/test/runners.testkit'
import { AskCard } from './ask-card'
import { draftForQuestions, EMPTY_ANSWER_DRAFT, useDropAnsweredDraft } from './answer-draft'
import { useComposerDraft } from './composer-draft'
import type { ThreadAsk } from './thread-state'

/** Live tokens the answer draft holder took from the reload guard. */
const holds = vi.hoisted(() => ({ active: 0 }))
vi.mock('@/lib/version-reload', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/version-reload')>()
  return {
    ...actual,
    holdUnsentDraft: () => {
      holds.active += 1
      const release = actual.holdUnsentDraft()
      let released = false
      return () => {
        if (released) return
        released = true
        holds.active -= 1
        release()
      }
    },
  }
})

const mutateAsync = vi.fn().mockResolvedValue({})
vi.mock('@/api/queries', () => ({
  useSendMessage: () => ({ mutateAsync, isPending: false }),
  useContinueRun: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useProviderStatus: () => ({ data: { providers: [{ provider: 'claude', status: 'connected', enabled: true }] }, isSuccess: true }),
}))
vi.mock('@/api/agent-accounts', () => ({ useAgentAccounts: () => ({ accounts: [], repoAccount: undefined }) }))

afterEach(cleanup)

// A step change shows the new step; jsdom has no scrollIntoView.
Element.prototype.scrollIntoView = vi.fn()
beforeEach(() => {
  mutateAsync.mockClear().mockResolvedValue({})
})

// real-clock: createdAt is a fixed label; no check reads the date.
const run = { id: 'r1', title: 'Task', workflow: 'quick-task', task: 'Task', status: RUN_STATUS.waiting, createdAt: '2026-12-03T00:00:00.000Z', tokensUsed: 0, archived: false, runner: 'claude', steps: [] } satisfies ApiRun

const askA: ThreadAsk = {
  kind: 'ask',
  id: 'ask_a',
  resolved: false,
  placement: 'pinned',
  questions: [
    { header: 'Library', question: 'Which library?', options: [{ label: 'date-fns' }, { label: 'Luxon' }] },
    { header: 'Style', question: 'Which style?', options: [{ label: 'ISO' }, { label: 'Relative' }] },
  ],
}
const askB: ThreadAsk = { ...askA, id: 'ask_b' }
const singleAsk: ThreadAsk = {
  kind: 'ask',
  id: 'ask_single',
  resolved: false,
  placement: 'pinned',
  questions: [{ header: 'Library', question: 'Which library?', options: [{ label: 'date-fns' }, { label: 'Luxon' }] }],
}

function page(client: QueryClient, ui: ReactNode) {
  return <QueryClientProvider client={client}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>
}

const pinned = (ask: ThreadAsk) => <AskCard ask={ask} run={run} surface="decision-zone" />
const viewCard = (ask: ThreadAsk) => <AskCard ask={ask} run={run} surface="question" replyMode />

function cards() {
  return Array.from(document.querySelectorAll<HTMLElement>('[data-slot="ask-card"]'))
}
const pressed = (card: HTMLElement, name: RegExp) => within(card).getByRole('option', { name }).getAttribute('aria-selected')

describe('one answer draft per question id (hearsay-tools/squawk#4730)', () => {
  it('two cards for the same question share the options, other answers, comment, mode and step', () => {
    render(page(seedRunners(createQueryClient()), <>{pinned(askA)}{viewCard(askA)}</>))
    const [first, second] = cards() as [HTMLElement, HTMLElement]
    fireEvent.click(within(first).getByRole('option', { name: /date-fns/ }))
    expect(pressed(second, /date-fns/)).toBe('true')

    fireEvent.click(within(second).getByRole('button', { name: 'Next' }))
    expect(first.querySelector('[data-slot="ask-step-indicator"]')?.textContent).toBe('2 of 2')
    fireEvent.click(within(first).getByRole('option', { name: 'Write another answer…' }))
    fireEvent.change(within(first).getByRole('textbox', { name: 'Your answer' }), { target: { value: 'Calendar dates' } })
    expect(within(second).getByRole('textbox', { name: 'Your answer' })).toHaveProperty('value', 'Calendar dates')

    fireEvent.click(within(second).getByRole('button', { name: '+ Comment' }))
    expect(first.querySelector('[data-slot="ask-step-indicator"]')?.textContent).toBe('Comment (optional)')
    fireEvent.change(within(second).getByRole('textbox', { name: 'Additional comments (optional)' }), { target: { value: 'Keep UTC.' } })
    expect(within(first).getByRole('textbox', { name: 'Additional comments (optional)' })).toHaveProperty('value', 'Keep UTC.')

    fireEvent.click(within(first).getByRole('button', { name: 'Write a reply' }))
    expect(second.getAttribute('data-ask-mode')).toBe('reply')
    fireEvent.click(within(second).getByRole('button', { name: 'Options' }))
    expect(first.getAttribute('data-ask-mode')).toBe('options')

    fireEvent.click(within(first).getByRole('button', { name: 'Send answer' }))
    expect(mutateAsync).toHaveBeenCalledOnce()
    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Library: date-fns\nStyle: Calendar dates\n\nAdditional comments:\nKeep UTC.' })
  })

  it('shares the open comment of a single question', () => {
    render(page(seedRunners(createQueryClient()), <>{pinned(singleAsk)}{viewCard(singleAsk)}</>))
    const [first, second] = cards() as [HTMLElement, HTMLElement]
    fireEvent.click(within(first).getByRole('button', { name: '+ Add comment' }))
    fireEvent.change(within(second).getByRole('textbox', { name: 'Additional comments (optional)' }), { target: { value: 'Prefer v4.' } })
    expect(within(first).getByRole('textbox', { name: 'Additional comments (optional)' })).toHaveProperty('value', 'Prefer v4.')
  })

  it('a card that unmounts and mounts again for the same question shows the same draft', () => {
    const client = seedRunners(createQueryClient())
    const view = render(page(client, pinned(askA)))
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    view.rerender(page(client, null))
    expect(cards()).toHaveLength(0)
    view.rerender(page(client, viewCard(askA)))
    expect(document.querySelector('[data-slot="ask-step-indicator"]')?.textContent).toBe('2 of 2')
    fireEvent.click(screen.getByRole('button', { name: 'Back' }))
    expect(screen.getByRole('option', { name: /date-fns/ }).getAttribute('aria-selected')).toBe('true')
  })

  it('a card for another question starts with an empty draft', () => {
    const client = seedRunners(createQueryClient())
    render(page(client, <>{pinned(askA)}<AskCard ask={askB} run={{ ...run, id: 'r2' }} surface="decision-zone" /></>))
    const [first, second] = cards() as [HTMLElement, HTMLElement]
    fireEvent.click(within(first).getByRole('option', { name: /date-fns/ }))
    expect(pressed(second, /date-fns/)).toBe('false')
    expect(second.querySelector('[data-slot="ask-step-indicator"]')?.textContent).toBe('1 of 2')
  })

  it('keeps question A\'s draft while switching to question B, and drops A once A leaves the open set', () => {
    holds.active = 0
    const client = seedRunners(createQueryClient())
    function Harness({ ask, openIds }: { ask: ThreadAsk; openIds: ReadonlySet<string> }) {
      useDropAnsweredDraft(run.id, openIds)
      return pinned(ask)
    }
    const view = render(page(client, <Harness ask={askA} openIds={new Set([askA.id, askB.id])} />))
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    expect(holds.active).toBe(1)
    view.rerender(page(client, <Harness ask={askB} openIds={new Set([askA.id, askB.id])} />))
    expect(screen.getByRole('option', { name: /date-fns/ }).getAttribute('aria-selected')).toBe('false')
    expect(holds.active).toBe(1)
    view.rerender(page(client, <Harness ask={askA} openIds={new Set([askA.id, askB.id])} />))
    expect(screen.getByRole('option', { name: /date-fns/ }).getAttribute('aria-selected')).toBe('true')
    // Once A is answered elsewhere and leaves openIds, A's draft and hold are dropped.
    view.rerender(page(client, <Harness ask={askB} openIds={new Set([askB.id])} />))
    expect(holds.active).toBe(0)
    view.rerender(page(client, <Harness ask={askA} openIds={new Set([askB.id])} />))
    expect(screen.getByRole('option', { name: /date-fns/ }).getAttribute('aria-selected')).toBe('false')
  })

  it('drops the draft when the card shows its question answered', () => {
    holds.active = 0
    const client = seedRunners(createQueryClient())
    const view = render(page(client, pinned(askA)))
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    expect(holds.active).toBe(1)
    view.rerender(page(client, <AskCard ask={{ ...askA, resolved: true, answer: 'Library: Luxon' }} run={run} />))
    expect(holds.active).toBe(0)
  })

  it('reports an unsent answer draft once, with one card and with two cards on the same question', () => {
    holds.active = 0
    const client = seedRunners(createQueryClient())
    const view = render(page(client, pinned(askA)))
    expect(holds.active).toBe(0)
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    expect(holds.active).toBe(1)

    view.rerender(page(client, <>{pinned(askA)}{viewCard(askA)}</>))
    const [, second] = cards() as [HTMLElement, HTMLElement]
    fireEvent.click(within(second).getByRole('option', { name: /Luxon/ }))
    expect(holds.active).toBe(1)

    // Unselecting the only option leaves nothing a reload would lose.
    fireEvent.click(within(second).getByRole('option', { name: 'Write another answer…' }))
    expect(holds.active).toBe(0)
  })

  it('a delivered answer drops the draft', async () => {
    holds.active = 0
    const client = seedRunners(createQueryClient())
    render(page(client, <>{pinned(askA)}{viewCard(askA)}</>))
    const [first] = cards() as [HTMLElement]
    fireEvent.click(within(first).getByRole('option', { name: /date-fns/ }))
    fireEvent.click(within(first).getByRole('button', { name: 'Next' }))
    fireEvent.click(within(first).getByRole('option', { name: /ISO/ }))
    // The mocked send resolves at once; act settles the delivery before the checks.
    await act(async () => { fireEvent.click(within(first).getByRole('button', { name: 'Send answer' })) })
    expect(holds.active).toBe(0)
    expect(cards().every((card) => card.querySelector('[data-slot="ask-step-indicator"]')?.textContent === '1 of 2')).toBe(true)
  })
})

/** Session's composer binds the same holder; this stands in for it. */
function SessionComposerText({ runId }: { runId: string }) {
  const draft = useComposerDraft(runId)
  return <textarea aria-label="Session composer" value={draft.text} onChange={(event) => draft.setText(event.target.value)} />
}

describe('Write a reply and the task\'s plain composer (hearsay-tools/squawk#4730)', () => {
  const composer = () => screen.getByRole('textbox', { name: 'Session composer' })
  const replyField = () => screen.getByRole('textbox', { name: 'Reply to this question' })

  it('keeps its own per-question draft separate from the task\'s plain composer draft', () => {
    const client = seedRunners(createQueryClient())
    const view = render(page(client, <>{viewCard(singleAsk)}<SessionComposerText runId={run.id} /></>))
    fireEvent.change(composer(), { target: { value: 'Plain composer note' } })
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    expect(replyField()).toHaveProperty('value', '')
    fireEvent.change(replyField(), { target: { value: 'Keep both rows and log them' } })
    expect(composer()).toHaveProperty('value', 'Plain composer note')
    // A new mount of the card for the same question shows its own reply draft.
    view.rerender(page(client, <SessionComposerText runId={run.id} />))
    view.rerender(page(client, <>{viewCard(singleAsk)}<SessionComposerText runId={run.id} /></>))
    expect(replyField()).toHaveProperty('value', 'Keep both rows and log them')
    expect(composer()).toHaveProperty('value', 'Plain composer note')
  })

  it('never holds the page for a typed reply: the task keeps it', () => {
    const stop = trackTyping()
    try {
      render(page(seedRunners(createQueryClient()), viewCard(singleAsk)))
      fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
      fireEvent.input(replyField(), { target: { value: 'Keep both rows' } })
      expect(replyField()).toHaveProperty('value', 'Keep both rows')
      expect(hasUnsavedPageInput()).toBe(false)
    } finally {
      stop()
    }
  })

  it('Send reply delivers the question reply text and clears only that question draft', async () => {
    const client = seedRunners(createQueryClient())
    render(page(client, <>{viewCard(singleAsk)}<SessionComposerText runId={run.id} /></>))
    fireEvent.change(composer(), { target: { value: 'Keep plain note' } })
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    fireEvent.change(replyField(), { target: { value: 'Ask per file' } })
    // The mocked send resolves at once; act settles the delivery before the checks.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send reply' })) })
    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Ask per file' })
    expect(composer()).toHaveProperty('value', 'Keep plain note')
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    expect(replyField()).toHaveProperty('value', '')
  })

  it('keeps the plain composer text untouched when a reply settles after the card unmounts', async () => {
    let deliver = () => {}
    mutateAsync.mockImplementationOnce(() => new Promise((resolve) => { deliver = () => resolve({}) }))
    const client = seedRunners(createQueryClient())
    const view = render(page(client, viewCard(singleAsk)))
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    fireEvent.change(replyField(), { target: { value: 'Ask per file' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send reply' }))
    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Ask per file' })
    // Back to Session while the reply is in flight; the user types a plain message there.
    view.rerender(page(client, <SessionComposerText runId={run.id} />))
    fireEvent.change(composer(), { target: { value: 'One more thing' } })
    await act(async () => { deliver() })
    expect(composer()).toHaveProperty('value', 'One more thing')
  })
})

describe('an answer follows its question when the agent replaces the card', () => {
  const region = { header: 'Region', question: 'Deploy where?', options: [{ label: 'East' }, { label: 'West' }] }
  const note = { header: 'Note', question: 'What must they know?' }
  const extra = { header: 'When', question: 'Deploy when?' }
  const named = { ...note, id: 'note' }
  const both = [region, note]
  it.each([
    ['one is removed', both, [note], {}, { 0: 'After lunch' }],
    ['they change places', both, [note, region], { 1: ['East'] }, { 0: 'After lunch', 1: 'Near the users' }],
    ['one is added before them', both, [extra, region, note], { 1: ['East'] }, { 1: 'Near the users', 2: 'After lunch' }],
    ['one gets other words in its place', both, [region, { ...note, question: 'What else?' }], { 0: ['East'] }, { 0: 'Near the users', 1: 'After lunch' }],
    ['one with the same id is added', [{ ...region, id: 'q' }], [{ ...region, id: 'q' }, { ...note, id: 'q' }], { 0: ['East'] }, { 0: 'Near the users' }],
    ['two with the same id change places', [{ ...region, id: 'q' }, { ...note, id: 'q' }], [{ ...note, id: 'q' }, { ...region, id: 'q' }], { 1: ['East'] }, { 0: 'After lunch', 1: 'Near the users' }],
    ['one with another id takes the place of one', [region, named], [region, { ...extra, id: 'when' }], { 0: ['East'] }, { 0: 'Near the users' }],
    ['one with an id gets other words in another place', [region, named], [{ ...named, question: 'What else?' }], {}, { 0: 'After lunch' }],
  ])('when %s', (_name, questions, next, selections, otherAnswers) => {
    const draft = { ...EMPTY_ANSWER_DRAFT, questions, selections: { 0: ['East'] }, otherAnswers: { 0: 'Near the users', 1: 'After lunch' } }
    const kept = draftForQuestions(draft, next)
    expect([kept.selections, kept.otherAnswers]).toEqual([selections, otherAnswers])
  })
})
