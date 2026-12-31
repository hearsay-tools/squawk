import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, createEvent, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { type ReactNode } from 'react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ApiError } from '@/api/client'
import { createQueryClient } from '@/api/query-client'
import { openHumanWait, openQuestionWait } from '@/test/run-summary-fixture'
import { seedRunners } from '@/test/runners.testkit'
import { AskCard, AskContext } from './ask-card'
import type { ThreadAsk } from './thread-state'
import type { ApiRun, ProviderStatusResponse, StepState, SupervisorCard } from '@open-mercato/cezar-api-client'

const mutateAsync = vi.fn().mockResolvedValue({})
const continueAsync = vi.fn().mockResolvedValue({})
let providerStatus: ProviderStatusResponse
vi.mock('@/api/queries', () => ({
  useSendMessage: () => ({ mutateAsync, isPending: false }),
  useContinueRun: () => ({ mutateAsync: continueAsync, isPending: false }),
  useProviderStatus: () => ({ data: providerStatus, isSuccess: true }),
}))

// The thread's provider gate also reads the run's agent account; these tests use the default account.
vi.mock('@/api/agent-accounts', () => ({
  useAgentAccounts: () => ({ accounts: [], repoAccount: undefined }),
}))

afterEach(cleanup)

// A step change shows the new step (`revealStep`): spy on the scrolls it asks for.
const scrollIntoView = vi.fn()
Element.prototype.scrollIntoView = scrollIntoView

beforeEach(() => {
  scrollIntoView.mockClear()
  mutateAsync.mockClear().mockResolvedValue({})
  continueAsync.mockClear().mockResolvedValue({})
  providerStatus = {
    providers: [
      { provider: 'claude', status: 'connected', enabled: true },
      { provider: 'codex', status: 'not-installed', enabled: true },
      { provider: 'opencode', status: 'not-installed', enabled: true },
    ],
  }
})

const activeRun: ApiRun = {
  id: 'r1',
  title: 'Task',
  workflow: 'quick-task',
  task: 'Task',
  status: RUN_STATUS.waiting,
  createdAt: '2026-07-24T00:00:00.000Z',
  tokensUsed: 0,
  archived: false,
  runner: 'claude',
  steps: [],
  // The question's card is shown, so the Needs you tab shows (`questionWaits`).
  waits: [openQuestionWait()],
}

const step = (extra: Partial<StepState> = {}): StepState => ({
  id: 'task',
  name: 'Do the task',
  kind: STEP_KIND.agent,
  status: STEP_STATUS.done,
  iterations: 1,
  tokensUsed: 0,
  ...extra,
})

/** The run the feature exists for: the session closed while the question was unanswered. */
const closedRun: ApiRun = {
  ...activeRun,
  status: RUN_STATUS.done,
  steps: [step({ sessionId: 'sess-1' })],
}

/** The runners list is in the cache, as the app shell leaves it before a task opens. */
const withRunners = (ui: ReactNode) => (
  <QueryClientProvider client={seedRunners(createQueryClient())}>{ui}</QueryClientProvider>
)

const renderAsk = (ask: ThreadAsk, run: ApiRun = activeRun) => render(withRunners(
  <MemoryRouter>
    <AskCard ask={ask} run={run} />
  </MemoryRouter>,
))

const singleAsk: ThreadAsk = {
  kind: 'ask',
  id: 'ask_1',
  resolved: false,
  questions: [
    {
      header: 'Library',
      question: 'Which date library should I standardize on?',
      options: [
        { label: 'date-fns', description: 'Tree-shakeable' },
        { label: 'Luxon', description: 'Immutable, tz-aware' },
      ],
    },
  ],
}

it('hides Other for native option-only questions and still delivers an offered answer', async () => {
  const native: ThreadAsk = { ...singleAsk, questions: singleAsk.questions.map(question => ({ ...question, allowFreeText: false })) }
  renderAsk(native)
  expect(screen.queryByRole('option', { name: 'Write another answer…' })).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
  fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
  await waitFor(() => expect(mutateAsync).toHaveBeenCalled())
  expect(JSON.stringify(mutateAsync.mock.calls)).toContain('Library: date-fns')
})

it('renders each answer, including the custom answer, as one list row', () => {
  renderAsk(singleAsk)
  const list = screen.getByRole('listbox', { name: /Which date library/ })
  expect(within(list).getAllByRole('option')).toHaveLength(3)
  expect(within(list).getByRole('option', { name: 'Write another answer…' })).toBeTruthy()
})

const multiAsk: ThreadAsk = {
  kind: 'ask',
  id: 'ask_2',
  resolved: false,
  questions: [
    {
      header: 'Sections',
      question: 'Which settings sections?',
      multiSelect: true,
      options: [{ label: 'Profile' }, { label: 'Appearance' }, { label: 'Billing' }],
    },
  ],
}

const twoQuestionAsk: ThreadAsk = {
  kind: 'ask',
  id: 'ask_3',
  resolved: false,
  questions: [
    {
      header: 'Library',
      question: 'Which library?',
      options: [{ label: 'date-fns' }, { label: 'Luxon' }],
    },
    {
      header: 'Style',
      question: 'Which style?',
      options: [{ label: 'ISO' }, { label: 'Relative' }],
    },
  ],
}

