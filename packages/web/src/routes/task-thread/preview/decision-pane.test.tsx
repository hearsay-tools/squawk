// @vitest-environment jsdom -- browser navigation with one live task layout
import { useContext, useEffect } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Link, MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { QueryClientProvider } from '@tanstack/react-query'
import type { ApiRun, SupervisorCard } from '@open-mercato/cezar-api-client'
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { createQueryClient } from '@/api/query-client'
import { ThreadCardWrites } from '@/components/thread-card-writes'
import { SupervisorCardStack } from '@/components/supervisor-card-stack'
import { resetCardDockMemoryForTests } from '@/lib/card-dock-state'
import { freshDecisionRun } from '@/lib/thread-card-drafts'
import { openQuestionWait } from '@/test/run-summary-fixture'
import type { ThreadAsk } from '../thread-state'
import { stripProjectPrefix } from '@/lib/project-router'
import { PreviewSplit } from './preview-split'
import { PaneNavigation, VisitContext } from './decision-history'
import { DecisionPane, useDecisionPane } from './decision-pane'
import { useDecisionSettlement } from './decision-settlement'

vi.mock('@/lib/thread-card-drafts', async original => ({
  ...await original<typeof import('@/lib/thread-card-drafts')>(), freshDecisionRun: vi.fn(),
}))
const read = vi.mocked(freshDecisionRun)
const record = makeRunRecord({ id: 'one', status: RUN_STATUS.done })
const card: SupervisorCard = {
  id: '00000000-0000-4000-8000-000000000033', title: 'Review', kind: 'manual', payload: {},
  createdAt: record.createdAt, updatedAt: record.createdAt, createdByRunId: record.id,
  authority: 'operator', blocking: false, phase: cardPhaseSchema.enum.open, notify: 'while-open',
}
const run: ApiRun = { ...record, cards: [card] }
const empty: ApiRun = { ...record, cards: [] }
const ask: ThreadAsk = { kind: 'ask', id: 'pick', context: 'See [proof](proof.ts)', askSeq: 2, resolved: false,
  questions: [{ header: 'Scope', question: 'Where?', options: [{ label: 'Here' }, { label: 'There' }] }],
}
const session = '/tasks/one'
const changes = `${session}/changes`
const origin = vi.fn()
const send = vi.fn<() => Promise<string | undefined>>()
interface Props { detail?: ApiRun; wide?: boolean; saved?: boolean; question?: boolean; loading?: boolean; revision?: number }

function Content({ detail = run, question, loading }: Props) {
  const pane = useContext(DecisionPane)!
  const navigate = useNavigate()
  const { pathname, state } = useLocation()
  useDecisionSettlement(detail, question ? ask : undefined, Boolean(loading))
  const page = pathname.endsWith('/needs-you')
  const side = pane.visit ? page ? 'needs-you' : 'changes' : null
  return <>
    <output>{stripProjectPrefix(pathname)}{pane.visit ? ' beside' : ''}</output>
    <code>{JSON.stringify(state)}</code>
    <button onClick={() => pane.open({ to: changes })}>Evidence</button>
    <button onClick={pane.close}>Close</button>
    <button onClick={() => navigate(-1)}>Back</button><button onClick={() => navigate(1)}>Forward</button>
    <Link to="/tasks/two">Next task</Link><Link to={`${session}/files`}>Conversation</Link>
    <PaneNavigation><Link to={`${session}/overview`}>Overview</Link></PaneNavigation>
    {question && <PreviewSplit kind={side} percent={40} setPercent={vi.fn()}><SupervisorCardStack key={String(page)} run={detail} projectId="demo" host={{
      ask, onShowOrigin: origin, replyDelivery: { mode: 'live', isPending: false, send },
      needsYou: page ? { key: 'page', cardId: null, clear: vi.fn() } : undefined,
    }} /></PreviewSplit>}
  </>
}

function Layout(props: Props) {
  const { pathname } = useLocation()
  const root = stripProjectPrefix(pathname).split('/').slice(0, 3).join('/')
  const pane = useDecisionPane(root, props.wide ?? true, props.saved ?? false, props.detail ?? run, props.revision ?? 0)
  useEffect(() => { if (pane.expired) pane.close() }, [pane.expired, pane.close])
  return <DecisionPane.Provider value={pane}>
    <VisitContext.Provider value={pane.visit}><ThreadCardWrites runId={root}><Content {...props} /></ThreadCardWrites></VisitContext.Provider>
  </DecisionPane.Provider>
}

function show(props: Props = {}, path = session, state: unknown = null) {
  const client = createQueryClient()
  const view = (input: Props) => <MemoryRouter basename="/h/remote" initialEntries={[{ pathname: `/h/remote${path}`, state }]}>
    <QueryClientProvider client={client}><Routes>
      <Route path="/p/:projectId/tasks/:id/*" element={<Layout {...input} />} />
      <Route path="*" element={<Layout {...input} />} />
    </Routes></QueryClientProvider>
  </MemoryRouter>
  const { rerender } = render(view(props))
  return (input: Props) => rerender(view(input))
}
const click = (text: string) => fireEvent.click(screen.getByText(text))
const here = () => document.querySelector('output')?.textContent
const marker = () => JSON.parse(document.querySelector('code')!.textContent!) as unknown

