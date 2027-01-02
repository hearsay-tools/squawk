// real-clock: fixed record timestamps, no assertion about age.
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiRun, SupervisorCard } from '@open-mercato/cezar-api-client'
import { cardPhaseSchema } from '@open-mercato/cezar-api-client/contract/cards'
import { toRunSummary } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS, STEP_KIND, STEP_STATUS, makeRunRecord } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { subscribeLive } from '@/api/live-coordinator'
import { createQueryClient } from '@/api/query-client'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { decisionKey, decisionSince } from '@/lib/decision-drafts'
import { needsYouGroups } from '@/lib/needs-you-model'
import { hasUnsentInput } from '@/lib/version-reload'
import { resetReviewNotesDrafts } from '@/routes/task-thread/review-notes-drafts'
import { installApiRoutes, jsonResponse, type ApiRequest, type FetchRoute } from '@/test/fetch-routes'
import { openQuestionWait } from '@/test/run-summary-fixture'
import { RUNNERS_RESPONSE } from '@/test/runners.testkit'
import type { TowerHost } from '@/lib/tower-hosts'
import { DecisionList } from './decision-list'
import type { Decision } from './tower-decisions'
import { useSelection } from './use-selection'

vi.mock('@/api/live-coordinator', async original => ({
  ...await original<typeof import('@/api/live-coordinator')>(),
  subscribeLive: vi.fn(() => () => {}), onLiveReconcile: vi.fn(() => () => {}),
}))

const ts = '2026-12-10T10:00:00.000Z'
const BUILD_BOX = 'build-box'
/** Both servers have the project `acme` with the task `r` in it. Only the host tells them apart. */
const LOCAL = '/api/v1'
const REMOTE = `/api/v1/hosts/${BUILD_BOX}/api/v1`
const TASK = '/p/acme/runs/r'
const cardId = '00000000-0000-4000-8000-000000000001'
const questions = [{ header: 'Target', question: 'Deploy where?', options: [{ label: 'East' }, { label: 'West' }] }]

const session = [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0, sessionId: 'sess-1' }]
const task = (extra: Partial<ApiRun>): ApiRun => ({
  ...makeRunRecord({ id: 'r', title: 'Ship it', runner: 'claude', createdAt: ts, startedAt: ts }), ...extra,
}) as ApiRun
const card = (extra: Partial<SupervisorCard>): SupervisorCard => ({
  id: cardId, kind: 'manual', title: 'Verify rollout', payload: {}, blocking: true, authority: 'supervisor',
  phase: cardPhaseSchema.enum.open, notify: 'while-open', createdAt: ts, updatedAt: ts, createdByRunId: 'r', ...extra,
})

const QUESTION = task({ status: RUN_STATUS.waiting, waits: [{ ...openQuestionWait(2), questions }] })
const CARD: ApiRun = { ...task({ status: RUN_STATUS.waiting, cards: [card({})] }),
  cardUis: { [cardId]: { view: { id: 'checklist' }, fields: [], submitLabel: 'Done' } } }
const DISMISSIBLE: ApiRun = { ...task({ status: RUN_STATUS.waiting, cards: [card({ blocking: false })] }),
  cardUis: { [cardId]: { fields: [{ type: 'text', id: 'note', label: 'Note' }], submitLabel: 'Send note' } } }
const PERMISSION = task({ status: RUN_STATUS.waiting, hasPendingPermission: true, permissionSince: ts })
const REVIEW = task({ status: RUN_STATUS.review, finishedAt: ts, resultId: 'one', finishBlocked: null, steps: session } as Partial<ApiRun>)
const REPLY = task({ status: RUN_STATUS.waiting, replySince: ts, finishBlocked: null } as Partial<ApiRun>)
/** An open card keeps a failed task on Tower. */
const FAILED: ApiRun = { ...CARD, status: RUN_STATUS.failed, finishedAt: ts, resultId: 'one', error: 'Broken', steps: session } as ApiRun

const permission = (title: string) => ({ type: 'permission.requested', requestId: 'native', seq: 1, ts, title,
  options: [{ id: 'allow', label: 'Allow once', kind: 'allow_once' }] })