describe('AskCard', () => {
  it('a single single-select question sends "header: label" on one tap (no Send button)', () => {
    renderAsk(singleAsk)
    expect(screen.queryByRole('button', { name: 'Send answer' })).toBeNull()
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Library: date-fns' })
  })

  it('multiple questions: stepped 1 of N posts every answer in one combined message and preserves drafts across steps', () => {
    renderAsk(twoQuestionAsk)
    expect(document.querySelector('[data-slot="ask-step-indicator"]')?.textContent).toBe('1 of 2')
    // Answering only the first question does NOT send, and does not resolve.
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    expect(mutateAsync).not.toHaveBeenCalled()
    // Advance to question 2; Send stays disabled until question 2 is answered.
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(document.querySelector('[data-slot="ask-step-indicator"]')?.textContent).toBe('2 of 2')
    expect((screen.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement).disabled).toBe(true)
    // Going back keeps question 1's selection intact.
    fireEvent.click(screen.getByRole('button', { name: /Back/ }))
    expect(screen.getByRole('option', { name: /date-fns/ }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    // Both answered → one combined message.
    fireEvent.click(screen.getByRole('option', { name: /Relative/ }))
    const send = screen.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement
    expect(send.disabled).toBe(false)
    fireEvent.click(send)
    expect(mutateAsync).toHaveBeenCalledTimes(1)
    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Library: date-fns\nStyle: Relative' })
  })

  it('a step change shows the new step: its footer, then its first line', () => {
    renderAsk(twoQuestionAsk)
    expect(scrollIntoView).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    const card = document.querySelector('[data-slot="ask-card"]')!
    expect(scrollIntoView.mock.contexts).toEqual([
      card.querySelector('[data-slot="ask-footer"]'),
      within(screen.getByRole('group', { name: 'Which style?' })).getByText('Which style?').parentElement,
    ])
    expect(scrollIntoView.mock.calls).toEqual([[{ block: 'nearest' }], [{ block: 'nearest' }]])
  })

  it('combines a chip answer and per-question Other text in one message across steps', () => {
    renderAsk(twoQuestionAsk)
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    const styleQuestion = screen.getByRole('group', { name: 'Which style?' })
    const send = screen.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement

    fireEvent.click(within(styleQuestion).getByRole('option', { name: 'Write another answer…' }))
    const answer = within(styleQuestion).getByRole('textbox', { name: 'Your answer' })
    expect(send.disabled).toBe(true)

    fireEvent.change(answer, { target: { value: '   ' } })
    expect(send.disabled).toBe(true)
    fireEvent.change(answer, { target: { value: 'A short custom style' } })
    // Navigating back and forward preserves the Other draft.
    fireEvent.click(screen.getByRole('button', { name: /Back/ }))
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveProperty('value', 'A short custom style')
    expect((screen.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement).disabled).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))

    expect(mutateAsync).toHaveBeenCalledWith({
      text: 'Library: date-fns\nStyle: A short custom style',
    })
  })

  it('a single single-select question sends Other text with an explicit Send', () => {
    renderAsk(singleAsk)

    fireEvent.click(screen.getByRole('option', { name: 'Write another answer…' }))
    const send = screen.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
      target: { value: 'A custom library' },
    })
    expect(send.disabled).toBe(false)
    fireEvent.click(send)

    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Library: A custom library' })
  })

  it('a multi-select question accepts Other text without a chip selection', () => {
    renderAsk(multiAsk)

    fireEvent.click(screen.getByRole('option', { name: 'Write another answer…' }))
    const send = screen.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement
    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), {
      target: { value: 'Only the account summary' },
    })
    expect(send.disabled).toBe(false)
    fireEvent.click(send)

    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Sections: Only the account summary' })
  })

  it('keeps a custom answer in the field when delivery fails', async () => {
    mutateAsync.mockRejectedValueOnce(new Error('temporary failure'))
    renderAsk(twoQuestionAsk)

    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    const styleQuestion = screen.getByRole('group', { name: 'Which style?' })
    fireEvent.click(within(styleQuestion).getByRole('option', { name: 'Write another answer…' }))
    const answer = within(styleQuestion).getByRole('textbox', { name: 'Your answer' })
    fireEvent.change(answer, { target: { value: 'A short custom style' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))

    expect((await screen.findByRole('alert')).textContent).toBe('temporary failure')
    expect(answer).toHaveProperty('value', 'A short custom style')
  })

  it('multi-select: Send is disabled until options are picked, then sends the comma-joined labels', () => {
    renderAsk(multiAsk)
    const send = screen.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    fireEvent.click(screen.getByRole('option', { name: /Profile/ }))
    fireEvent.click(screen.getByRole('option', { name: /Billing/ }))
    expect(send.disabled).toBe(false)
    fireEvent.click(send)
    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Sections: Profile, Billing' })
  })

  it('uses one listbox tab stop: arrows mark a row and Enter sends the marked single choice once', async () => {
    renderAsk(singleAsk)
    const list = screen.getByRole('listbox', { name: /Which date library/ })
    expect(list.hasAttribute('aria-activedescendant')).toBe(false)
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    const first = within(list).getByRole('option', { name: /date-fns/ })
    expect(first.getAttribute('data-marked')).toBe('true')
    expect(first.getAttribute('aria-selected')).toBe('false')
    fireEvent.keyDown(list, { key: 'Enter' })
    fireEvent.keyDown(list, { key: 'Enter' })
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1))
    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Library: date-fns' })
  })

  it('keeps focus on the listbox while the active descendant moves between options', () => {
    renderAsk(singleAsk)
    const list = screen.getByRole('listbox', { name: /Which date library/ })
    list.focus()
    expect(document.activeElement).toBe(list)
    expect(list.hasAttribute('aria-activedescendant')).toBe(false)

    for (const name of [/date-fns/, /Luxon/]) {
      fireEvent.keyDown(list, { key: 'ArrowDown' })
      expect(document.activeElement).toBe(list)
      const activeId = list.getAttribute('aria-activedescendant')
      expect(document.getElementById(activeId ?? '')).toBe(within(list).getByRole('option', { name }))
    }
  })

  it.each([
    ['shrinks', ['date-fns'], false],
    ['replaces the marked choice', ['date-fns', 'Temporal'], false],
    ['keeps the same choices', ['date-fns', 'Luxon'], true],
  ] as const)('keeps focus and only retains a valid mark when the list %s', (_change, labels, retained) => {
    const question = { ...singleAsk.questions[0]!, allowFreeText: false }
    const view = renderAsk({ ...singleAsk, questions: [question] })
    const list = screen.getByRole('listbox')
    list.focus()
    fireEvent.keyDown(list, { key: 'ArrowUp' })
    const marked = screen.getByRole('option', { name: /Luxon/ }).id
    expect(list.getAttribute('aria-activedescendant')).toBe(marked)

    const ask = { ...singleAsk, questions: [{ ...question, options: labels.map(label => ({ label })) }] }
    view.rerender(withRunners(<MemoryRouter><AskCard ask={ask} run={activeRun} /></MemoryRouter>))
    expect(document.activeElement).toBe(list)
    expect(list.getAttribute('aria-activedescendant')).toBe(retained ? marked : null)
    if (!retained) {
      fireEvent.keyDown(list, { key: 'Enter' })
      expect(mutateAsync).not.toHaveBeenCalled()
    }
  })

  it('clears the marked row after delivery settles, and ignores repeated or modified Enter', async () => {
    renderAsk(singleAsk)
    const list = screen.getByRole('listbox', { name: /Which date library/ })
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'Enter', repeat: true })
    fireEvent.keyDown(list, { key: 'Enter', ctrlKey: true })
    expect(mutateAsync).not.toHaveBeenCalled()
    fireEvent.keyDown(list, { key: 'Enter' })
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(list.hasAttribute('aria-activedescendant')).toBe(false))
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(mutateAsync).toHaveBeenCalledTimes(1)
  })

  it('marks a clicked row as the active row for later keyboard use', () => {
    renderAsk(multiAsk)
    const list = screen.getByRole('listbox', { name: /Which settings sections/ })
    const profile = within(list).getByRole('option', { name: /Profile/ })
    fireEvent.click(profile)
    expect(list.getAttribute('aria-activedescendant')).toBe(profile.id)
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    expect(list.getAttribute('aria-activedescendant')).not.toBe(profile.id)
  })

  it('moves on repeated arrows, ignores modified keys, and resets for a new ask with the same copy', () => {
    renderAsk(multiAsk)
    const list = screen.getByRole('listbox', { name: /Which settings sections/ })
    const first = within(list).getByRole('option', { name: /Profile/ })
    const second = within(list).getByRole('option', { name: /Appearance/ })
    const repeated = createEvent.keyDown(list, { key: 'ArrowDown', repeat: true })
    fireEvent(list, repeated)
    expect(repeated.defaultPrevented).toBe(true)
    expect(list.getAttribute('aria-activedescendant')).toBe(first.id)
    fireEvent.keyDown(list, { key: 'ArrowDown', ctrlKey: true })
    expect(list.getAttribute('aria-activedescendant')).toBe(first.id)
    fireEvent.keyDown(list, { key: 'ArrowDown', repeat: true })
    expect(list.getAttribute('aria-activedescendant')).toBe(second.id)

    cleanup()
    const sameCopy = { ...multiAsk, id: 'ask-next', askSeq: 2, questions: multiAsk.questions.map((question) => ({ ...question })) }
    const view = renderAsk({ ...multiAsk, id: 'ask-first', askSeq: 1 })
    const oldList = screen.getByRole('listbox', { name: /Which settings sections/ })
    fireEvent.keyDown(oldList, { key: 'ArrowDown' })
    view.rerender(withRunners(<MemoryRouter><AskCard ask={sameCopy} run={activeRun} /></MemoryRouter>))
    expect(screen.getByRole('listbox', { name: /Which settings sections/ }).hasAttribute('aria-activedescendant')).toBe(false)
  })

  it('does not consume bare page keys while the list has focus', () => {
    renderAsk(singleAsk)
    const list = screen.getByRole('listbox', { name: /Which date library/ })
    const seen: KeyboardEvent[] = []
    const onWindowKey = (event: Event) => seen.push(event as KeyboardEvent)
    window.addEventListener('keydown', onWindowKey)
    try {
      const event = createEvent.keyDown(list, { key: '1' })
      fireEvent(list, event)
      expect(seen.at(-1)?.key).toBe('1')
      expect(event.defaultPrevented).toBe(false)
    } finally {
      window.removeEventListener('keydown', onWindowKey)
    }
  })

  it('marks a choice with the comment open and Enter does not send', () => {
    renderAsk(singleAsk)
    fireEvent.click(screen.getByRole('button', { name: '+ Add comment' }))
    const list = screen.getByRole('listbox', { name: /Which date library/ })
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(within(list).getByRole('option', { name: /date-fns/ }).getAttribute('aria-selected')).toBe('true')
    expect(mutateAsync).not.toHaveBeenCalled()
  })

  it('marks a choice without sending when the question has several parts or choices', () => {
    renderAsk(twoQuestionAsk)
    const list = screen.getByRole('listbox', { name: /Which library/ })
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(within(list).getByRole('option', { name: /date-fns/ }).getAttribute('aria-selected')).toBe('true')
    expect(mutateAsync).not.toHaveBeenCalled()

    cleanup()
    renderAsk(multiAsk)
    const multiList = screen.getByRole('listbox', { name: /Which settings sections/ })
    fireEvent.keyDown(multiList, { key: 'ArrowDown' })
    fireEvent.keyDown(multiList, { key: 'Enter' })
    expect(within(multiList).getByRole('option', { name: /Profile/ }).getAttribute('aria-selected')).toBe('true')
    expect(mutateAsync).not.toHaveBeenCalled()
  })

  it('opens the custom answer row from Enter without sending', () => {
    renderAsk(singleAsk)
    const list = screen.getByRole('listbox', { name: /Which date library/ })
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'ArrowDown' })
    fireEvent.keyDown(list, { key: 'Enter' })
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toBeTruthy()
    expect(mutateAsync).not.toHaveBeenCalled()
  })

  it('a resolved ask keeps the question and options with no answer controls', () => {
    renderAsk({ ...singleAsk, resolved: true, answer: 'Library: date-fns' })
    expect(screen.getByText('Answered')).toBeTruthy()
    expect(screen.getByText(singleAsk.questions[0]!.question)).toBeTruthy()
    expect(screen.getByText('date-fns').closest('[data-selected]')?.getAttribute('data-selected')).toBe('true')
    expect(screen.getByText('Luxon')).toBeTruthy()
    expect(screen.getByText('Tree-shakeable')).toBeTruthy()
    expect(screen.queryByRole('option', { name: /date-fns/ })).toBeNull()
  })

  it.each([
    ['disabled', { provider: 'claude', status: 'connected', enabled: false }, 'Claude Code is disabled. Enable it in Settings → Agent defaults → Providers.'],
    ['disconnected', { provider: 'claude', status: 'disconnected', enabled: true }, 'Claude Code credentials are unavailable. Authorize it in Settings → Agent defaults → Providers.'],
  ] as const)('disables Ask submissions when its active provider is %s', (_case, claude, reason) => {
    providerStatus = {
      providers: [
        claude,
        { provider: 'codex', status: 'connected', enabled: true },
        { provider: 'opencode', status: 'not-installed', enabled: true },
      ],
    }

    renderAsk(singleAsk)

    expect((screen.getByRole('option', { name: /date-fns/ }) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByText(reason)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Configure providers' }).getAttribute('href')).toBe(
      '/settings/agent-defaults#providers',
    )
    expect(mutateAsync).not.toHaveBeenCalled()
  })
})

