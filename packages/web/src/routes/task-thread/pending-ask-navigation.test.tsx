import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClientProvider } from '@tanstack/react-query'
import { MemoryRouter } from 'react-router'
import { useRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ApiRun } from '@open-mercato/cezar-api-client'
import { createQueryClient } from '@/api/query-client'
import { seedRunners } from '@/test/runners.testkit'
import { AskCard } from './ask-card'
import { AskOriginMarker, firstAnswerControl, jumpLabel, pinnedAnswerControl, pinnedAskFocus, usePinnedAskInView } from './pending-ask-navigation'
import type { ThreadAsk } from './thread-state'
import { JumpToLatestPill } from './thread-scroller'

vi.mock('@/api/queries', () => ({
  useSendMessage: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useContinueRun: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useProviderStatus: () => ({
    data: { providers: [{ provider: 'claude', status: 'connected', enabled: true }] },
    isSuccess: true,
  }),
}))

// The thread's provider gate also reads the run's agent account; these tests use the default account.
vi.mock('@/api/agent-accounts', () => ({
  useAgentAccounts: () => ({ accounts: [], repoAccount: undefined }),
}))

afterEach(cleanup)

const run: ApiRun = {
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
}

const ask = (overrides: Partial<ThreadAsk> = {}): ThreadAsk => ({
  kind: 'ask',
  id: 'q1',
  resolved: false,
  placement: 'pinned',
  questions: [{ header: 'Pick', question: 'Which one?', options: [{ label: 'First' }, { label: 'Second' }] }],
  ...overrides,
})

/** The card reads runner names from the runners query: serve it the fixture. */
const withRunners = (ui: React.ReactElement) => (
  <QueryClientProvider client={seedRunners(createQueryClient())}>{ui}</QueryClientProvider>
)

const renderCard = (value: ThreadAsk, onShowOrigin?: () => void) => render(withRunners(
  <MemoryRouter>
    <AskCard ask={value} run={run} {...(onShowOrigin ? { onShowOrigin } : {})} />
  </MemoryRouter>,
))

const card = () => document.querySelector<HTMLElement>('[data-slot="ask-card"]')!

describe('jumpLabel (#1495)', () => {
  it('names the pending questions', () => {
    expect(jumpLabel(0)).toBe('Jump to latest')
    expect(jumpLabel(1)).toBe('Jump to latest (1 question pending)')
    expect(jumpLabel(3)).toBe('Jump to latest (3 questions pending)')
  })
})

describe('firstAnswerControl (#1495)', () => {
  it.each(['listbox', 'button', 'textarea'] as const)('skips an unusable %s and finds the next usable answer', (kind) => {
    const host = document.createElement('div')
    const make = (tabIndex: number) => {
      if (kind === 'listbox') {
        const list = document.createElement('div')
        list.dataset.slot = 'ask-options'
        list.tabIndex = tabIndex
        return list
      }
      const group = document.createElement('div')
      group.dataset.slot = 'ask-question'
      const control = document.createElement(kind)
      control.tabIndex = tabIndex
      group.append(control)
      return group
    }
    const first = make(-1)
    const second = make(0)
    host.append(first, second)
    expect(firstAnswerControl(host)).toBe(kind === 'listbox' ? second : second.firstElementChild)
  })

  it('skips controls inside inert ancestors for every candidate type', () => {
    for (const kind of ['listbox', 'button', 'textarea'] as const) {
      const host = document.createElement('div')
      const wrapper = document.createElement('div')
      wrapper.setAttribute('inert', '')
      const group = document.createElement('div')
      group.dataset.slot = kind === 'listbox' ? 'ask-options' : 'ask-question'
      const candidate = kind === 'listbox' ? group : document.createElement(kind)
      candidate.tabIndex = 0
      if (candidate !== group) group.append(candidate)
      wrapper.append(group)
      host.append(wrapper)
      expect(firstAnswerControl(host)).toBe(host)
      wrapper.removeAttribute('inert')
      expect(firstAnswerControl(host)).toBe(candidate)
    }
  })

  it('picks the first chip', () => {
    renderCard(ask(), () => {})
    expect(firstAnswerControl(card())).toBe(screen.getByRole('listbox', { name: /Which/ }))
  })

  it('picks the textarea of an open question', () => {
    renderCard(ask({ questions: [{ header: 'Say', question: 'What next?' }] }))
    expect(firstAnswerControl(card()).tagName).toBe('TEXTAREA')
  })

  it('falls back to the card when the listbox is inert', () => {
    renderCard(ask())
    const listbox = screen.getByRole('listbox', { name: /Which/ })
    listbox.setAttribute('inert', '')
    expect(firstAnswerControl(card())).toBe(card())
  })

  it('falls back to the card when the listbox is disabled', () => {
    renderCard(ask())
    const listbox = screen.getByRole('listbox', { name: /Which/ })
    listbox.setAttribute('tabindex', '-1')
    expect(firstAnswerControl(card())).toBe(card())
  })

  it('picks the first chip on a supervised card and falls back to the card when readOnly', () => {
    renderCard(ask({ routedToParent: true }))
    expect(firstAnswerControl(card())).toBe(screen.getByRole('listbox', { name: /Which/ }))
    cleanup()
    render(withRunners(
      <MemoryRouter>
        <AskCard ask={ask({ routedToParent: true })} run={run} readOnly />
      </MemoryRouter>,
    ))
    const readonly = card()
    expect(readonly.dataset.readOnly).toBe('true')
    expect(firstAnswerControl(readonly)).toBe(readonly)
    expect(readonly.tabIndex).toBe(-1)
  })

  it('finds only the pinned card under a root', () => {
    renderCard(ask({ placement: undefined }))
    expect(pinnedAnswerControl(document.body)).toBeNull()
    cleanup()
    renderCard(ask())
    expect(pinnedAnswerControl(document.body)).toBe(screen.getByRole('listbox', { name: /Which/ }))
  })
})