/** Answers every read of one server. Each write is accepted, and the log has it. */
function server(base: string, run: ApiRun, name: string) {
  const answers: Record<string, unknown> = {
    [TASK]: { ...run, title: `Ship it on ${name}` },
    [`${TASK}/history-context`]: { asOfSeq: 2, contextEvents: [permission(`Read on ${name}?`), { type: 'ask.requested', ts, seq: 2, requestId: 'legacy', questions }] },
    [`${TASK}/history`]: { events: [permission(`Read on ${name}?`)], asOfSeq: 1, itemCount: 1, liveCursor: 'cursor', hasOlder: false },
    '/providers/status': { providers: [{ provider: 'claude', status: 'connected', enabled: true }] },
    '/workspace/runners': RUNNERS_RESPONSE,
    '/projects': { projects: [{ id: 'acme', name: 'Acme', rootPath: '/srv/acme', forge: { provider: 'github', available: true } }], bootProjectId: null },
  }
  return [
    { method: 'GET', path: new RegExp(`^${base}/(?!hosts/)`), respond: ({ url }: { url: string }) => {
      const path = url.slice(base.length).split('?')[0]!
      return jsonResponse(path.endsWith('/runners') ? RUNNERS_RESPONSE : answers[path] ?? {})
    } },
    { method: 'POST', path: new RegExp(`^${base}/(?!hosts/)`), respond: ({ url }: { url: string }) => jsonResponse(
      url.includes('/cards/') ? { submitted: true, dismissed: true, card: card({ phase: cardPhaseSchema.enum.submitted }), resumed: true, delivered: true }
        : url.endsWith('/pr') ? { url: 'https://example.com/acme/pull/1' }
        : url.endsWith('/permissions') || url.endsWith('/messages') ? { delivered: true }
        : { ...run, status: RUN_STATUS.running }) },
  ]
}

const hostOf = (id: string): TowerHost => ({ id, label: id, state: 'connected', phase: 'live', inFlight: 0, failedUnread: 0, finishedUnread: 0, runs: [], projects: null })

function decisionsOf(run: ApiRun, hostId?: string): Decision[] {
  return needsYouGroups([toRunSummary(run)]).flatMap(group => group.rows.map(row => ({
    host: hostId === undefined ? undefined : hostOf(hostId), key: JSON.stringify([hostId, 'acme', group.run.id, row.id, decisionKey(group.run, row)]),
    projectId: 'acme', projectName: 'Acme', group, row, since: decisionSince(group.run, row),
  })))
}

function Tower({ items }: { items: Decision[] }) {
  return <DecisionList selection={useSelection(items, 'tower')} workspace refresh={() => {}} />
}

let routes: ReturnType<typeof installApiRoutes>
function mount(run: ApiRun, { hosts = [BUILD_BOX], first }: { hosts?: (string | undefined)[]; first?: FetchRoute<ApiRequest> } = {}) {
  routes = installApiRoutes([...(first ? [first] : []), ...server(REMOTE, run, BUILD_BOX), ...server(LOCAL, run, 'this server')])
  const client = createQueryClient()
  const page = (from: (string | undefined)[]) => <QueryClientProvider client={client}><MemoryRouter initialEntries={['/needs-you']}>
    <Tower items={from.flatMap(host => decisionsOf(run, host))} /><Toaster />
  </MemoryRouter></QueryClientProvider>
  const view = render(page(hosts))
  return { client, show: (...next: (string | undefined)[]) => view.rerender(page(next)) }
}

const sent = () => routes.requests.filter(({ method }) => method !== 'GET')
const toThisServer = () => routes.requests.filter(({ url }) => !url.startsWith(`${REMOTE}/`))
const keysOf = (client: QueryClient) => client.getQueryCache().getAll().map(query => query.queryKey)
const open = async (kind: string) => {
  const row = document.querySelector<HTMLButtonElement>(`[data-kind="${kind}"]:not([data-active]) button[aria-expanded="false"]`)
  if (row) fireEvent.click(row)
}

beforeEach(() => { vi.mocked(subscribeLive).mockClear() })
afterEach(() => { cleanup(); act(() => resetToasts()); resetReviewNotesDrafts(); routes.restore() })

