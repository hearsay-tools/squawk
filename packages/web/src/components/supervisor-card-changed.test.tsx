// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it } from 'vitest'
import type { ApiRun, CardField, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-api-client'
import { RUN_STATUS, makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { createQueryClient } from '@/api/query-client'
import { threadAskFromQuestionCard, type CardViewHost } from '@/components/card-views'
import { resetCardDockMemoryForTests } from '@/lib/card-dock-state'
import { installApiRoutes, jsonResponse, type InstalledApiRoutes } from '@/test/fetch-routes'
import { SupervisorCardStack } from './supervisor-card-stack'

const NOTICE = 'This card changed. Check it before you submit.'
const ID = '00000000-0000-4000-8000-000000000001'
const V1 = '2026-12-22T10:00:00.000Z'
const V2 = '2026-12-22T10:00:01.000Z'
const OPEN: SupervisorCard['phase'] = 'open'
const SUBMITTING: SupervisorCard['phase'] = 'submitting'

const merge = (head: string, over: Partial<SupervisorCard> = {}): SupervisorCard => ({
  id: ID, kind: 'merge_pr', title: `Merge ${head}`, payload: {}, blocking: true, authority: 'operator', phase: OPEN,
  notify: 'always', createdAt: V1, updatedAt: V1, createdByRunId: 'run-1', ...over,
})
const mergeUi = (head: string): CardUiDescriptor => ({
  fields: [
    { type: 'text', id: 'expectedHeadSha', label: 'Expected head SHA', defaultValue: head },
    { type: 'text', id: 'comment', label: 'Comment' },
  ],
  submitLabel: 'Merge',
})
const question = (labels: string[], over: Partial<SupervisorCard> = {}): SupervisorCard => merge('q', {
  kind: 'question', title: 'Deploy where?', authority: 'supervisor',
  payload: { questions: [
    { header: 'Target', question: 'Deploy where?', options: labels.map((label) => ({ label })) },
    { header: 'Notes', question: 'Anything else?' },
  ] }, ...over,
})
const questionUi: CardUiDescriptor = { view: { id: 'question' }, fields: [], submitLabel: 'Answer' }

let api: InstalledApiRoutes

function mount(card: SupervisorCard, ui: CardUiDescriptor, host?: CardViewHost) {
  const client = createQueryClient()
  const draw = (next: SupervisorCard, nextUi: CardUiDescriptor) => {
    const run: ApiRun = { ...makeRunRecord({ id: 'run-1', status: RUN_STATUS.waiting, cards: [next] }), cardUis: { [ID]: nextUi } }
    return (
      <MemoryRouter>
        <QueryClientProvider client={client}><SupervisorCardStack run={run} projectId="acme" host={host} /></QueryClientProvider>
      </MemoryRouter>
    )
  }
  const view = render(draw(card, ui))
  return (next: SupervisorCard, nextUi: CardUiDescriptor) => view.rerender(draw(next, nextUi))
}

const input = (label: string) => screen.getByLabelText<HTMLInputElement>(new RegExp(label))
const submits = () => api.requests.filter((request) => request.url.endsWith('/submit')).map((request) => request.body)

// jsdom has no scrollIntoView; a step change shows the new step.
Element.prototype.scrollIntoView = () => {}

beforeEach(() => {
  api = installApiRoutes([
    { method: 'POST', path: /\/submit$/, respond: () => jsonResponse({ code: 'card_changed', error: 'This card changed after you read it.' }, 409) },
  ])
})
afterEach(() => {
  cleanup()
  resetCardDockMemoryForTests()
  api.restore()
})

it('after a refusal shows the new content and the notice, keeps typed text and moves an untouched field to the new default', async () => {
  const redraw = mount(merge('aaa'), mergeUi('aaa'))
  fireEvent.change(input('Comment'), { target: { value: 'Ship it' } })
  const button = screen.getByRole('button', { name: /^Merge/ })
  button.focus()
  fireEvent.click(button)
  expect(await screen.findByText(NOTICE)).toBeTruthy()
  expect(screen.queryByRole('alert')).toBeNull()

  redraw(merge('bbb', { updatedAt: V2 }), mergeUi('bbb'))
  expect(screen.getAllByText(/Merge bbb/).length).toBeGreaterThan(0)
  expect(input('Expected head SHA').value).toBe('bbb')
  expect(input('Comment').value).toBe('Ship it')
  expect(screen.getAllByText(NOTICE)).toHaveLength(1)
  expect(screen.getByText(NOTICE).getAttribute('role')).toBe('status')
  expect(document.activeElement).toBe(button)

  fireEvent.click(button)
  await waitFor(() => expect(submits()).toHaveLength(2))
  expect(submits()).toEqual([
    { updatedAt: V1, values: { expectedHeadSha: 'aaa', comment: 'Ship it' } },
    { updatedAt: V2, values: { expectedHeadSha: 'bbb', comment: 'Ship it' } },
  ])
})

it('says so when the content changes on the screen, never on the first draw or a state change, and still lets the person submit', async () => {
  const redraw = mount(merge('aaa'), mergeUi('aaa'))
  expect(screen.queryByText(NOTICE)).toBeNull()
  redraw(merge('aaa', { phase: SUBMITTING }), mergeUi('aaa'))
  redraw(merge('aaa', { touchedAt: V2 }), mergeUi('aaa'))
  expect(screen.queryByText(NOTICE)).toBeNull()

  redraw(merge('bbb', { updatedAt: V2 }), mergeUi('bbb'))
  expect(screen.getByText(NOTICE)).toBeTruthy()
  expect(screen.getByRole<HTMLButtonElement>('button', { name: /^Merge/ }).disabled).toBe(false)

  fireEvent.change(input('Comment'), { target: { value: 'Seen' } })
  expect(screen.queryByText(NOTICE)).toBeNull()
})

it('drops the notice when the person submits', async () => {
  const redraw = mount(merge('aaa'), mergeUi('aaa'))
  redraw(merge('bbb', { updatedAt: V2 }), mergeUi('bbb'))
  api.prepend({ method: 'POST', path: /\/submit$/, respond: () => new Promise<never>(() => {}) })
  fireEvent.click(screen.getByRole('button', { name: /^Merge/ }))
  await waitFor(() => expect(screen.queryByText(NOTICE)).toBeNull())
})

it('drops the notice when the person leaves the card', () => {
  const redraw = mount(merge('aaa'), mergeUi('aaa'))
  redraw(merge('bbb', { updatedAt: V2 }), mergeUi('bbb'))
  const tab = screen.getByRole('tab')
  fireEvent.click(tab)
  fireEvent.click(tab)
  expect(input('Comment')).toBeTruthy()
  expect(screen.queryByText(NOTICE)).toBeNull()
})

it('drops a chosen option that the question does not offer any more and keeps typed answers', () => {
  const redraw = mount(question(['East', 'West']), questionUi)
  fireEvent.click(screen.getByRole('option', { name: /East/ }))
  fireEvent.click(screen.getByRole('button', { name: /Next/ }))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'After lunch' } })

  redraw(question(['North', 'South'], { updatedAt: V2 }), questionUi)
  expect(screen.getByText(NOTICE)).toBeTruthy()
  const north = screen.getByRole('option', { name: /North/ })
  expect(screen.queryByRole('option', { name: /East/ })).toBeNull()
  expect(north.getAttribute('aria-selected')).toBe('false')
  fireEvent.click(north)
  expect(screen.queryByText(NOTICE)).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /Next/ }))
  expect(screen.getByRole<HTMLTextAreaElement>('textbox').value).toBe('After lunch')
})