describe('AskCard — unified decision surface (hearsay-tools/squawk#4374)', () => {
  it('embeds free-text reply as a mode inside the decision surface and preserves drafts across switches', () => {
    render(withRunners(
      <MemoryRouter>
        <AskCard ask={{ ...twoQuestionAsk, placement: 'pinned' }} run={activeRun} surface="decision-zone" />
      </MemoryRouter>,
    ))
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    expect(document.querySelector('[data-slot="ask-card"]')?.getAttribute('data-ask-mode')).toBe('reply')
    const box = screen.getByRole('textbox', { name: 'Reply to this question' })
    fireEvent.change(box, { target: { value: 'Let us take a third path' } })
    // Switch back to Options: selection is still there, and switching back to Reply retains the draft.
    fireEvent.click(screen.getByRole('button', { name: 'Options' }))
    expect(screen.getByRole('option', { name: /date-fns/ }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    expect(screen.getByRole('textbox', { name: 'Reply to this question' })).toHaveProperty('value', 'Let us take a third path')
    fireEvent.click(screen.getByRole('button', { name: 'Send reply' }))
    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Let us take a third path' })
  })

  it('appends optional final comment step to multi-question answers and keeps progress dots non-interactive', () => {
    renderAsk(twoQuestionAsk)
    const dots = document.querySelector('[data-slot="ask-progress-dots"]')!
    expect(dots.querySelectorAll('button')).toHaveLength(0)

    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    const styleStep = screen.getByRole('button', { name: /Style/ })
    fireEvent.click(styleStep)
    expect(styleStep.getAttribute('aria-current')).toBe('step')
    fireEvent.click(screen.getByRole('option', { name: /ISO/ }))
    fireEvent.click(screen.getByRole('button', { name: '+ Comment' }))
    expect(document.querySelector('[data-slot="ask-step-indicator"]')?.textContent).toBe('Comment (optional)')
    expect(document.querySelector('[data-slot="ask-comment-step"]')?.textContent).toContain('date-fns')
    expect(document.querySelector('[data-slot="ask-comment-step"]')?.textContent).toContain('ISO')
    fireEvent.change(screen.getByRole('textbox', { name: 'Additional comments (optional)' }), {
      target: { value: 'Keep UTC everywhere.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(mutateAsync).toHaveBeenCalledWith({
      text: 'Library: date-fns\nStyle: ISO\n\nAdditional comments:\nKeep UTC everywhere.',
    })
  })

  // Changed by hearsay-tools/squawk#4711: Show context was a sheet over the card; it now goes to
  // the Needs you tab. Preserved: the decision zone keeps the context out of the fixed dock, and
  // the chosen options stay (the draft belongs to the question id).
  it('Show context on the pinned card goes to /tasks/:id/needs-you; no sheet opens and the chosen options stay', () => {
    render(withRunners(
      <MemoryRouter initialEntries={[`/tasks/${activeRun.id}`]}>
        <Routes>
          <Route path="/tasks/:id" element={(
            <AskCard
              ask={{ ...twoQuestionAsk, placement: 'pinned', context: 'Full architectural rationale in [decision](/tmp/decision.md).' }}
              run={activeRun}
              surface="decision-zone"
              onShowOrigin={vi.fn()}
            />
          )} />
          <Route path="/tasks/:id/needs-you" element={<p>Needs you tab</p>} />
        </Routes>
      </MemoryRouter>,
    ))
    expect(screen.queryByRole('region', { name: 'Context' })).toBeNull()
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    const showContext = screen.getByRole('link', { name: /Show context/ })
    expect(showContext.getAttribute('href')).toBe(`/tasks/${activeRun.id}/needs-you`)
    fireEvent.click(showContext)
    expect(screen.getByText('Needs you tab')).toBeTruthy()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
  })

  it('supports optional comment on single-question asks and disables one-tap send while open', () => {
    renderAsk(singleAsk)
    fireEvent.click(screen.getByRole('button', { name: '+ Add comment' }))
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    expect(mutateAsync).not.toHaveBeenCalled()
    const comment = screen.getByRole('textbox', { name: 'Additional comments (optional)' })
    fireEvent.change(comment, { target: { value: 'Prefer v4.' } })
    fireEvent.keyDown(comment, { key: 'Enter' })
    expect(mutateAsync).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(mutateAsync).toHaveBeenCalledWith({
      text: 'Library: date-fns\n\nAdditional comments:\nPrefer v4.',
    })
  })
})

describe('AskCard on the Needs you action view', () => {
  it('has the pinned card\'s controls, with Show where it was asked in place of Show context', () => {
    const [onShowOrigin, onStop, onFinish] = [vi.fn(), vi.fn(), vi.fn()]
    render(withRunners(<MemoryRouter>
      <AskCard ask={{ ...singleAsk, context: 'Why' }} run={activeRun} surface="question" replyMode onShowOrigin={onShowOrigin} onStop={onStop} onFinish={onFinish} />
    </MemoryRouter>))
    expect(screen.getByRole('option', { name: /date-fns/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Write a reply' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '+ Add comment' })).toBeTruthy()
    expect(screen.queryByRole('link', { name: /Show context/ })).toBeNull()
    for (const [name, action] of [['Show where it was asked', onShowOrigin], ['Stop', onStop], ['Finish', onFinish]] as const) {
      fireEvent.click(screen.getByRole('button', { name }))
      expect(action).toHaveBeenCalledOnce()
    }
  })

  it('shows the options and no mode switch when the host takes no reply', () => {
    render(withRunners(<MemoryRouter><AskCard ask={singleAsk} run={activeRun} surface="question" replyMode={false} /></MemoryRouter>))
    expect(screen.queryByRole('button', { name: 'Write a reply' })).toBeNull()
    expect(document.querySelector('[data-slot="ask-card"]')?.getAttribute('data-ask-mode')).toBe('options')
  })
})

describe('AskCard — answering after the session has ended', () => {
  /** A closed run whose finish the user sees; a resume names that finish. */
  const finishedRun: ApiRun = { ...closedRun, resultId: '5f0c8d3a-7b1e-4c62-9a4f-2d8e6b1c9f07' }
  const seenFinish = 'id:5f0c8d3a-7b1e-4c62-9a4f-2d8e6b1c9f07'

  it('a closed run resumes instead of replying, with the same answer text', async () => {
    renderAsk(singleAsk, finishedRun)
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    await waitFor(() => expect(continueAsync).toHaveBeenCalledTimes(1))
    // No runner override: answering a question must not silently switch the run's engine.
    expect(continueAsync).toHaveBeenCalledWith({ text: 'Library: date-fns', expectedResult: seenFinish })
    expect(mutateAsync).not.toHaveBeenCalled()
  })

  // The resume affordance must be identifiable without reading copy — and must NOT be claimed
  // by a live run's ordinary "pick one or more" hint, which sits in the same slot position.
  it('marks the delivery seam on the card, and only names the resume hint when resuming', () => {
    const { unmount } = renderAsk(twoQuestionAsk, activeRun)
    expect(document.querySelector('[data-slot="ask-card"]')?.getAttribute('data-delivery')).toBe('live')
    expect(document.querySelector('[data-slot="ask-resume-hint"]')).toBeNull()
    expect(document.querySelector('[data-slot="ask-progress-summary"]')).toBeTruthy()
    unmount()
    renderAsk(twoQuestionAsk, closedRun)
    expect(document.querySelector('[data-slot="ask-card"]')?.getAttribute('data-delivery')).toBe('resume')
    expect(document.querySelector('[data-slot="ask-resume-hint"]')).toBeTruthy()
  })

  it('combined Send on a closed run resumes once with every answer', async () => {
    renderAsk(twoQuestionAsk, finishedRun)
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    fireEvent.click(screen.getByRole('option', { name: /Relative/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Send answer & reopen' }))
    await waitFor(() => expect(continueAsync).toHaveBeenCalledTimes(1))
    expect(continueAsync).toHaveBeenCalledWith({
      text: 'Library: date-fns\nStyle: Relative',
      expectedResult: seenFinish,
    })
  })

  it('a stale record that still claims a live session falls back to a resume on 409', async () => {
    // The cockpit's cached record says `waiting`; the server has already closed the session.
    mutateAsync.mockRejectedValueOnce(new ApiError(409, 'session closed'))
    renderAsk(singleAsk, { ...activeRun, steps: [step({ sessionId: 'sess-1' })] })
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    await waitFor(() => expect(continueAsync).toHaveBeenCalledTimes(1))
    expect(continueAsync).toHaveBeenCalledWith({ text: 'Library: date-fns', expectedResult: 'none' })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('waits for idle teardown before retrying the continuation, without accepting a duplicate tap', async () => {
    mutateAsync.mockRejectedValueOnce(new ApiError(409, 'session closed'))
    let resolveContinuation: ((value: { continued: true }) => void) | undefined
    const continuation = new Promise<{ continued: true }>((resolve) => {
      resolveContinuation = resolve
    })
    continueAsync
      .mockRejectedValueOnce(new ApiError(409, 'run is still active'))
      .mockReturnValueOnce(continuation)
    renderAsk(singleAsk, { ...activeRun, steps: [step({ sessionId: 'sess-1' })] })

    const option = screen.getByRole('option', { name: /date-fns/ })
    fireEvent.click(option)
    await waitFor(() => expect(continueAsync).toHaveBeenCalledTimes(1))
    expect((option as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(option)

    await waitFor(() => expect(continueAsync).toHaveBeenCalledTimes(2))
    expect(continueAsync).toHaveBeenNthCalledWith(1, { text: 'Library: date-fns', expectedResult: 'none' })
    expect(continueAsync).toHaveBeenNthCalledWith(2, { text: 'Library: date-fns', expectedResult: 'none' })
    expect(mutateAsync).toHaveBeenCalledTimes(1)
    resolveContinuation?.({ continued: true })
    await waitFor(() => expect((option as HTMLButtonElement).disabled).toBe(false))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('does not silently switch to another connected provider when the run provider is unavailable', () => {
    providerStatus = {
      providers: [
        { provider: 'claude', status: 'disconnected', enabled: true },
        { provider: 'codex', status: 'connected', enabled: true },
        { provider: 'opencode', status: 'not-installed', enabled: true },
      ],
    }

    renderAsk(singleAsk, closedRun)

    expect((screen.getByRole('option', { name: /date-fns/ }) as HTMLButtonElement).disabled).toBe(true)
    expect(
      screen.getByText(
        'Claude Code credentials are unavailable. Authorize it in Settings → Agent defaults → Providers.',
      ),
    ).toBeTruthy()
    expect(continueAsync).not.toHaveBeenCalled()
  })

  it('a refused delivery is shown on the card instead of being dropped', async () => {
    continueAsync.mockRejectedValueOnce(new ApiError(409, 'no agent session to resume'))
    renderAsk(singleAsk, closedRun)
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    expect((await screen.findByRole('alert')).textContent).toBe('no agent session to resume')
  })

  it('a closed run that never recorded a session says so and stays inert', () => {
    renderAsk(singleAsk, { ...closedRun, steps: [step()] })
    expect((screen.getByRole('option', { name: /date-fns/ }) as HTMLButtonElement).disabled).toBe(true)
    expect(
      screen.getByText(
        'This session has ended and no agent session was recorded, so the answer cannot be delivered.',
      ),
    ).toBeTruthy()
    expect(mutateAsync).not.toHaveBeenCalled()
    expect(continueAsync).not.toHaveBeenCalled()
  })
})

// hearsay-tools/cezarion#1234: a question without options is open; the user types the answer.
const openAsk: ThreadAsk = {
  kind: 'ask',
  id: 'ask_open',
  resolved: false,
  questions: [{ header: 'Name', question: 'What should the command be called?' }],
}

describe('AskCard — open questions', () => {
  it('shows a text field instead of choices and sends "header: text"', () => {
    renderAsk(openAsk)
    const question = screen.getByRole('group', { name: 'What should the command be called?' })
    // No chips and no Other toggle: the field is the answer.
    expect(within(question).queryByRole('button')).toBeNull()
    expect(within(question).queryAllByRole('option')).toHaveLength(0)
    const answer = within(question).getByRole('textbox', { name: 'Your answer' })
    const send = screen.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    fireEvent.change(answer, { target: { value: '   ' } })
    expect(send.disabled).toBe(true)
    fireEvent.change(answer, { target: { value: 'cez ask' } })
    expect(send.disabled).toBe(false)
    fireEvent.click(send)
    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Name: cez ask' })
  })

  it('beside a choice question, one Send answers both', () => {
    renderAsk({ ...openAsk, questions: [singleAsk.questions[0]!, openAsk.questions[0]!] })
    // The card is not one-tap any more: the chip only selects.
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    expect(mutateAsync).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    const send = screen.getByRole('button', { name: 'Send answer' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'Your answer' }), { target: { value: 'cez ask' } })
    fireEvent.click(send)
    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Library: date-fns\nName: cez ask' })
  })

  it('notified to the supervisor, an open question stays interactive with the Supervisor notified badge', () => {
    renderAsk({ ...openAsk, routedToParent: true, parentRunId: '11111111-2222-4333-8444-555555555555' })
    expect(screen.getByText('What should the command be called?')).toBeTruthy()
    expect(screen.getByRole('textbox', { name: 'Your answer' })).toBeTruthy()
    expect(document.querySelector('[data-slot="ask-supervisor-notified"]')?.textContent).toBe('Supervisor notified')
  })
})

describe('AskCard for a supervised task question (hearsay-tools/squawk#4779)', () => {
  const parentId = '11111111-2222-4333-8444-555555555555'
  it('renders interactive controls with a Supervisor notified badge and sends askSeq', async () => {
    renderAsk({ ...singleAsk, askSeq: 7, routedToParent: true, parentRunId: parentId })
    expect(screen.getByText('Which date library should I standardize on?')).toBeTruthy()
    expect(document.querySelector('[data-slot="ask-supervisor-notified"]')?.textContent).toBe('Supervisor notified')
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ text: 'Library: date-fns', askSeq: 7 }))
  })

  it('shows the Supervisor notified badge for a task with top-level supervisorRunId', () => {
    renderAsk(singleAsk, { ...activeRun, supervisorRunId: parentId })
    expect(document.querySelector('[data-slot="ask-supervisor-notified"]')?.textContent).toBe('Supervisor notified')
    expect(screen.getByRole('option', { name: /date-fns/ })).toBeTruthy()
  })

  it('does not fall back to continue when POST /messages returns stale_question', async () => {
    mutateAsync.mockRejectedValueOnce(new ApiError(409, 'Question is no longer pending', { code: 'stale_question' }))
    renderAsk({ ...singleAsk, askSeq: 7, routedToParent: true, parentRunId: parentId }, { ...activeRun, steps: [step({ sessionId: 'sess-1' })] })
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(continueAsync).not.toHaveBeenCalled()
  })

  it('Show context on a supervised question\'s pinned card in Session: a link to /tasks/:id/needs-you, no sheet (hearsay-tools/squawk#4711)', () => {
    render(withRunners(
      <MemoryRouter>
        <AskCard ask={{ ...singleAsk, context: 'The parser plan.', placement: 'pinned', routedToParent: true, parentRunId: parentId }} run={activeRun} surface="decision-zone" />
      </MemoryRouter>,
    ))
    const link = screen.getByRole('link', { name: 'Show context' })
    expect(link.getAttribute('href')).toBe(`/tasks/${activeRun.id}/needs-you`)
    expect(document.querySelector('[data-slot="ask-supervisor-notified"]')?.textContent).toBe('Supervisor notified')
    fireEvent.click(link)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Context' })).toBeNull()
  })

  it.each([true, false])('Show context selects the backing question by draft key (blocking: %s)', (blocking) => {
    const id = '00000000-0000-4000-8000-0000000000c5'
    const run: ApiRun = { ...activeRun, waits: [], cards: [{
      // oxlint-disable-next-line cez/test-enum-literal -- Supervisor Card phase, not a wait phase
      id, kind: 'question', authority: 'supervisor', blocking, notify: 'while-open', phase: 'open',
      title: 'Choose', payload: { askSeq: 7 }, createdAt: activeRun.createdAt, updatedAt: activeRun.createdAt, createdByRunId: activeRun.id,
    }] }
    render(withRunners(
      <MemoryRouter>
        <AskCard ask={{ ...singleAsk, context: 'The plan.', placement: 'pinned' }} draftKey={id} run={run} surface="decision-zone" />
      </MemoryRouter>,
    ))
    expect(screen.getByRole('link', { name: 'Show context' }).getAttribute('href')).toBe(`/tasks/${run.id}/needs-you?card=${id}`)
  })

  // A recovered or legacy ask has its card in the transcript but none on its wait: no Needs you tab,
  // so `Show context` would go to a route that sends the user back.
  it('offers no Show context while no question waits, and offers Show where it was asked instead (hearsay-tools/squawk#4711)', () => {
    const onShowOrigin = vi.fn()
    const recovered = { ...activeRun, waits: [openHumanWait(2)] }
    render(withRunners(
      <MemoryRouter>
        <AskCard ask={{ ...singleAsk, context: 'The parser plan.', placement: 'pinned' }} run={recovered} surface="decision-zone" onShowOrigin={onShowOrigin} />
        <AskCard ask={{ ...singleAsk, context: 'The parser plan.', placement: 'pinned', routedToParent: true, parentRunId: parentId }} run={recovered} surface="decision-zone" onShowOrigin={onShowOrigin} />
      </MemoryRouter>,
    ))
    expect(screen.queryByRole('link', { name: 'Show context' })).toBeNull()
    expect(screen.getAllByRole('button', { name: 'Show where it was asked' })).toHaveLength(2)
  })

  it('omits the Supervisor notified badge once a legacy fallback hands the question back', () => {
    renderAsk({ ...singleAsk, routedToParent: false, parentRunId: parentId }, { ...activeRun, supervisorRunId: parentId })
    expect(screen.getByRole('option', { name: /date-fns/ })).toBeTruthy()
    expect(document.querySelector('[data-slot="ask-supervisor-notified"]')).toBeNull()
  })

  it('says the parent answered it', () => {
    renderAsk({ ...singleAsk, resolved: true, answeredBy: 'parent' })
    expect(screen.getByText('Answered by parent')).toBeTruthy()
  })

  // hearsay-tools/cezarion#1260: a question Finish closed was never answered.
  it('says Finish closed a question nobody answered', () => {
    renderAsk({ ...singleAsk, resolved: true, closed: 'finish' })
    expect(screen.getByText('Closed when the task finished')).toBeTruthy()
    expect(screen.queryByText('Answered')).toBeNull()
  })

  // hearsay-tools/cezarion#2410: a worker question closes with its parent or itself, or is not delivered.
  it.each([
    ['parent-stopped', 'Closed when the parent stopped'],
    ['worker-stopped', 'Closed when the worker stopped'],
    ['undeliverable', 'Closed: not delivered'],
  ] as const)('says why a worker question closed (%s)', (closed, label) => {
    renderAsk({ ...singleAsk, resolved: true, closed })
    expect(screen.getByText(label)).toBeTruthy()
    expect(screen.queryByText('Answered')).toBeNull()
  })
})

// hearsay-tools/cezarion#1458: the agent's draft or findings, as Markdown above the questions.
describe('AskCard context', () => {
  const context = 'The plan has **two** steps.\n\n- parse\n- render'

  it('renders the full context in an agent response before the first question', () => {
    renderAsk({ ...singleAsk, context })
    const region = screen.getByRole('region', { name: 'Context' })
    expect(within(region).getByText('two').closest('[data-streamdown="strong"]')).not.toBeNull()
    expect(within(region).getAllByRole('listitem')).toHaveLength(2)
    const question = screen.getByText('Which date library should I standardize on?')
    expect(region.compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('renders it on a card routed to the parent too', () => {
    renderAsk({ ...singleAsk, context, routedToParent: true, parentRunId: '11111111-2222-4333-8444-555555555555' })
    expect(within(screen.getByRole('region', { name: 'Context' })).getByText('two').closest('[data-streamdown="strong"]')).not.toBeNull()
  })

  it('keeps the context after answering and omits it only when absent', () => {
    renderAsk(singleAsk)
    expect(screen.queryByRole('region', { name: 'Context' })).toBeNull()
    expect(screen.getByText('Which date library should I standardize on?')).toBeTruthy()
    cleanup()
    renderAsk({ ...singleAsk, context, resolved: true, answer: 'Library: Luxon' })
    expect(screen.getByRole('region', { name: 'Context' })).toBeTruthy()
    expect(screen.getByText('Luxon').closest('[data-selected]')?.getAttribute('data-selected')).toBe('true')
  })
})

describe('answered question history', () => {
  it.each([
    ['Library: A custom library', 'A custom library'],
    ['Library: First line\nSecond line', 'First line\nSecond line'],
  ])('quotes Other replies: %s', (answer, text) => {
    renderAsk({ ...singleAsk, resolved: true, answer })
    expect(screen.getByText('Other')).toBeTruthy()
    expect(document.querySelector('blockquote')?.textContent).toBe(text)
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('preserves multiple selections and matches whole labels containing commas', () => {
    renderAsk({ ...multiAsk, resolved: true, answer: 'Sections: Billing, Profile' })
    expect([...document.querySelectorAll('[data-selected="true"]')].map(row => row.textContent)).toEqual([
      expect.stringContaining('Profile'), expect.stringContaining('Billing'),
    ])
    cleanup()
    renderAsk({ ...multiAsk, questions: [{ ...multiAsk.questions[0]!, options: [{ label: 'A, B' }, { label: 'C' }] }], resolved: true, answer: 'Sections: A, B' })
    expect(screen.getByText('A, B').closest('[data-selected]')?.getAttribute('data-selected')).toBe('true')
  })

  it('keeps open replies and unmatched multi-question replies without guessing selections', () => {
    renderAsk({ ...singleAsk, questions: [{ header: 'Notes', question: 'Any notes?' }], resolved: true, answer: 'Notes: Keep the filters.' })
    expect(document.querySelector('blockquote')?.textContent).toBe('Keep the filters.')
    expect(screen.queryByText('Other')).toBeNull()
    cleanup()
    renderAsk({ ...twoQuestionAsk, resolved: true, answer: 'Please use the existing style.' })
    expect(document.querySelector('blockquote')?.textContent).toBe('Please use the existing style.')
    expect(document.querySelector('[data-selected="true"]')).toBeNull()
    expect(screen.getByText('Which library?')).toBeTruthy()
    expect(screen.getByText('Which style?')).toBeTruthy()
  })
})

it('clears a custom answer when its Other control closes and opens it empty on the next click', () => {
  renderAsk(singleAsk)
  const other = screen.getByRole('option', { name: 'Write another answer…' })
  fireEvent.click(other)
  const answer = screen.getByRole('textbox', { name: 'Your answer' })
  fireEvent.change(answer, { target: { value: 'Custom library' } })
  expect(other.getAttribute('aria-controls')).toBe(answer.id)
  expect(other.getAttribute('aria-expanded')).toBe('true')
  fireEvent.click(other)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(other.getAttribute('aria-controls')).toBeNull()
  expect(other.getAttribute('aria-expanded')).toBe('false')
  expect(screen.queryByRole('button', { name: 'Send answer' })).toBeNull()
  fireEvent.click(other)
  expect(screen.getByRole('textbox', { name: 'Your answer' })).toHaveProperty('value', '')
  expect(screen.getByRole('button', { name: 'Send answer' })).toHaveProperty('disabled', true)
  expect(mutateAsync).not.toHaveBeenCalled()
})

it('replaces Other with a chip without keeping the old custom answer', () => {
  renderAsk(twoQuestionAsk)
  const library = screen.getByRole('group', { name: 'Which library?' })
  fireEvent.click(within(library).getByRole('option', { name: 'Write another answer…' }))
  fireEvent.change(within(library).getByRole('textbox'), { target: { value: 'Discard this' } })
  fireEvent.click(within(library).getByRole('option', { name: 'Luxon' }))
  expect(within(library).queryByRole('textbox')).toBeNull()
  expect(within(library).getByRole('option', { name: 'Luxon' }).getAttribute('aria-selected')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: /Next/ }))
  fireEvent.click(screen.getByRole('option', { name: 'ISO' }))
  fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
  expect(mutateAsync).toHaveBeenCalledWith({ text: 'Library: Luxon\nStyle: ISO' })
})

it('deselects one multi-select option while retaining the other answer', () => {
  renderAsk(multiAsk)
  const profile = screen.getByRole('option', { name: 'Profile' })
  const billing = screen.getByRole('option', { name: 'Billing' })
  fireEvent.click(profile)
  fireEvent.click(billing)
  fireEvent.click(profile)
  expect(profile.getAttribute('aria-selected')).toBe('false')
  expect(billing.getAttribute('aria-selected')).toBe('true')
  fireEvent.click(screen.getByRole('button', { name: 'Send answer' }))
  expect(mutateAsync).toHaveBeenCalledWith({ text: 'Sections: Billing' })
})

it('trims an open answer and keeps Send disabled for whitespace', () => {
  renderAsk({ ...singleAsk, questions: [{ header: 'Notes', question: 'Any notes?' }] })
  expect(screen.queryByRole('option', { name: 'Write another answer…' })).toBeNull()
  const send = screen.getByRole('button', { name: 'Send answer' })
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '   ' } })
  expect(send).toHaveProperty('disabled', true)
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '  Keep the parser  ' } })
  expect(send).toHaveProperty('disabled', false)
  fireEvent.click(send)
  expect(mutateAsync).toHaveBeenCalledWith({ text: 'Notes: Keep the parser' })
})

it('replays structured answers with additional comments without demoting the chosen option to Other', () => {
  renderAsk({
    ...twoQuestionAsk,
    resolved: true,
    answer: 'Library: Luxon\nStyle: ISO\n\nAdditional comments:\nKeep the bundle small.',
  })
  const selected = [...document.querySelectorAll('[data-slot="ask-answers"] [data-selected="true"]')].map(
    (el) => el.textContent,
  )
  expect(selected.some((text) => text?.includes('Luxon'))).toBe(true)
  expect(selected.some((text) => text?.includes('ISO'))).toBe(true)
  expect(selected.some((text) => text?.includes('Other'))).toBe(false)
  expect(screen.getByText('Additional comments')).toBeTruthy()
  expect(screen.getByText('Keep the bundle small.')).toBeTruthy()
})

describe('AskCard — Other focus, placeholders, and selected option contrast (hearsay-tools/squawk#4386)', () => {
  it('auto-focuses the Other textarea when selected, shows a helpful placeholder, and does not steal focus on unrelated re-renders', () => {
    const { rerender } = renderAsk(singleAsk)
    const other = screen.getByRole('option', { name: 'Write another answer…' })
    fireEvent.click(other)

    const textarea = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Your answer' })
    expect(document.activeElement).toBe(textarea)
    expect(textarea.placeholder).toBe('Type your custom answer…')

    // Moving focus elsewhere and re-rendering with fresh prop references must not steal focus back.
    other.focus()
    expect(document.activeElement).toBe(other)
    rerender(withRunners(
      <MemoryRouter>
        <AskCard
          ask={{ ...singleAsk, questions: singleAsk.questions.map((q) => (q.options ? { ...q, options: [...q.options] } : { ...q })) }}
          run={{ ...activeRun, tokensUsed: 42 }}
        />
      </MemoryRouter>,
    ))
    expect(document.activeElement).toBe(other)
  })

  it('does not steal focus when stepping back to a question whose Other input is already open', () => {
    renderAsk(twoQuestionAsk)
    fireEvent.click(screen.getByRole('option', { name: 'Write another answer…' }))
    const answer = screen.getByRole('textbox', { name: 'Your answer' })
    expect(document.activeElement).toBe(answer)
    fireEvent.change(answer, { target: { value: 'Day.js' } })

    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    const back = screen.getByRole('button', { name: /Back/ })
    back.focus()
    fireEvent.click(back)

    expect(document.activeElement).not.toBe(screen.getByRole('textbox', { name: 'Your answer' }))
  })

  it('shows a helpful placeholder on open-ended question textareas', () => {
    renderAsk(openAsk)
    const textarea = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Your answer' })
    expect(textarea.placeholder).toBe('Type your answer…')
  })

  it('keeps high-contrast border and subtle fill tint on selected options and Other in both dark and light themes', () => {
    renderAsk(multiAsk)
    const profile = screen.getByRole('option', { name: 'Profile' })
    const billing = screen.getByRole('option', { name: 'Billing' })
    const other = screen.getByRole('option', { name: 'Write another answer…' })

    fireEvent.click(profile)
    expect(profile.className).toContain('border-accent-strong')
    expect(profile.className).toContain('bg-accent-strong/15')
    expect(profile.className).not.toContain('[html:not(.light)_&]:bg-card')
    expect(billing.className).toContain('border-border')
    expect(billing.className).toContain('bg-card')

    fireEvent.click(other)
    expect(other.className).toContain('border-accent-strong')
    expect(other.className).toContain('bg-accent-strong/15')
    expect(other.className).not.toContain('[html:not(.light)_&]:bg-card')
  })
})

describe('AskCard on a phone (hearsay-tools/squawk#4584)', () => {
  const renderPinned = (ask: ThreadAsk) => render(withRunners(
    <MemoryRouter><AskCard ask={{ ...ask, placement: 'pinned' }} run={activeRun} surface="decision-zone" compact /></MemoryRouter>,
  ))

  it('names the context link in short, and changes the send hint when the comment opens', () => {
    renderPinned({ ...singleAsk, context: 'Why it matters.' })
    // The compact header: the context link reads "Context" and keeps its spoken name.
    expect(screen.getByRole('link', { name: 'Show context' }).textContent).toBe('Context')
    expect(document.querySelector('[data-slot="ask-hint"]')?.textContent).toBe('Choose an option to send.')
    fireEvent.click(screen.getByRole('button', { name: '+ Add comment' }))
    expect(document.querySelector('[data-slot="ask-hint"]')?.textContent).toBe('Choose an answer, then send.')
  })

  // hearsay-tools/squawk#4912: a phone has no hover tooltip, so the control carries a visible label.
  it('shows the origin control with a visible label in the phone header when there is no context', () => {
    const onShowOrigin = vi.fn()
    render(withRunners(<MemoryRouter>
      <AskCard ask={{ ...singleAsk, placement: 'pinned' }} run={activeRun} surface="decision-zone" onShowOrigin={onShowOrigin} compact />
    </MemoryRouter>))
    const origin = screen.getByRole('button', { name: 'Where asked' })
    expect(origin.textContent).toBe('Where asked')
    expect(origin.getAttribute('title')).toBe('Show where it was asked')
    // Every Button size lifts its hit area to 44×44 on a touch viewport.
    expect(origin.getAttribute('data-button-size')).toBe('sm')
    expect(origin.className).toEqual(expect.stringContaining('touch:h-tap'))
    expect(origin.className).toEqual(expect.stringContaining('touch:min-w-tap'))
    fireEvent.click(origin)
    expect(onShowOrigin).toHaveBeenCalledOnce()
  })

  // hearsay-tools/squawk#4711, spec frame P7: the Needs you action view on a phone.
  it('gives the action view card on a phone the one-row header', () => {
    const onShowOrigin = vi.fn()
    render(withRunners(<MemoryRouter>
      <AskCard ask={{ ...singleAsk, placement: 'pinned', context: 'Why it matters.' }} run={activeRun} surface="question" onShowOrigin={onShowOrigin} replyMode compact />
    </MemoryRouter>))
    expect(document.querySelector('[data-slot="ask-header"]')?.getAttribute('data-compact')).toBe('true')
    expect(screen.queryByRole('link', { name: 'Show context' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Where asked' }).textContent).toBe('Where asked')
    expect(document.querySelector('[data-slot="ask-hint"]')?.textContent).toBe('Choose an option to send.')
  })

  it('shows the matching send hint for multi-select, multi-question, and closed asks in compact mobile mode (hearsay-tools/squawk#4855)', () => {
    const { unmount } = renderPinned(multiAsk)
    expect(document.querySelector('[data-slot="ask-hint"]')?.textContent).toBe('Choose an answer, then send.')
    unmount()

    const stepped = renderPinned(twoQuestionAsk)
    expect(document.querySelector('[data-slot="ask-hint"]')?.textContent).toBe('Choose an answer, then send.')
    expect(document.querySelector('[data-slot="ask-resume-hint"]')).toBeNull()
    stepped.unmount()

    render(withRunners(<MemoryRouter>
      <AskCard ask={{ ...twoQuestionAsk, placement: 'pinned' }} run={closedRun} surface="decision-zone" compact />
    </MemoryRouter>))
    expect(document.querySelector('[data-slot="ask-hint"]')).toBeNull()
    expect(document.querySelector('[data-slot="ask-resume-hint"]')?.textContent).toBe('Reopens the closed session.')
  })

  it('keeps Back and Next on the phone footer\'s own step row at every step', () => {
    renderPinned(twoQuestionAsk)
    const nav = () => document.querySelector('[data-slot="ask-step-nav"]')!
    const labels = (root: Element | null) => [...(root?.querySelectorAll('button') ?? [])].map((button) => button.textContent?.trim())
    expect(labels(nav())).toEqual(['Next'])
    expect(nav().querySelector('[data-slot="ask-progress-dots"]')).not.toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Next/ }))
    expect(labels(nav())).toEqual(['Back', 'Send answer'])
    // The comment and the run controls never share the step row.
    expect(labels(document.querySelector('[data-slot="ask-secondary-actions"]'))).toContain('+ Comment')
    expect(nav().contains(document.querySelector('[data-slot="ask-secondary-actions"]'))).toBe(false)
    // Fully answered and back on an earlier step: the step row keeps one action, and Send moves below.
    fireEvent.click(screen.getByRole('option', { name: /Relative/ }))
    fireEvent.click(screen.getByRole('button', { name: /Back/ }))
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    expect(labels(nav())).toEqual(['Next'])
    expect(labels(document.querySelector('[data-slot="ask-secondary-actions"]'))).toContain('Send answer')
  })

  it('shows the heading and the step in the desktop header', () => {
    render(withRunners(<MemoryRouter>
      <AskCard ask={{ ...twoQuestionAsk, context: 'Why it matters.' }} run={activeRun} surface="question" replyMode />
    </MemoryRouter>))
    expect(document.querySelector('[data-slot="ask-header"]')?.hasAttribute('data-compact')).toBe(false)
    expect(screen.getByText('Needs your answer').className).not.toContain('sr-only')
    expect(document.querySelector('[data-slot="ask-step-indicator"]')?.textContent).toBe('1 of 2')
  })

  it('keeps the heading visible in compact mode when Write a reply is off', () => {
    render(withRunners(<MemoryRouter>
      <AskCard
        ask={{ ...twoQuestionAsk, context: 'Why it matters.' }}
        run={activeRun}
        surface="question"
        replyMode={false}
        compact
      />
    </MemoryRouter>))
    expect(document.querySelector('[data-slot="ask-header"]')?.getAttribute('data-compact')).toBe('true')
    expect(screen.getByText('Needs your answer').className).not.toContain('sr-only')
    expect(document.querySelector('[data-slot="ask-step-indicator"]')?.className).not.toContain('sr-only')
  })
})

// hearsay-tools/squawk#4713: a supervised task's transcript inside its supervisor's Activity tab.
const CARD_OPEN: SupervisorCard['phase'] = 'open'

describe('AskCard — read only', () => {
  const parentId = '11111111-2222-4333-8444-555555555555'
  const readOnly = (ask: ThreadAsk, extra: { surface?: 'transcript' | 'question' } = {}) => render(withRunners(
    <MemoryRouter initialEntries={['/p/acme/tasks/parent/overview/task/r1']}>
      <AskCard ask={ask} run={activeRun} readOnly {...extra} />
    </MemoryRouter>,
  ))

  it('does not drop an active draft when a read-only transcript has the same ask ID', () => {
    const view = (peek: boolean) => <MemoryRouter>
      <AskCard ask={twoQuestionAsk} run={activeRun} />
      {peek ? <AskCard ask={{ ...twoQuestionAsk, resolved: true }} run={activeRun} readOnly /> : null}
    </MemoryRouter>
    const client = seedRunners(createQueryClient())
    const { rerender } = render(<QueryClientProvider client={client}>{view(false)}</QueryClientProvider>)
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    rerender(<QueryClientProvider client={client}>{view(true)}</QueryClientProvider>)
    expect(screen.getByRole('option', { name: /date-fns/ }).getAttribute('aria-selected')).toBe('true')
  })

  it('a supervised ask with readOnly stays read-only with Supervisor notified and a link to the task page', () => {
    readOnly({ ...singleAsk, routedToParent: true, parentRunId: parentId })
    expect(document.querySelector('[data-slot="ask-card"]')?.getAttribute('data-read-only')).toBe('true')
    expect(document.querySelector('[data-slot="ask-supervisor-notified"]')?.textContent).toBe('Supervisor notified')
    expect(screen.getByText('Which date library should I standardize on?')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'task\'s own page' }).getAttribute('href')).toBe('/p/acme/tasks/r1')
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('any other pending ask shows its questions and options as text and a link to the task\'s own page, with no controls', () => {
    readOnly(twoQuestionAsk, { surface: 'question' })
    const card = document.querySelector('[data-slot="ask-card"]')!
    expect(card.getAttribute('data-read-only')).toBe('true')
    expect(screen.getByText('Which library?')).toBeTruthy()
    expect(screen.getByText('Which style?')).toBeTruthy()
    expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual(['date-fns', 'Luxon', 'ISO', 'Relative'])
    expect(screen.getByRole('link', { name: 'task\'s own page' }).getAttribute('href')).toBe('/p/acme/tasks/r1')
    expect(screen.queryAllByRole('button')).toHaveLength(0)
    expect(screen.queryAllByRole('option')).toHaveLength(0)
    expect(screen.queryByRole('textbox')).toBeNull()
    expect(mutateAsync).not.toHaveBeenCalled()
  })

  it('names the attachments that the task\'s own page shows', () => {
    const run = { ...activeRun, cards: [{
      id: 'card-1', kind: 'question', authority: 'supervisor', blocking: true, notify: 'while-open', phase: CARD_OPEN, title: 'Library',
      payload: { askRequestId: singleAsk.id }, attachments: [{ type: 'markdown', text: 'Note' }],
      createdAt: activeRun.createdAt, updatedAt: activeRun.createdAt, createdByRunId: 'r1',
    }] } satisfies ApiRun
    render(withRunners(<MemoryRouter><AskCard ask={singleAsk} run={run} readOnly /></MemoryRouter>))
    expect(document.querySelector('[data-slot="ask-read-only-hint"]')?.textContent).toBe('See its 1 attachment and answer it on the task\'s own page.')
  })

  it('an open question with no options says it is answered in words', () => {
    readOnly({ ...singleAsk, questions: [{ header: 'Name', question: 'What should it be called?' }] })
    expect(document.querySelector('[data-slot="ask-open-routed"]')?.textContent).toContain('answered in words')
    expect(screen.queryByRole('textbox')).toBeNull()
  })

  it('in the transcript it keeps the context the agent sent above the card', () => {
    readOnly({ ...singleAsk, context: 'The parser plan.' })
    expect(screen.getByRole('region', { name: 'Context' }).textContent).toContain('The parser plan.')
  })
})

describe('AskContext typography (hearsay-tools/squawk#5142)', () => {
  it('takes the agent response body size, like the agent responses around it', () => {
    render(<MemoryRouter><AskContext text="The draft" /></MemoryRouter>)
    const context = screen.getByRole('region', { name: 'Context' })
    expect(context.className.split(' ').filter(name => /^text-(sm|xs|base)$/.test(name))).toEqual([])
    expect(context.parentElement?.className).toContain('text-[15px] md:text-[14px]')
  })
})

describe('AskContext actions (hearsay-tools/squawk#5130)', () => {
  it('has its time and the same Copy actions as an agent response', () => {
    const { container } = render(<MemoryRouter><AskContext text="Both limiters are wired." ts={activeRun.createdAt} /></MemoryRouter>)
    expect(container.querySelector('time')).not.toBeNull()
    const copy = screen.getByRole('button', { name: 'Copy reply' })
    expect(copy.textContent).toBe('Copy')
    expect(screen.getByRole('button', { name: 'Copy reply as markdown' }).textContent).toBe('Copy markdown')
    // A phone shows the icons on the label's line, and keeps the names for a screen reader.
    expect(copy.querySelector('[aria-live]')?.className).toBe('max-md:sr-only')
  })
})

describe('AskCard optionsDelivery and sendLabel (hearsay-tools/squawk#5207)', () => {
  it('routes one-tap option clicks through optionsDelivery with the tapped option instead of delivery.send', async () => {
    const optionsDelivery = vi.fn().mockResolvedValue(undefined)
    render(withRunners(
      <MemoryRouter>
        <AskCard ask={{ ...singleAsk, id: 'ask-opt-1' }} run={activeRun} optionsDelivery={optionsDelivery} />
      </MemoryRouter>,
    ))
    fireEvent.click(screen.getByRole('option', { name: /Luxon/ }))
    await waitFor(() => expect(optionsDelivery).toHaveBeenCalledTimes(1))
    expect(optionsDelivery).toHaveBeenCalledWith({
      selections: { 0: ['Luxon'] },
      otherAnswers: {},
      additionalComment: '',
    })
    expect(mutateAsync).not.toHaveBeenCalled()
  })

  it('uses sendLabel for stepped submit and preserves selections when optionsDelivery returns an error', async () => {
    const optionsDelivery = vi.fn().mockResolvedValueOnce('Card submit failed').mockResolvedValueOnce(undefined)
    render(withRunners(
      <MemoryRouter>
        <AskCard
          ask={{ ...twoQuestionAsk, id: 'ask-opt-2' }}
          run={closedRun}
          optionsDelivery={optionsDelivery}
          sendLabel="Answer & continue"
        />
      </MemoryRouter>,
    ))
    fireEvent.click(screen.getByRole('option', { name: /date-fns/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    fireEvent.click(screen.getByRole('option', { name: /ISO/ }))
    const sendBtn = screen.getByRole('button', { name: 'Answer & continue' })
    fireEvent.click(sendBtn)
    await waitFor(() => expect(optionsDelivery).toHaveBeenCalledTimes(1))
    expect(optionsDelivery).toHaveBeenCalledWith({
      selections: { 0: ['date-fns'], 1: ['ISO'] },
      otherAnswers: {},
      additionalComment: '',
    })
    // Error preserves draft so a retry submits the same answers.
    fireEvent.click(sendBtn)
    await waitFor(() => expect(optionsDelivery).toHaveBeenCalledTimes(2))
    expect(mutateAsync).not.toHaveBeenCalled()
    expect(continueAsync).not.toHaveBeenCalled()
  })

  it('rechecks MAX_ATTACHMENTS across overlapping paste batches and ignores stale completions after send', async () => {
    render(withRunners(
      <MemoryRouter>
        <AskCard ask={{ ...singleAsk, id: 'ask-paste-cap', askSeq: 12 }} run={activeRun} replyMode />
      </MemoryRouter>,
    ))
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    const replyBox = screen.getByRole('textbox', { name: 'Reply to this question' })
    const png = (name: string) => new File(['png-bytes'], name, { type: 'image/png' })
    const paste = (files: File[]) => {
      fireEvent.paste(replyBox, {
        clipboardData: {
          items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
          files,
        },
      })
    }

    // Two overlapping paste batches of 3 files each (6 total) must cap at 4 staged attachments.
    paste([png('a.png'), png('b.png'), png('c.png')])
    paste([png('d.png'), png('e.png'), png('f.png')])
    await waitFor(() => expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(4))

    // Remove all 4, then start a paste and send before encoding finishes — cleared draft must stay clean.
    while (screen.queryAllByRole('button', { name: /^Remove / }).length > 0) {
      fireEvent.click(screen.getAllByRole('button', { name: /^Remove / })[0]!)
    }
    fireEvent.change(replyBox, { target: { value: 'Ship it' } })
    paste([png('late.png')])
    fireEvent.click(screen.getByRole('button', { name: 'Send reply' }))
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledWith({ text: 'Ship it', askSeq: 12 }))
    // Re-open Write a reply and confirm late.png did not resurrect the cleared draft.
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Remove late.png' })).toBeNull())
  })

  it('keeps valid pasted files when a sibling fails to read and discards pastes that resolve after unmount', async () => {
    const view = render(withRunners(
      <MemoryRouter>
        <AskCard ask={{ ...singleAsk, id: 'ask-paste-partial', askSeq: 13 }} run={activeRun} replyMode />
      </MemoryRouter>,
    ))
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    const replyBox = screen.getByRole('textbox', { name: 'Reply to this question' })
    const good = new File(['ok'], 'good.png', { type: 'image/png' })
    const bad = new File(['bad'], 'bad.png', { type: 'image/png' })
    Object.defineProperty(bad, 'arrayBuffer', { value: () => Promise.reject(new Error('unreadable')) })
    fireEvent.paste(replyBox, {
      clipboardData: {
        items: [good, bad].map((file) => ({ kind: 'file', getAsFile: () => file })),
        files: [good, bad],
      },
    })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove good.png' })).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Remove bad.png' })).toBeNull()

    // Start a deferred paste and unmount before it resolves: remount must not see the stale attachment.
    let resolveDeferred!: (buf: ArrayBuffer) => void
    const deferred = new File(['slow'], 'after-unmount.png', { type: 'image/png' })
    Object.defineProperty(deferred, 'arrayBuffer', {
      value: () => new Promise<ArrayBuffer>((resolve) => { resolveDeferred = resolve }),
    })
    fireEvent.paste(replyBox, {
      clipboardData: {
        items: [{ kind: 'file', getAsFile: () => deferred }],
        files: [deferred],
      },
    })
    view.unmount()
    resolveDeferred(new TextEncoder().encode('slow').buffer)
    await new Promise((r) => setTimeout(r, 0))

    render(withRunners(
      <MemoryRouter>
        <AskCard ask={{ ...singleAsk, id: 'ask-paste-partial', askSeq: 13 }} run={activeRun} replyMode />
      </MemoryRouter>,
    ))
    expect(screen.queryByRole('button', { name: 'Remove after-unmount.png' })).toBeNull()
  })

  it('keeps an answer to a changed question when a paste from before the change ends', async () => {
    const paste = { ...singleAsk, id: 'ask-paste-changed', askSeq: 14 }
    const changed = { ...paste, questions: paste.questions.map((question) => ({ ...question, options: [{ label: 'Temporal' }, { label: 'Day.js' }] })) }
    const page = (ask: ThreadAsk) => <MemoryRouter><AskCard ask={ask} run={activeRun} replyMode /></MemoryRouter>
    const client = seedRunners(createQueryClient())
    const view = render(<QueryClientProvider client={client}>{page(paste)}</QueryClientProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    let endPaste!: (buffer: ArrayBuffer) => void
    const file = new File(['slow'], 'slow.png', { type: 'image/png' })
    Object.defineProperty(file, 'arrayBuffer', { value: () => new Promise<ArrayBuffer>((resolve) => { endPaste = resolve }) })
    fireEvent.paste(screen.getByRole('textbox', { name: 'Reply to this question' }), {
      clipboardData: { items: [{ kind: 'file', getAsFile: () => file }], files: [file] },
    })

    view.rerender(<QueryClientProvider client={client}>{page(changed)}</QueryClientProvider>)
    fireEvent.click(screen.getByRole('button', { name: 'Options' }))
    fireEvent.click(screen.getByRole('button', { name: '+ Add comment' }))
    fireEvent.click(screen.getByRole('option', { name: 'Temporal' }))
    await act(async () => endPaste(new TextEncoder().encode('slow').buffer))

    expect(screen.getByRole('option', { name: 'Temporal' }).getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove slow.png' })).toBeTruthy())
  })
})