describe('a decision of another host', () => {
  const press = (name: string | RegExp) => async () => { fireEvent.click(await screen.findByRole('button', { name })) }
  const enabled = (name: string) => waitFor(() => expect(screen.getByRole('button', { name })).toHaveProperty('disabled', false))
  const type = async (label: string | RegExp, text: string) => fireEvent.change(await screen.findByLabelText(label), { target: { value: text } })
  const cases: [string, ApiRun, () => Promise<unknown>, string, unknown][] = [
    ['question', QUESTION, async () => { fireEvent.click(await screen.findByRole('option', { name: /East/ })) }, `${TASK}/messages`, { askSeq: 2 }],
    ['card', CARD, press(/Done: Verify rollout/), `${TASK}/cards/${cardId}/submit`, {}],
    ['card that can be dismissed', DISMISSIBLE, async () => { await open('manual'); await press(/Dismiss/)() }, `${TASK}/cards/${cardId}/dismiss`, {}],
    ['permission', PERMISSION, press('Allow once'), `${TASK}/permissions`, { requestId: 'native', optionId: 'allow' }],
    ['review, accepted', REVIEW, press('Accept'), `${TASK}/finish`, {}],
    ['review, sent back', REVIEW, async () => {
      await enabled('Send back')
      await press('Send back')()
      await type('Notes for the agent', 'Use UTC')
      await press('Send back with notes')()
    }, `${TASK}/continue`, { text: 'Review feedback:\nUse UTC' }],
    ['review, as a pull request', REVIEW, press('Draft PR'), `${TASK}/pr`, {}],
    ['reply', REPLY, async () => { await type('Reply to task', 'Go on'); await press(/^(Send|Reply)/)() }, `${TASK}/messages`, { text: 'Go on' }],
    ['finished reply', REPLY, press(/^(Finish|Mark done|Done)/), `${TASK}/finish`, {}],
    ['failed task, retried', FAILED, async () => { await open('failed'); await enabled('Retry task'); await press('Retry task')() }, `${TASK}/continue`, {}],
    ['failed task, archived', FAILED, async () => { await open('failed'); await press('Archive')() }, `${TASK}/archive`, {}],
  ]

  it.each(cases)('reads and sends a %s on that host only', async (_name, run, act, path, body) => {
    const page = mount(run)
    await act()
    await waitFor(() => expect(sent()).toHaveLength(1))
    expect(sent()[0]).toMatchObject({ url: `${REMOTE}${path}`, ...(Object.keys(body as object).length ? { body } : {}) })
    expect(toThisServer().map(({ url }) => url)).toEqual([])
    expect(subscribeLive).not.toHaveBeenCalled()
    expect(keysOf(page.client).filter(key => key[0] !== 'host' && !key.includes(BUILD_BOX))).toEqual([])
  })

  it.each(cases)('leaves a %s of this server on this server', async (_name, run, act, path) => {
    const page = mount(run, { hosts: [undefined] })
    await act()
    await waitFor(() => expect(sent()).toHaveLength(1))
    expect(sent()[0]?.url).toBe(`${LOCAL}${path}`)
    expect(routes.requests.filter(({ url }) => url.startsWith(REMOTE))).toEqual([])
    expect(keysOf(page.client).filter(key => key[0] === 'host')).toEqual([])
  })
})

it('keeps the two tasks with one project and task id apart, in the cache and in their drafts', async () => {
  const page = mount(REPLY, { hosts: [undefined, BUILD_BOX] })
  fireEvent.change(await screen.findByLabelText('Reply to task'), { target: { value: 'For this server' } })
  await open('reply')
  const remote = await screen.findByLabelText('Reply to task')
  await waitFor(() => expect(routes.requests.some(({ url }) => url === `${REMOTE}${TASK}`)).toBe(true))
  expect(remote).toHaveProperty('value', '')
  fireEvent.change(remote, { target: { value: 'For build-box' } })
  const details = keysOf(page.client).filter(key => key.includes('detail'))
  expect(details).toHaveLength(2)
  const [here, there] = [details.find(key => key[0] !== 'host')!, details.find(key => key[0] === 'host')!]
  expect(here).toEqual(['acme', 'runs', 'detail', 'r'])
  expect(there).toEqual(['host', BUILD_BOX, 'acme', 'runs', 'detail', 'r'])
  expect(page.client.getQueryData<ApiRun>(here)?.title).toBe('Ship it on this server')
  expect(page.client.getQueryData<ApiRun>(there)?.title).toBe('Ship it on build-box')
  await open('reply')
  await waitFor(() => expect(screen.getByLabelText('Reply to task')).toHaveProperty('value', 'For this server'))
  // Each text holds the page on its own.
  fireEvent.change(screen.getByLabelText('Reply to task'), { target: { value: '' } })
  expect(hasUnsentInput()).toBe(true)
  await open('reply')
  await waitFor(() => expect(screen.getByLabelText('Reply to task')).toHaveProperty('value', 'For build-box'))
  fireEvent.change(screen.getByLabelText('Reply to task'), { target: { value: '' } })
  expect(hasUnsentInput()).toBe(false)
})