it.each<[string, Partial<CardViewHost>]>([
  ['Session', {}],
  ['the Needs you tab', { needsYou: { key: 'link', cardId: null, clear: () => {} } }],
])('draws the changed question and context in %s, not the ones in the transcript', async (_place, host) => {
  const linked = (labels: string[], context: string, over: Partial<SupervisorCard> = {}) => {
    const card = question(labels, { context, ...over })
    return { ...card, payload: { ...card.payload, askSeq: 7, askRequestId: 'ask-1' } }
  }
  const card = linked(['East', 'West'], 'Staging is green.')
  const ask = threadAskFromQuestionCard(card)!
  const redraw = mount(card, questionUi, { ...host, ask })
  fireEvent.click(screen.getByRole('option', { name: /East/ }))

  redraw(linked(['North', 'South'], 'Production is green.', { updatedAt: V2 }), questionUi)
  expect(screen.getByText(NOTICE)).toBeTruthy()
  expect(screen.getByRole('option', { name: /North/ }).getAttribute('aria-selected')).toBe('false')
  expect(screen.queryByRole('option', { name: /East/ })).toBeNull()
  expect(screen.queryByText('Staging is green.')).toBeNull()
  if (host.needsYou) expect(screen.getByText('Production is green.')).toBeTruthy()
})

const toggleField = (label: string): CardField => ({ type: 'toggle', id: 'worktree', label, defaultValue: false })

it('takes the new default for a toggle that asks something else', () => {
  const redraw = mount(merge('aaa'), { fields: [toggleField('Delete the branch')], submitLabel: 'Merge' })
  fireEvent.click(screen.getByRole('switch'))
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true')
  redraw(merge('aaa', { updatedAt: V2 }), { fields: [toggleField('Skip the checks')], submitLabel: 'Merge' })
  expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false')
})
