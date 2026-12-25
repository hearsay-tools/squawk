import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { ApiRun } from '@open-mercato/cezar-api-client'
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { act, cleanup, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { cssRules } from '@/test/css-rules'
import { seedRunners } from '@/test/runners.testkit'
import { AskCard } from './ask-card'
import { QuestionViewLayout } from './question-view'
import type { ThreadAsk } from './thread-state'

vi.mock('@/api/queries', () => ({
  useSendMessage: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useContinueRun: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useProviderStatus: () => ({ data: { providers: [{ provider: 'claude', status: 'connected', enabled: true }] }, isSuccess: true }),
}))
vi.mock('@/api/agent-accounts', () => ({ useAgentAccounts: () => ({ accounts: [], repoAccount: undefined }) }))

afterEach(cleanup)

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

const layout = (context: string | undefined) => (
  <QuestionViewLayout runId={run.id} context={context} card={<AskCard ask={ask} run={run} surface="question" replyMode={false} />} />
)

const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="${name}"]`)

describe('QuestionViewLayout (hearsay-tools/squawk#4730)', () => {
  it('scrolls a context taller than the view and keeps the card pinned under it', () => {
    render(page(seedRunners(createQueryClient()), layout(longContext)))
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

  it('with no context shows the card alone, at the top', () => {
    render(page(seedRunners(createQueryClient()), layout(undefined)))
    const view = slot('question-view')!
    expect(slot('question-view-context')).toBeNull()
    expect(view.firstElementChild).toBe(slot('question-view-card'))
    expect(view.children).toHaveLength(1)
    expect(slot('question-view-card')?.hasAttribute('data-has-context')).toBe(false)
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