describe('pinnedAskFocus (#1495)', () => {
  /** A pinned card inside the row the transcript renders for it, keyed by its ask id. */
  const renderPinned = (askId: string) => {
    const row = document.createElement('div')
    row.dataset.rowKey = `pending-ask:${askId}`
    document.body.append(row)
    render(withRunners(<MemoryRouter><AskCard ask={ask({ id: askId })} run={run} /></MemoryRouter>), { container: row })
  }

  it('focuses only the pinned card of the ask it was made for', () => {
    renderPinned('q2')
    expect(pinnedAskFocus('q1', () => true)(document.body)).toBeNull()
    expect(pinnedAskFocus('q2', () => true)(document.body)).toBe(screen.getByRole('listbox', { name: /Which/ }))
  })

  it('cancels once its ask is no longer pending', () => {
    renderPinned('q1')
    expect(pinnedAskFocus('q1', () => false)(document.body)).toBe(false)
  })
})

describe('pinned card and marker (#1495)', () => {
  it('pinned card shows the origin link and calls it', () => {
    const onShowOrigin = vi.fn()
    renderCard(ask(), onShowOrigin)
    expect(card().dataset.pinned).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Show where it was asked' }))
    expect(onShowOrigin).toHaveBeenCalledOnce()
  })

  it('an unpinned card has no origin link', () => {
    renderCard(ask({ placement: undefined }), () => {})
    expect(card().dataset.pinned).toBeUndefined()
    expect(screen.queryByRole('button', { name: 'Show where it was asked' })).toBeNull()
  })

  it('a routed pinned card keeps the origin link', () => {
    renderCard(ask({ routedToParent: true }), () => {})
    expect(card().dataset.pinned).toBe('true')
    expect(screen.getByRole('button', { name: 'Show where it was asked' })).toBeTruthy()
  })

  it('marker names the question and goes to it', () => {
    const onGoToQuestion = vi.fn()
    render(<AskOriginMarker onGoToQuestion={onGoToQuestion} />)
    expect(screen.getByText('Question asked here')).toBeTruthy()
    const go = screen.getByRole('button', { name: 'Go to the question' })
    fireEvent.click(go)
    expect(onGoToQuestion).toHaveBeenCalledOnce()
  })
})

describe('JumpToLatestPill pending label (#1495)', () => {
  it('renders the pending label', () => {
    render(<JumpToLatestPill onJump={() => {}} pendingQuestions={2} />)
    const pill = screen.getByRole('button', { name: 'Jump to latest (2 questions pending)' })
    expect(pill.dataset.pendingQuestions).toBe('2')
  })

  it('calls onJump with no argument', () => {
    const onJump = vi.fn()
    render(<JumpToLatestPill onJump={onJump} />)
    fireEvent.click(screen.getByRole('button', { name: 'Jump to latest' }))
    expect(onJump).toHaveBeenCalledWith()
  })
})

describe('usePinnedAskInView', () => {
  /** A stand-in IntersectionObserver whose entries the test reports by hand. */
  function stubIntersection() {
    const observers: { callback: IntersectionObserverCallback; targets: Element[]; rootMargin: string | undefined }[] = []
    class FakeObserver {
      targets: Element[] = []
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        observers.push({ callback, targets: this.targets, rootMargin: options?.rootMargin })
      }
      observe(target: Element) { this.targets.push(target) }
      disconnect() { this.targets.length = 0 }
    }
    vi.stubGlobal('IntersectionObserver', FakeObserver)
    const report = (isIntersecting: boolean) => {
      const live = observers.at(-1)!
      act(() => live.callback(live.targets.map((target) => ({ target, isIntersecting }) as IntersectionObserverEntry), {} as IntersectionObserver))
    }
    return { observers, report }
  }

  function Probe({ active, withCard }: { active: boolean; withCard: boolean }) {
    const ref = useRef<HTMLDivElement>(null)
    const inView = usePinnedAskInView(active, ref)
    return (
      <div ref={ref}>
        <span data-testid="in-view">{String(inView)}</span>
        {withCard ? <div data-slot="ask-card" data-pinned="true" /> : null}
      </div>
    )
  }

  afterEach(() => vi.unstubAllGlobals())

  it('reports the pinned card while it intersects the part of the viewport above the dock', () => {
    const { observers, report } = stubIntersection()
    render(<><div data-slot="thread-dock" /><Probe active withCard /></>)
    expect(observers).toHaveLength(1)
    expect(observers[0]!.rootMargin).toBe('0px 0px -0px 0px')
    expect(screen.getByTestId('in-view').textContent).toBe('false')
    report(true)
    expect(screen.getByTestId('in-view').textContent).toBe('true')
    report(false)
    expect(screen.getByTestId('in-view').textContent).toBe('false')
  })

  it('finds a card that mounts later, and drops it when it unmounts', async () => {
    const { observers, report } = stubIntersection()
    const { rerender } = render(<Probe active withCard={false} />)
    expect(observers).toHaveLength(0)
    rerender(<Probe active withCard />)
    await waitFor(() => expect(observers).toHaveLength(1))
    report(true)
    expect(screen.getByTestId('in-view').textContent).toBe('true')
    rerender(<Probe active withCard={false} />)
    await waitFor(() => expect(screen.getByTestId('in-view').textContent).toBe('false'))
  })

  it('answers false while no question is pending, even with the card in view', () => {
    const { observers } = stubIntersection()
    render(<Probe active={false} withCard />)
    expect(observers).toHaveLength(0)
    expect(screen.getByTestId('in-view').textContent).toBe('false')
  })
})
