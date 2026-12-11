import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { cssRules } from '@/test/css-rules'
import { seedRunners } from '@/test/runners.testkit'
import { useComposerDraft } from './composer-draft'
import { QuestionView, QuestionViewLayout } from './question-view'
import type { ThreadAsk } from './thread-state'

const mutateAsync = vi.fn().mockResolvedValue({})
vi.mock('@/api/queries', () => ({
  useSendMessage: () => ({ mutateAsync, isPending: false }),
  useContinueRun: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useProviderStatus: () => ({ data: { providers: [{ provider: 'claude', status: 'connected', enabled: true }] }, isSuccess: true }),
}))
vi.mock('@/api/agent-accounts', () => ({ useAgentAccounts: () => ({ accounts: [], repoAccount: undefined }) }))

afterEach(cleanup)
beforeEach(() => {
  mutateAsync.mockClear().mockResolvedValue({})
})

// real-clock: createdAt is a fixed label; no check reads the date.
const run = { id: 'r1', title: 'Task', workflow: 'quick-task', task: 'Task', status: RUN_STATUS.waiting, createdAt: '2026-12-03T00:00:00.000Z', tokensUsed: 0, archived: false, runner: 'claude', steps: [] } satisfies ApiRun

const ask: ThreadAsk = {
  kind: 'ask',
  id: 'ask_q',
  resolved: false,
  questions: [{ header: 'Import', question: 'Which rows should the import keep?', options: [{ label: 'Keep the newest' }, { label: 'Keep the first' }] }],
}
const longContext = Array.from({ length: 80 }, (_, line) => `Finding ${line + 1}: 212 emails appear twice.`).join('\n\n')

function page(client: QueryClient, ui: ReactNode) {
  return <QueryClientProvider client={client}><MemoryRouter>{ui}</MemoryRouter></QueryClientProvider>
}

/** Session's composer binds the same holder; this stands in for it. */
function SessionComposerText({ runId }: { runId: string }) {
  const draft = useComposerDraft(runId)
  return <textarea aria-label="Session composer" value={draft.text} onChange={(event) => draft.setText(event.target.value)} />
}