afterEach(() => {
  cleanup()
  resetCardDockMemoryForTests()
  origin.mockReset()
  send.mockReset()
  read.mockReset()
})

it('keeps pane tabs and Back within a visit, then replaces closed entries on Back and Forward', () => {
  show()
  click('Evidence')
  expect(here()).toBe(`${changes} beside`)
  expect(marker()).toEqual({ decisionVisit: expect.any(String) })
  click('Overview')
  expect(here()).toBe(`${session}/overview beside`)
  click('Back')
  expect(here()).toBe(`${changes} beside`)
  click('Forward')
  click('Close')
  click('Back')
  expect(here()).toBe(session)
  click('Forward')
  expect(here()).toBe(session)
})

it.each(['Next task', 'Conversation', 'Back'])('ends the visit on %s and does not restore it on return', action => {
  show()
  click('Evidence')
  click(action)
  expect(here()).toBe(action === 'Next task' ? '/tasks/two' : action === 'Conversation' ? `${session}/files` : session)
  click(action === 'Back' ? 'Forward' : 'Back')
  expect(here()).toBe(session)
})

it('replaces a marked reload, not an ordinary bookmark', () => {
  show({}, changes, { decisionVisit: 'old' })
  expect(here()).toBe(session)
  cleanup()
  show({}, changes)
  expect(here()).toBe(changes)
})

it('ends the visit when the page narrows and does not reopen on widening', () => {
  const move = show()
  click('Evidence')
  move({ wide: false })
  expect(here()).toBe(session)
  move({ wide: true })
  expect(here()).toBe(session)
})

it('does not mark or close the saved pane after the last answer', () => {
  const move = show({ saved: true })
  click('Evidence')
  move({ saved: true, detail: empty })
  expect(marker()).toBeNull()
  expect(here()).toBe(changes)
  expect(read).not.toHaveBeenCalled()
})

it('keeps later To do items and closes at a terminal card on another window without a read', () => {
  const move = show()
  click('Evidence')
  const settled = { ...card, phase: cardPhaseSchema.enum.submitted } as const
  const todo = { ...card, id: 'another' }
  move({ detail: { ...run, cards: [settled, todo] } })
  expect(here()).toBe(`${changes} beside`)
  move({ detail: { ...run, cards: [{ ...todo, phase: cardPhaseSchema.enum.dismissed }] } })
  expect(here()).toBe(session)
  expect(read).not.toHaveBeenCalled()
})

it('does not close for a late absence, an open question wait or an unreadable confirmation', async () => {
  let finish!: (value: ApiRun) => void
  read.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    .mockResolvedValueOnce(undefined).mockResolvedValueOnce(empty)
  const move = show()
  click('Evidence')
  move({ detail: empty })
  move({ detail: { ...empty, waits: [openQuestionWait()] } })
  await act(async () => finish(empty))
  expect(here()).toBe(`${changes} beside`)
  await act(async () => move({ detail: empty }))
  expect(read).toHaveBeenCalledTimes(2)
  expect(here()).toBe(`${changes} beside`)
  move({ detail: empty, revision: 1 })
  await waitFor(() => expect(here()).toBe(session))
  expect(read).toHaveBeenCalledTimes(3)
})

it('holds a transcript-only question with the pane open, even without a wait', () => {
  const move = show({ detail: empty, loading: true })
  click('Evidence')
  move({ detail: empty, question: true })
  expect(here()).toBe(`${changes} beside`)
  expect(read).not.toHaveBeenCalled()
})

it('sends a standalone answer on whole Needs you, keeps a refusal beside evidence, then closes on acceptance', async () => {
  let finish!: (message: string) => void
  send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValueOnce(undefined)
  show({ detail: { ...empty, waits: [openQuestionWait()] }, question: true }, `/p/demo${session}/needs-you`)
  const choose = () => fireEvent.click(screen.getByRole('option', { name: /Here/ }))
  choose()
  fireEvent.click(screen.getByRole('link', { name: 'proof' }))
  expect(here()).toBe(`${changes} beside`)
  choose()
  expect(send).toHaveBeenCalledTimes(1)
  await act(async () => finish('Not accepted'))
  expect(screen.getByText('Not accepted')).toBeTruthy()
  expect(here()).toBe(`${changes} beside`)
  choose()
  await waitFor(() => expect(here()).toBe(session))
  expect(send).toHaveBeenCalledTimes(2)
  expect(read).not.toHaveBeenCalled()
})

it('Where asked scrolls without navigation and Show context stays in the visit through the next tab', () => {
  show({ detail: { ...empty, waits: [openQuestionWait()] }, question: true })
  expect(screen.queryByRole('button', { name: 'Show where it was asked' })).toBeNull()
  click('Evidence')
  const visit = marker()
  fireEvent.click(screen.getByRole('button', { name: 'Show where it was asked' }))
  expect(origin).toHaveBeenCalledOnce()
  expect(here()).toBe(`${changes} beside`)
  click('Show context')
  expect(here()).toBe(`${session}/needs-you beside`)
  click('Overview')
  expect(marker()).toEqual(visit)
  expect(here()).toBe(`${session}/overview beside`)
})