it('keeps the answer that is not sent for its own host, and drops it when that host has the answer', async () => {
  const two = [...questions, { header: 'Zone', question: 'Which zone?', options: [{ label: 'A' }, { label: 'B' }] }]
  const asked = { ...QUESTION, waits: [{ ...openQuestionWait(2), questions: two }] } as ApiRun
  const page = mount(asked, { hosts: [undefined, BUILD_BOX], first: { path: /\/history-context$/, respond: () => jsonResponse({
    asOfSeq: 2, contextEvents: [{ type: 'ask.requested', ts, seq: 2, requestId: 'legacy', questions: two }],
  }) } })
  const option = (name: RegExp) => screen.findByRole('option', { name })
  const step = () => screen.queryByRole('option', { name: /East/ })?.getAttribute('aria-selected') ?? 'next step'
  await option(/East/)
  await open('question')
  await waitFor(() => expect(routes.requests.some(({ url }) => url === `${REMOTE}${TASK}/history-context`)).toBe(true))
  fireEvent.click(await option(/East/))
  expect(step()).not.toBe('false')
  expect(hasUnsentInput()).toBe(true)
  await open('question')
  await waitFor(() => expect(step()).toBe('false'))
  expect(sent()).toEqual([])
  // build-box says that the question is closed, and a fresh read of it agrees.
  const answered = { ...asked, status: RUN_STATUS.running, waits: [] } as ApiRun
  routes.prepend({ path: `${REMOTE}${TASK}`, respond: () => jsonResponse(answered) })
  act(() => { page.client.setQueryData(['host', BUILD_BOX, 'acme', 'runs', 'detail', 'r'], answered) })
  await waitFor(() => expect(hasUnsentInput()).toBe(false))
})

it('asks the same host again when the first read fails, also after the page goes to this server', async () => {
  let failed = false
  const page = mount(REPLY, { first: { path: `${REMOTE}${TASK}`, respond: () => {
    if (failed) return undefined
    failed = true
    return jsonResponse({ error: 'Try again' }, 503)
  } } })
  await waitFor(() => expect(failed).toBe(true))
  page.show(undefined, BUILD_BOX)
  const reads = () => routes.requests.filter(({ url }) => url === `${REMOTE}${TASK}`)
  await waitFor(() => expect(reads()).toHaveLength(2), { timeout: 4_000 })
  await waitFor(() => expect(page.client.getQueryData<ApiRun>(['host', BUILD_BOX, 'acme', 'runs', 'detail', 'r'])?.title).toBe('Ship it on build-box'))
  expect(toThisServer().filter(({ url }) => url.startsWith(`${LOCAL}${TASK}`))).toEqual([])
})

it('sends an answer to the host of the click when the page changes before the request ends', async () => {
  const page = mount(PERMISSION)
  let answer: (response: Response) => void = () => {}
  routes.prepend({ method: 'POST', path: `${REMOTE}${TASK}/permissions`, respond: () => new Promise<Response>(resolve => { answer = resolve }) })
  fireEvent.click(await screen.findByRole('button', { name: 'Allow once' }))
  page.show(undefined)
  await waitFor(() => expect(sent()).toHaveLength(1))
  await act(async () => answer(jsonResponse({ delivered: true })))
  expect(sent().map(({ url }) => url)).toEqual([`${REMOTE}${TASK}/permissions`])
})

it('opens the task and its session on its own host', async () => {
  mount(PERMISSION)
  const link = await screen.findByRole('link', { name: /Open task/ })
  expect(link.getAttribute('href')).toBe('/h/build-box/p/acme/tasks/r')
  fireEvent.click(screen.getByRole('button', { name: 'Peek at session' }))
  const sheet = within(await screen.findByRole('dialog'))
  await sheet.findByText('Read on build-box?')
  expect(sheet.getByRole('link', { name: 'Open task' }).getAttribute('href')).toBe('/h/build-box/p/acme/tasks/r')
  expect(toThisServer()).toEqual([])
  expect(subscribeLive).not.toHaveBeenCalled()
})

it('shows an image on a card from the host of the task', async () => {
  const shot = '00000000-0000-4000-8000-0000000000b1'
  const attached = card({ attachments: [{ type: 'image', artifact: { runId: 'r', artifactId: shot }, alt: 'Before the change' }] })
  mount({ ...CARD, cards: [attached] }, { first: { path: new RegExp(`^${REMOTE}${TASK}/artifacts/`), respond: () => jsonResponse({
    id: shot, runId: 'r', name: 'shot.png', sourcePath: '/tmp/shot.png', createdAt: ts, size: 10, sha256: 'a'.repeat(64),
  }) } })
  const image = await screen.findByAltText('Before the change')
  expect(image.getAttribute('src')).toBe(`${REMOTE}${TASK}/artifacts/${shot}/image`)
  expect(toThisServer()).toEqual([])
})

it('says that the session did not load when the other host refuses it', async () => {
  mount(PERMISSION)
  await screen.findByRole('button', { name: 'Allow once' })
  routes.prepend({ path: new RegExp(`^${REMOTE}${TASK}/history(\\?|$)`), respond: () => jsonResponse({ error: 'Not here' }, 404) })
  fireEvent.click(screen.getByRole('button', { name: 'Peek at session' }))
  const sheet = within(await screen.findByRole('dialog'))
  expect((await sheet.findByRole('alert', {}, { timeout: 5_000 })).textContent).toBe('Could not load this session.')
})