const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="${name}"]`)

describe('QuestionView (hearsay-tools/squawk#4730)', () => {
  it('scrolls a context taller than the view and keeps the card pinned under it', () => {
    render(page(seedRunners(createQueryClient()), <QuestionView run={run} ask={{ ...ask, context: longContext }} />))
    const view = slot('question-view')!
    const context = slot('question-view-context')!
    const card = slot('question-view-card')!
    expect(view.className).toContain('flex-col')
    expect(view.className).toContain('min-h-0')
    // The context takes the height left over and scrolls in itself.
    expect(context.className).toEqual(expect.stringContaining('overflow-y-auto'))
    expect(context.className).toEqual(expect.stringContaining('min-h-0'))
    expect(context.className).toEqual(expect.stringContaining('flex-1'))
    expect(context.textContent).toContain('Finding 80')
    // hearsay-tools/squawk#4886: the line the scroll edge cuts fades out over one line, and the
    // bottom padding is as tall as the fade, so the last line is fully readable at the end.
    expect(context.className).toEqual(expect.stringContaining('pb-7'))
    expect(context.className).toEqual(expect.stringContaining('[mask-image:linear-gradient(to_bottom,black_calc(100%-1.75rem),transparent_calc(100%-0.5rem))]'))
    // The card sits after the context, outside its scroller, and never shrinks.
    expect(Array.from(view.children)).toEqual([context, card])
    expect(context.contains(card)).toBe(false)
    expect(card.className).toContain('shrink-0')
    expect(card.querySelector('[data-slot="ask-card"]')).not.toBeNull()
    expect(card.querySelector('[data-slot="ask-context"]')).toBeNull()
  })

  it('shows the context with its time and the same Copy actions as an agent response (hearsay-tools/squawk#5130)', () => {
    render(page(seedRunners(createQueryClient()), <QuestionView run={run} ask={{ ...ask, context: 'Both limiters are wired.', ts: '2026-12-03T10:15:00.000Z' }} />))
    const context = slot('question-view-context')!
    expect(context.querySelector('time')).not.toBeNull()
    expect(context.querySelector('button[aria-label="Copy reply"]')?.textContent).toBe('Copy')
    expect(context.querySelector('button[aria-label="Copy reply as markdown"]')?.textContent).toBe('Copy markdown')
    // A phone shows the icons on the label's line, and keeps the names for a screen reader.
    expect(context.querySelector('button[aria-label="Copy reply"] [aria-live]')?.className).toBe('max-md:sr-only')
  })

  it('on a phone, labels the fold chevron beside the mode switch, and the spoken name holds the label (hearsay-tools/squawk#5130)', () => {
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {} }))
    try {
      render(page(seedRunners(createQueryClient()), <QuestionView run={run} ask={{ ...ask, context: longContext }} />))
      expect(slot('ask-header')?.dataset.compact).toBe('true')
      const fold = screen.getByRole('button', { name: /^Needs your answer.*Fold$/ })
      expect(fold.querySelector('[data-slot="ask-fold-label"]')?.textContent).toBe('Fold')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('with no context shows the card alone, at the top', () => {
    render(page(seedRunners(createQueryClient()), <QuestionView run={run} ask={ask} />))
    const view = slot('question-view')!
    expect(slot('question-view-context')).toBeNull()
    expect(view.firstElementChild).toBe(slot('question-view-card'))
    expect(view.children).toHaveLength(1)
    expect(slot('question-view-card')?.hasAttribute('data-has-context')).toBe(false)
    expect(screen.queryByRole('button', { name: /^Needs your answer/ })).toBeNull()
  })

  it('folds the card to one row when context is present, keeps drafts and focus, and opens a new question', () => {
    const client = seedRunners(createQueryClient())
    const view = render(page(client, <QuestionView run={run} ask={{ ...ask, context: longContext }} />))
    expect(slot('question-view-card')?.getAttribute('data-has-context')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: '+ Add comment' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Additional comments (optional)' }), { target: { value: 'Keep UTC.' } })

    const foldButton = screen.getByRole('button', { name: /^Needs your answer/ })
    fireEvent.click(foldButton)
    const foldedRow = screen.getByRole('button', { name: /Which rows should the import keep\?/ })
    expect(slot('ask-card')?.getAttribute('data-folded')).toBe('true')
    expect(document.activeElement).toBe(foldedRow)
    expect(screen.queryByRole('button', { name: /Keep the newest/ })).toBeNull()

    fireEvent.click(foldedRow)
    expect(slot('ask-card')?.getAttribute('data-folded')).toBe('false')
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Needs your answer/ }))
    expect(screen.getByRole('textbox', { name: 'Additional comments (optional)' })).toHaveProperty('value', 'Keep UTC.')

    // Fold again, then a new question arrives: it opens automatically.
    fireEvent.click(screen.getByRole('button', { name: /^Needs your answer/ }))
    expect(slot('ask-card')?.getAttribute('data-folded')).toBe('true')
    view.rerender(page(client, <QuestionView run={run} ask={{ ...ask, id: 'ask_next', context: longContext }} />))
    expect(slot('ask-card')?.getAttribute('data-folded')).toBe('false')
  })

  it('has the pinned card\'s controls, with Show where it was asked in place of Show context', () => {
    const onShowOrigin = vi.fn()
    const onStop = vi.fn()
    const onFinish = vi.fn()
    render(page(seedRunners(createQueryClient()), (
      <QuestionView run={run} ask={{ ...ask, context: 'Why' }} onShowOrigin={onShowOrigin} onStop={onStop} onFinish={onFinish} />
    )))
    expect(screen.getByRole('button', { name: /Keep the newest/ })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Write a reply' })).toBeTruthy()
    expect(screen.getByRole('button', { name: '+ Add comment' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Show context/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Show where it was asked' }))
    expect(onShowOrigin).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(onStop).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: 'Finish' }))
    expect(onFinish).toHaveBeenCalledOnce()
  })

  it('turns Write a reply off where the page holds no composer', () => {
    render(page(seedRunners(createQueryClient()), <QuestionView run={run} ask={ask} allowReply={false} />))
    expect(screen.queryByRole('button', { name: 'Write a reply' })).toBeNull()
    expect(slot('ask-card')?.getAttribute('data-ask-mode')).toBe('options')
  })

  it('Write a reply keeps its own per-question draft separate from the task\'s plain composer draft', () => {
    const client = seedRunners(createQueryClient())
    const view = render(page(client, <><QuestionView run={run} ask={ask} /><SessionComposerText runId={run.id} /></>))
    fireEvent.change(screen.getByRole('textbox', { name: 'Session composer' }), { target: { value: 'Plain composer note' } })
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    const reply = screen.getByRole('textbox', { name: 'Reply to this question' })
    expect(reply).toHaveProperty('value', '')
    fireEvent.change(reply, { target: { value: 'Keep both rows and log them' } })
    expect(screen.getByRole('textbox', { name: 'Session composer' })).toHaveProperty('value', 'Plain composer note')
    // Remounting QuestionView for the same question preserves its own reply draft.
    view.rerender(page(client, <SessionComposerText runId={run.id} />))
    view.rerender(page(client, <><QuestionView run={run} ask={ask} /><SessionComposerText runId={run.id} /></>))
    expect(screen.getByRole('textbox', { name: 'Reply to this question' })).toHaveProperty('value', 'Keep both rows and log them')
    expect(screen.getByRole('textbox', { name: 'Session composer' })).toHaveProperty('value', 'Plain composer note')
  })

  it('Send reply delivers the question reply text and clears only that question draft', async () => {
    const client = seedRunners(createQueryClient())
    render(page(client, <><QuestionView run={run} ask={ask} /><SessionComposerText runId={run.id} /></>))
    fireEvent.change(screen.getByRole('textbox', { name: 'Session composer' }), { target: { value: 'Keep plain note' } })
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Reply to this question' }), { target: { value: 'Ask per file' } })
    // The mocked send resolves at once; act settles the delivery before the checks.
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Send reply' })) })
    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Ask per file' })
    expect(screen.getByRole('textbox', { name: 'Session composer' })).toHaveProperty('value', 'Keep plain note')
  })

  it('keeps the plain composer text untouched when a reply sent from the view settles after unmount', async () => {
    let deliver = () => {}
    mutateAsync.mockImplementationOnce(() => new Promise((resolve) => { deliver = () => resolve({}) }))
    const client = seedRunners(createQueryClient())
    const view = render(page(client, <QuestionView run={run} ask={ask} />))
    fireEvent.click(screen.getByRole('button', { name: 'Write a reply' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Reply to this question' }), { target: { value: 'Ask per file' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send reply' }))
    expect(mutateAsync).toHaveBeenCalledWith({ text: 'Ask per file' })
    // Back to Session while the reply is in flight; the user types a plain message there.
    view.rerender(page(client, <SessionComposerText runId={run.id} />))
    fireEvent.change(screen.getByRole('textbox', { name: 'Session composer' }), { target: { value: 'One more thing' } })
    await act(async () => { deliver() })
    expect(screen.getByRole('textbox', { name: 'Session composer' })).toHaveProperty('value', 'One more thing')
  })
})

describe('useComposerDraft (hearsay-tools/squawk#4730)', () => {
  it('keeps the composer text when Session unmounts and mounts again for the same run; another run starts empty', () => {
    const client = createQueryClient()
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>
    const first = renderHook(({ runId }) => useComposerDraft(runId), { wrapper, initialProps: { runId: 'r1' } })
    act(() => first.result.current.setText('Half a reply'))
    first.unmount()
    const again = renderHook(({ runId }) => useComposerDraft(runId), { wrapper, initialProps: { runId: 'r1' } })
    expect(again.result.current.text).toBe('Half a reply')
    again.rerender({ runId: 'r2' })
    expect(again.result.current.text).toBe('')
    again.rerender({ runId: 'r1' })
    expect(again.result.current.text).toBe('Half a reply')
  })
})

// hearsay-tools/squawk#4933: on a phone the view scrolls as one page, card footer included, so every
// option is reachable by the page scroll and nothing pinned covers one.
// From 768 px the options still scroll inside the card between its pinned header and footer.
describe('Question view card on a phone', () => {
  const rules = () => cssRules(readFileSync(resolve(import.meta.dirname, 'question-view.css'), 'utf8'))
  const PHONE = '@media (max-width: 767px)'
  const phoneRule = (selector: string) => rules().find((rule) => rule.selector === selector && rule.at.join() === PHONE)?.declarations

  it('scrolls the view as one page: the context and the card take their own height and do not scroll', () => {
    expect(phoneRule("[data-slot='question-view']")).toEqual({ 'overflow-y': 'auto', 'overscroll-behavior-block': 'contain' })
    expect(phoneRule("[data-slot='question-view-context']")).toMatchObject({ flex: 'none', overflow: 'visible', 'mask-image': 'none' })
    for (const card of ["[data-slot='question-view-card']", "[data-slot='question-view-card'][data-has-context='true']"]) {
      expect(phoneRule(card)).toEqual({ 'max-block-size': 'none', overflow: 'visible' })
    }
    expect(phoneRule("[data-slot='question-view-card'] [data-slot='ask-body']")).toMatchObject({ overflow: 'visible' })
  })

  it('tightens the card rows so a four-option question and its footer fit 390 × 844, and keeps the option touch height', () => {
    expect(phoneRule("[data-slot='question-view-card'] [data-slot='ask-body']")).toMatchObject({ gap: '0.5rem', 'padding-block': '0.5rem' })
    expect(phoneRule("[data-slot='question-view-card'] [data-slot='ask-options']")).toEqual({ gap: '0.25rem' })
    expect(phoneRule("[data-slot='question-view-card'] [data-slot='ask-options'] > button")).toEqual({ 'padding-block': '0.25rem' })
    expect(phoneRule("[data-slot='question-view-card'] [data-slot='ask-footer']")).toEqual({ gap: '0.25rem', 'padding-block': '0.375rem' })
  })

  it('pins nothing over the options: the footer follows them at the end of the card', () => {
    const footer = rules().filter((rule) => rule.selector.endsWith("[data-slot='ask-footer']") && rule.at.join() === PHONE)
    const pinned = footer.filter((rule) => 'position' in rule.declarations)
    // Only reply mode pins the footer: it has no option to cover.
    expect(pinned.map((rule) => rule.selector)).toEqual(["[data-slot='question-view-card'] [data-ask-mode='reply'] [data-slot='ask-footer']"])
  })

  // hearsay-tools/squawk#5053: a growing reply keeps its footer above the keyboard, and the typed line above the footer.
  it('pins the reply footer to the bottom of the view and pads the view\'s scroll by its height', () => {
    expect(phoneRule("[data-slot='question-view-card'] [data-ask-mode='reply'] [data-slot='ask-footer']"))
      .toMatchObject({ position: 'sticky', 'inset-block-end': '0' })
    expect(phoneRule("[data-slot='question-view']:has([data-slot='ask-card'][data-ask-mode='reply'])"))
      .toEqual({ 'scroll-padding-block-end': 'calc(var(--ask-footer-block-size, 4rem) + 0.5rem)' })
  })

  it('keeps the options scrolling inside the card from 768 px', () => {
    const body = rules().filter((rule) => rule.selector === "[data-slot='question-view-card'] [data-slot='ask-body']")
    expect(body.find((rule) => rule.at.length === 0)?.declarations).toMatchObject({ 'overflow-y': 'auto', 'min-block-size': '0' })
    const capped = rules().find((rule) => rule.selector === "[data-slot='question-view-card'][data-has-context='true']" && rule.at.length === 0)
    expect(capped?.declarations['max-block-size']).toBe('min(100%, max(220px, min(60%, calc(100% - 96px))))')
  })

  it('stacks the origin label on two lines in a header narrower than 360 px, so the fold control keeps its place', () => {
    const origin = rules().find((rule) => rule.selector === "[data-slot='ask-header'][data-compact] [data-slot='ask-show-origin']"
      && rule.at.join() === '@media (max-width: 767px),@container question-card-dock (max-width: 359px)')
    expect(origin?.declarations).toMatchObject({ 'inline-size': 'min-content', 'white-space': 'normal' })
  })
})

// hearsay-tools/squawk#5053: the phone reply mode pads the view's scroll by the footer's real height,
// so a footer made taller by a delivery notice still leaves the typed line above it.
describe('the card footer height on the Question view', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('publishes the footer height, follows its resize, and clears it when the footer goes', async () => {
    const resized: Array<() => void> = []
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resized.push(callback) }
      observe() {}
      unobserve() {}
      disconnect() {}
    })
    let height = 57
    const footer = (on: boolean) => (on ? <div data-slot="ask-footer" ref={(el) => { if (el) el.getBoundingClientRect = () => ({ height }) as DOMRect }} /> : <p>folded</p>)
    const view = render(<QuestionViewLayout runId="r1" context={undefined} card={footer(true)} />)
    const root = view.container.querySelector<HTMLElement>('[data-slot="question-view"]')!
    expect(root.style.getPropertyValue('--ask-footer-block-size')).toBe('57px')
    height = 90.2
    act(() => resized.forEach((callback) => callback()))
    expect(root.style.getPropertyValue('--ask-footer-block-size')).toBe('91px')
    // The async act drains the MutationObserver's microtask.
    await act(async () => view.rerender(<QuestionViewLayout runId="r1" context={undefined} card={footer(false)} />))
    expect(root.style.getPropertyValue('--ask-footer-block-size')).toBe('')
  })
})
