// real-clock: only the fixed datetime attribute is checked, not the displayed age.
import type { CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildDockModel } from '@/lib/card-dock-state'
import { cssRules } from '@/test/css-rules'
import { ChecklistHeading, ActionView, firstActionControl } from './action-view'
import type { ThreadAsk } from './thread-state'

const createdAt = '2026-12-10T10:00:00.000Z'
const CARD_OPEN: SupervisorCard['phase'] = 'open'
const card: SupervisorCard = {
  id: 'm', kind: 'merge_pr', phase: CARD_OPEN, authority: 'supervisor', blocking: false, notify: 'while-open',
  title: 'Merge the reviewed changes after the staging rollout', context: 'Read **the report**.',
  payload: {}, createdByRunId: 'run', createdAt, updatedAt: createdAt,
}
const ask: ThreadAsk = {
  id: 'a', kind: 'ask', resolved: false, context: 'Live context', ts: createdAt,
  questions: [{ header: 'Region', question: 'Where first?', options: [{ label: 'East' }, { label: 'West' }] }],
}
const props = { runId: 'run', linkedCardId: null }
const frame = { runId: 'run', task: 'Deploy', title: card.title, kind: 'Merge PR', since: createdAt, blocking: false, position: 1, count: 2 }
const jump = () => screen.queryByRole('button', { name: 'Go to the answer' })

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('ActionView', () => {
  it('keeps the full title, PR, age and the agent-framed context before the controls in one scroller', async () => {
    const ui = { fields: [], submitLabel: 'Merge', tabLabel: 'Merge PR' }
    const merge = { ...card, pr: { owner: 'org', repo: 'repo', number: 42 } }
    const tab = buildDockModel({ cards: [merge], cardUis: { m: ui } }).tabs[0]!
    const { container } = render(<ActionView {...props} tab={tab} frame={frame}><button>Merge</button></ActionView>)
    const view = container.querySelector('[data-slot="action-view"]')!
    expect(view.contains(screen.getByRole('heading', { name: card.title }))).toBe(true)
    expect(view.querySelector('[data-slot="action-header-kind"]')?.textContent).toBe('Merge PR')
    expect(view.querySelector('[data-slot="action-header"] [data-slot="pill"]')).toBeNull()
    expect(view.querySelector('[data-slot="pr-chip"]')?.textContent).toContain('#42')
    expect(view.querySelector('time')?.dateTime).toBe(createdAt)
    expect(view.textContent).toContain('Optional')
    const panel = view.querySelector('[data-slot="action-view-card"]')!
    const report = await screen.findByText('the report')
    expect(view.contains(report)).toBe(true)
    expect(report.closest('article[data-role="agent"] [data-slot="ask-context"]')).not.toBeNull()
    expect(view.querySelector('[data-slot="card-context"]')).toBeNull()
    expect(report.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(firstActionControl(container)).toBe(screen.getByRole('button', { name: 'Merge' }))
  })

  it('draws the context of the card, not of the transcript, and ignores ask toolbar controls in both modes', () => {
    const question = { ...card, kind: 'question', blocking: true, payload: { askRequestId: ask.id } }
    const ui = { view: { id: 'question' }, fields: [], submitLabel: 'Answer', tabLabel: 'Question' }
    const tab = buildDockModel({ cards: [question], cardUis: { m: ui } }).tabs[0]!
    const page = (live: ThreadAsk, mode: string) => (
      <ActionView {...props} tab={tab} frame={{ ...frame, blocking: true, kind: 'Question' }} ask={live}>
        <div data-slot="ask-card" data-ask-mode={mode}>
          <button>Show origin</button>
          <div data-slot="ask-question"><button>East</button></div>
          <textarea aria-label="Reply" />
        </div>
      </ActionView>
    )
    const { container, rerender } = render(page(ask, 'options'))
    expect(screen.queryByText('Live context')).toBeNull()
    expect(screen.getByText('the report')).toBeTruthy()
    expect(screen.queryByText('Required')).toBeNull()
    expect(screen.queryByText('Optional')).toBeNull()
    expect(firstActionControl(container)).toBe(screen.getByText('East'))
    rerender(page({ ...ask, id: 'other' }, 'reply'))
    expect(screen.queryByText('Live context')).toBeNull()
    expect(screen.getByText('the report')).toBeTruthy()
    expect(firstActionControl(container)).toBe(screen.getByRole('textbox'))
  })

  it('shows the standalone question and jumps only while the answer is outside the scroll root', () => {
    const tab = buildDockModel({}, { ask }).tabs[0]!
    let notify: (visible: boolean) => void
    const observe = vi.fn()
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: (entries: Partial<IntersectionObserverEntry>[]) => void, options: IntersectionObserverInit) {
        expect(options.root).toBe(document.querySelector('[data-slot="action-view"]'))
        notify = visible => callback([{ target: observe.mock.lastCall![0], isIntersecting: visible }])
      }
      observe = observe
      disconnect() {}
    })
    const { container } = render(<ActionView {...props} tab={tab} frame={{ ...frame, title: 'Region' }}><button disabled>Busy</button><button>East</button></ActionView>)
    expect(screen.getByRole('heading', { name: 'Region' }).textContent).toBe('Region')
    expect(screen.getByText('Live context')).toBeTruthy()
    const answer = screen.getByText('East')
    expect(observe).toHaveBeenCalledWith(answer)
    vi.spyOn(answer, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 900, 50, 40))
    act(() => notify(false))
    fireEvent.click(jump()!)
    expect(container.querySelector('[data-slot="action-view"]')!.scrollTop).toBeGreaterThan(0)
    expect(document.activeElement).toBe(answer)
    act(() => notify(true))
    expect(jump()).toBeNull()
  })

  it('scrolls to the linked checklist item once without repeating its header or resetting on refresh', () => {
    const ui: CardUiDescriptor = { view: { id: 'checklist' }, fields: [], submitLabel: 'Done' }
    const cards = ['one', 'two'].map(id => ({ ...card, id, kind: 'manual', title: id }))
    const tab = buildDockModel({ cards, cardUis: { one: ui, two: ui } }).tabs[0]!
    const page = (id: string | null) => (
      <ActionView {...props} tab={tab} frame={{ ...frame, title: undefined }} linkedCardId={id}>
        {cards.map(item => (
          <article key={item.id} data-card-id={item.id}>
            <ChecklistHeading card={item} />
            <button>Done {item.id}</button>
          </article>
        ))}
      </ActionView>
    )
    const { container, rerender } = render(page(null))
    const view = container.querySelector('[data-slot="action-view"]')!
    const second = container.querySelector('[data-card-id="two"]')!
    vi.spyOn(second, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 700, 300, 180))
    rerender(page('two'))
    expect(screen.getAllByRole('heading', { level: 3 })).toHaveLength(2)
    expect(view.scrollTop).toBeGreaterThan(0)
    expect(firstActionControl(view)).toBe(screen.getByText('Done two'))
    view.scrollTop = 42
    rerender(page('two'))
    expect(view.scrollTop).toBe(42)
  })

  it('suppresses the repeated title header on Tower while keeping PR links and context', async () => {
    const merge = { ...card, pr: { owner: 'org', repo: 'repo', number: 42 } }
    const mergeTab = buildDockModel({ cards: [merge] }).tabs[0]!
    const { container, rerender } = render(<ActionView {...props} tab={mergeTab}><button>Merge</button></ActionView>)
    expect(screen.queryByRole('heading', { name: card.title })).toBeNull()
    expect(container.querySelector('[data-slot="action-header"] [data-slot="pr-chip"]')?.textContent).toContain('#42')
    expect(await screen.findByText('the report')).toBeTruthy()

    const plainTab = buildDockModel({ cards: [{ ...card, kind: 'question', blocking: true }] }).tabs[0]!
    rerender(<ActionView {...props} tab={plainTab}><button>Answer</button></ActionView>)
    expect(container.querySelector('[data-slot="action-header"]')).toBeNull()
    expect(screen.queryByText('Required')).toBeNull()
  })
})

it('stacks the origin label on two lines in a question header narrower than 360 px', () => {
  const rules = cssRules(readFileSync(resolve(import.meta.dirname, 'action-view.css'), 'utf8'))
  const origin = rules.find((rule) => rule.selector === "[data-slot='ask-header'][data-compact] [data-slot='ask-show-origin']"
    && rule.at.join() === '@media (max-width: 767px),@container question-card-dock (max-width: 359px)')
  expect(origin?.declarations).toMatchObject({ 'inline-size': 'min-content', 'white-space': 'normal' })
})
