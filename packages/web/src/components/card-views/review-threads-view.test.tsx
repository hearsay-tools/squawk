import type { ReactNode } from 'react'
import { useLocation } from 'react-router'
import { DecisionPane, useDecisionPane } from '@/routes/task-thread/preview/decision-pane'
// real-clock: fixed ISO fixture timestamps only; no clock-dependent assertions.
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiRun, SupervisorCard } from '@open-mercato/cezar-api-client'
import {
  DELETED_THREAD_SEEN,
  reviewThreadSeen,
  type CardThreadsResponse,
  type ReviewThreadOutcome,
  type ReviewThreadRead,
  type ReviewThreadsCardInput,
} from '@open-mercato/cezar-api-client/contract/review-threads'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { createQueryClient } from '@/api/query-client'
import { SupervisorCardStack } from '@/components/supervisor-card-stack'
import { Toaster } from '@/components/ui/toaster'
import { resetCardDockMemoryForTests } from '@/lib/card-dock-state'
import { firstActionControl } from '@/routes/task-thread/action-view'
import { installApiRoutes, jsonResponse, type InstalledApiRoutes } from '@/test/fetch-routes'
import { seedRunners } from '@/test/runners.testkit'
import { reviewThreadsCardKind } from '../../../../cezar/src/features/pull-requests/review-threads-card.ts'
import type { CardViewHost } from './types'

/** The review threads card (spec 2026-12-22-decision-cards §3). */

const RUN = '00000000-0000-4000-8000-0000000000a1'
const CARD = '00000000-0000-4000-8000-0000000000c1'
const PHASE = { open: 'open', submitted: 'submitted' } as const satisfies Record<string, SupervisorCard['phase']>
const HEAD = 'a'.repeat(40)
const FIX = 'c'.repeat(40)
const PR_URL = 'https://github.com/acme/app/pull/12'
const TS = '2026-12-22T10:00:00.000Z'
type ReadThread = Extract<ReviewThreadRead, { state: 'read' }>
type Pull = Extract<CardThreadsResponse, { available: true }>

const comment = (id: string, text = `Text of ${id}.`) => ({ id, url: `${PR_URL}#discussion_${id}`, author: 'ada', createdAt: TS, text, cut: false })
const thread = (threadId: string, patch: Partial<ReadThread> = {}): ReadThread => ({
  state: 'read', threadId, viewerCanResolve: true, isResolved: false, isOutdated: false, path: 'src/a.ts', line: 3, commentCount: 1, comments: [comment(`${threadId}1`)], ...patch,
})
const replied = (threadId: string) => thread(threadId, { commentCount: 2, comments: [comment(`${threadId}1`), comment(`${threadId}2`)] })
const input: ReviewThreadsCardInput = {
  pr: { owner: 'acme', repo: 'app', number: 12 }, expectedHeadSha: HEAD,
  threads: [
    { threadId: 'A', recommendation: 'resolve', proposedReply: 'Fixed, thanks.', fixCommit: FIX },
    { threadId: 'B', recommendation: 'return' },
  ],
}

let api: InstalledApiRoutes
let pull: Partial<Pull>
let answer: () => Response
let outcome: { threads: ReviewThreadOutcome[]; followUpCardId?: string }
let client: ReturnType<typeof createQueryClient>

const makeCard = (payload: ReviewThreadsCardInput): SupervisorCard => ({
  id: CARD, kind: 'review_threads', authority: 'operator', blocking: false, notify: 'always', phase: PHASE.open, title: 'Two findings',
  payload, pr: input.pr, createdAt: TS, updatedAt: TS, createdByRunId: RUN,
})

function EvidencePage({ run, children }: { run: ApiRun; children: ReactNode }) {
  const pane = useDecisionPane(`/tasks/${run.id}`, true, false, run, 0)
  const { pathname, search } = useLocation()
  return <DecisionPane.Provider value={pane}><output>{pathname}{search}</output>{children}</DecisionPane.Provider>
}

function draw(over: { thread?: boolean; removed?: boolean; input?: Partial<ReviewThreadsCardInput>; place?: 'session' | 'page'; hostId?: string } = {}) {
  const payload = { ...input, ...over.input }
  const card = makeCard(payload)
  const base = { id: RUN, status: RUN_STATUS.waiting, archived: false }
  const run: ApiRun = {
    ...base, ...(over.removed ? {} : { worktreePath: '/work' }), title: 'Task', task: 'Task', workflow: 'quick-task', runner: 'claude', createdAt: TS, tokensUsed: 0, steps: [], cards: [card],
    cardUis: { [CARD]: reviewThreadsCardKind.describeUi(payload, { run: base, card }) },
  }
  const host: CardViewHost = over.place === 'page' ? { needsYou: { key: 'k', cardId: CARD, clear: () => {} } } : {}
  client = seedRunners(createQueryClient())
  const stack = <SupervisorCardStack run={run} projectId="acme" hostId={over.hostId} host={host} />
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{over.thread ? <EvidencePage run={run}>{stack}</EvidencePage> : stack}<Toaster /></MemoryRouter>
    </QueryClientProvider>,
  )
}

const slot = (name: string) => document.querySelector<HTMLElement>(`[data-slot="${name}"]`)
const effect = (number: number) => document.querySelector<HTMLElement>(`[data-thread="${number}"] [data-slot="review-thread-effect"]`)
const reply = (number: number) => box(number).getByRole<HTMLTextAreaElement>('textbox', { name: /Public reply on GitHub/ })
const note = (number: number) => box(number).getByRole<HTMLTextAreaElement>('textbox', { name: /Private instructions/ })
const edit = (field: HTMLTextAreaElement, value: string) => fireEvent.change(field, { target: { value } })
const box = (number: number) => within(document.querySelector<HTMLElement>(`[data-thread="${number}"]`)!)
const send = () => screen.getByRole<HTMLButtonElement>('button', { name: /^Send 2 choices/ })
const choice = (number: number, name: string) => box(number).getByRole<HTMLButtonElement>('button', { name })
const chosen = (number: number) => box(number).queryAllByRole('button', { pressed: true }).map((button) => button.textContent)
const ready = () => waitFor(() => expect(send().disabled).toBe(false))
const again = () => client.invalidateQueries()
const loaded = () => waitFor(() => expect(choice(1, 'Return to agent').disabled).toBe(false))
async function leaveBoth() {
  await loaded()
  fireEvent.click(choice(1, 'Leave open'))
  fireEvent.click(choice(2, 'Leave open'))
}
async function submitted() {
  await ready()
  fireEvent.click(send())
  await waitFor(() => expect(api.requests.some(({ url }) => url.endsWith('/submit'))).toBe(true))
  return (api.requests.find(({ url }) => url.endsWith('/submit'))!.body as { values: Record<string, string> }).values
}

beforeEach(() => {
  pull = { threads: [thread('A'), thread('B')] }
  outcome = { threads: [] }
  answer = () => jsonResponse({ available: true, viewerLogin: 'alex', url: PR_URL, state: 'open', headSha: HEAD, threads: [], ...pull })
  api = installApiRoutes([
    { method: 'POST', path: /\/submit$/, respond: () => jsonResponse({ submitted: true, card: { ...makeCard(input), phase: PHASE.submitted, outcomeData: outcome }, resumed: true }) },
    { path: /\/p\/acme\/runs\/[^/]+\/cards\/[^/]+\/threads/, respond: () => answer() },
  ])
})
afterEach(() => { cleanup(); resetCardDockMemoryForTests(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('review threads card view', () => {
  it('shows the place, the state, every comment and the agent\'s part of a thread', async () => {
    pull.threads = [thread('A', { isOutdated: true, commentCount: 9, comments: [comment('A1'), { ...comment('A9', 'Last **word**.'), author: 'bo', editedAt: TS }] }), thread('B', { line: undefined })]
    draw()
    await loaded()
    const text = document.querySelector('[data-thread="1"]')!.textContent
    for (const part of ['Thread 1', 'src/a.ts:3', 'Outdated', 'ada', 'Text of A1.', '7 comments between these are not shown.', 'bo', 'edited', 'Last word.']) expect(text).toContain(part)
    expect(box(1).getByText('word').tagName).not.toBe('P')
    expect(box(2).getByText('src/a.ts')).toBeTruthy()
    const agent = document.querySelector('[data-thread="1"] [data-slot="review-thread-agent"]')!
    expect(agent.textContent).toContain('The agent recommends Resolve.')
    expect(slot('review-threads-now')?.textContent).toContain('GitHub account: @alex')
    expect(slot('review-threads-older')).toBeNull()
  })

  it('links the pull request, each thread, each comment and the fix to their own address', async () => {
    pull.threads = [thread('A', { commentCount: 2, comments: [comment('A1'), { ...comment('A2'), cut: true }] }), thread('B')]
    draw()
    await loaded()
    const links = box(1).getAllByRole('link').map((link) => [link.textContent, link.getAttribute('href')])
    expect(links).toEqual([
      ['Open thread on GitHub: Thread 1', `${PR_URL}#discussion_A1`],
      ['Open comment on GitHub: Thread 1, ada', `${PR_URL}#discussion_A1`],
      ['Open comment on GitHub: Thread 1, ada', `${PR_URL}#discussion_A2`],
      ['Read all of it on GitHub: Thread 1', `${PR_URL}#discussion_A2`],
      ['cccccccc: Thread 1', `https://github.com/acme/app/commit/${FIX}`],
    ])
    for (const link of box(1).getAllByRole('link')) {
      expect(link.getAttribute('target')).toBe('_blank')
      expect(link.className).toContain('max-md:min-h-tap')
    }
    expect(within(slot('review-threads-now')!).getByRole('link', { name: 'acme/app#12' }).getAttribute('href')).toBe(PR_URL)
  })

  it('requires explicit choices and sends only the visible public reply and private instructions', async () => {
    draw()
    await loaded()
    expect([chosen(1), chosen(2)]).toEqual([[], []])
    expect(effect(1)).toBeNull()
    expect(send().disabled).toBe(true)
    fireEvent.click(choice(1, 'Return to agent'))
    edit(note(1), 'Private, not for GitHub.')
    fireEvent.click(choice(1, 'Resolve'))
    expect(reply(1).value).toBe('Fixed, thanks.')
    const text = '  New **reply**.\nThanks!  '
    edit(reply(1), text)
    expect(effect(1)!.textContent).toContain('Squawk posts this reply and resolves the thread as @alex.')
    expect(send().disabled).toBe(true)
    fireEvent.click(choice(2, 'Resolve'))
    edit(reply(2), 'Do not post this.')
    fireEvent.click(choice(2, 'Return to agent'))
    edit(note(2), 'Use a map.')
    expect(effect(2)!.textContent).toContain('The agent works on this thread again.')
    expect(slot('review-threads-writes')?.textContent).toBe('Squawk will post 1 reply and resolve 1 thread on GitHub as @alex.')
    expect(api.requests.some(({ url }) => url.endsWith('/submit'))).toBe(false)
    expect(await submitted()).toEqual({
      'choice:A': 'resolve', 'actor:A': 'alex', 'reply:A': text, 'seen:A': reviewThreadSeen(thread('A')),
      'choice:B': 'return', 'note:B': 'Use a map.', 'seen:B': reviewThreadSeen(thread('B')),
    })
  })

  it('keeps a removed reply empty and drops both drafts for Leave open', async () => {
    draw()
    await loaded()
    fireEvent.click(choice(1, 'Resolve'))
    edit(reply(1), '')
    fireEvent.click(choice(1, 'Return to agent'))
    fireEvent.click(choice(1, 'Resolve'))
    expect(reply(1).value).toBe('')
    expect(effect(1)!.textContent).toContain('without posting a reply')
    fireEvent.click(choice(2, 'Return to agent'))
    edit(note(2), 'Keep this private.')
    fireEvent.click(choice(2, 'Leave open'))
    expect(effect(2)!.textContent).toBe('No action on this thread.')
    expect(box(2).queryByRole('textbox')).toBeNull()
    expect(slot('review-threads-writes')?.textContent).toContain('post no replies')
    expect(await submitted()).toEqual({
      'choice:A': 'resolve', 'actor:A': 'alex', 'reply:A': '', 'seen:A': reviewThreadSeen(thread('A')),
      'choice:B': 'leave', 'seen:B': reviewThreadSeen(thread('B')),
    })
  })

  it('shows why a retry is needed and never offers to post the reply again', async () => {
    draw({ input: { follows: CARD, threads: [{ ...input.threads[0]!, retryResolution: true, retryReason: 'Reply posted. Resolution failed.' }, input.threads[1]!] } })
    await loaded()
    expect(slot('review-thread-retry')?.textContent).toContain('Reply posted. Resolution failed.')
    fireEvent.click(choice(1, 'Resolve'))
    expect(box(1).queryByRole('textbox')).toBeNull()
    fireEvent.click(choice(2, 'Leave open'))
    expect(await submitted()).toMatchObject({ 'choice:A': 'resolve', 'actor:A': 'alex', 'reply:A': '' })
  })

  it('can resolve without replying when only the reply permission is missing', async () => {
    pull.threads = [thread('A', { viewerCanReply: false }), thread('B')]
    draw()
    await loaded()
    expect(box(1).getByText(/cannot post a reply/)).toBeTruthy()
    fireEvent.click(choice(1, 'Resolve'))
    expect(box(1).queryByRole('textbox')).toBeNull()
    fireEvent.click(choice(2, 'Leave open'))
    expect(await submitted()).toMatchObject({ 'choice:A': 'resolve', 'actor:A': 'alex', 'reply:A': '' })
  })

  it('requires a new choice after a login change instead of authorizing a different account', async () => {
    draw()
    await loaded()
    fireEvent.click(choice(1, 'Resolve'))
    fireEvent.click(choice(2, 'Leave open'))
    await ready()
    pull.viewerLogin = 'bo'
    await again()
    await waitFor(() => expect(chosen(1)).toEqual([]))
    expect(slot('review-thread-login')?.textContent).toContain('from @alex to @bo')
    expect(send().disabled).toBe(true)
    fireEvent.click(choice(1, 'Resolve'))
    expect(await submitted()).toMatchObject({ 'actor:A': 'bo', 'reply:A': 'Fixed, thanks.' })
  })

  it.each([
    ['the head changes', () => { pull.headSha = 'b'.repeat(40) }],
    ['the account is unknown', () => { pull.viewerLogin = undefined }],
    ['permission is unknown', () => { pull.threads = [thread('A', { viewerCanResolve: undefined }), thread('B')] }],
    ['permission is denied', () => { pull.threads = [thread('A', { viewerCanResolve: false }), thread('B')] }],
  ])('takes back Resolve when %s and allows a non-writing choice', async (_name, update) => {
    draw()
    await loaded()
    fireEvent.click(choice(1, 'Resolve'))
    fireEvent.click(choice(2, 'Leave open'))
    await ready()
    update()
    await again()
    await waitFor(() => expect(chosen(1)).toEqual([]))
    expect(choice(1, 'Resolve').disabled).toBe(true)
    expect(send().disabled).toBe(true)
    fireEvent.click(choice(1, 'Leave open'))
    expect(await submitted()).toEqual({
      'choice:A': 'leave', 'seen:A': reviewThreadSeen(thread('A')),
      'choice:B': 'leave', 'seen:B': reviewThreadSeen(thread('B')),
    })
  })

  it('names the icon link of a comment, and draws its author without an image', async () => {
    pull.threads = [thread('A', { comments: [{ ...comment('A1'), avatarUrl: 'https://img.example.com/a.png' } as ReturnType<typeof comment>] }), thread('B')]
    draw()
    await loaded()
    const link = box(1).getByRole('link', { name: 'Open comment on GitHub: Thread 1, ada' })
    expect(link.getAttribute('href')).toBe(`${PR_URL}#discussion_A1`)
    expect(link.querySelector('svg')).toBeTruthy()
    const row = document.querySelector<HTMLElement>('[data-thread="1"] [data-slot="review-thread-comment"]')!
    expect(row.querySelector('img')).toBeNull()
    expect(row.querySelector('[data-slot="gh-avatar-fallback"]')!.textContent).toBe('a')
  })

  it('shows a comment as untrusted text, and says when there is nothing to show', async () => {
    pull.threads = [thread('A', { comments: [comment('A1', '<img src=x onerror=go()> ![shot](https://img.example.com/a.png) [go](https://evil.example.com) [file](src/a.ts)')] }), thread('B', { comments: [comment('B1', '')] })]
    draw()
    await loaded()
    const text = document.querySelector<HTMLElement>('[data-thread="1"] [data-slot="review-thread-text"]')!
    expect(text.querySelector('img')).toBeNull()
    expect(text.textContent).toContain('<img src=x onerror=go()>')
    expect(within(text).getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(['https://evil.example.com/'])
    const open = vi.spyOn(window, 'open').mockReturnValue(null)
    fireEvent.click(within(text).getByRole('link'))
    expect(open).not.toHaveBeenCalled()
    expect(slot('link-safety-url')!.textContent).toBe('https://evil.example.com/')
    expect(box(2).getByText('This comment has no text to show here.')).toBeTruthy()
  })

  it('needs no click for a thread that is resolved or gone', async () => {
    pull.threads = [thread('A', { isResolved: true }), { state: 'deleted', threadId: 'B' }]
    draw()
    await loaded()
    expect(chosen(1)).toEqual(['Leave as it is'])
    expect(choice(1, 'Resolve').disabled).toBe(true)
    expect(box(2).queryAllByRole('button')).toEqual([])
    expect(box(2).getByText(/not on the pull request any more/)).toBeTruthy()
    expect(await submitted()).toMatchObject({ 'choice:A': 'leave', 'seen:A': expect.stringMatching(/^resolved /), 'choice:B': 'leave', 'seen:B': DELETED_THREAD_SEEN })
  })

  it('takes a choice back when its thread changes on the screen, and keeps the note and the other choices', async () => {
    draw()
    await loaded()
    fireEvent.click(choice(1, 'Return to agent'))
    fireEvent.click(choice(2, 'Return to agent'))
    edit(note(1), 'Good.')
    pull.threads = [replied('A'), thread('B')]
    fireEvent.click(screen.getByRole('button', { name: 'Read again' }))
    await waitFor(() => expect(slot('review-thread-changed')?.textContent).toBe('This thread got a new comment after you read it. Choose again.'))
    expect([chosen(1), chosen(2)]).toEqual([[], ['Return to agent']])
    expect(slot('review-threads-open')!.textContent).toBe('Choose for thread 1 before you send.')
    expect(send().disabled).toBe(true)
    fireEvent.click(choice(1, 'Return to agent'))
    expect(slot('review-thread-changed')).toBeNull()
    expect(await submitted()).toMatchObject({ 'choice:A': 'return', 'note:A': 'Good.', 'seen:A': reviewThreadSeen(replied('A')) })
  })

  it('a thread that is resolved while it is on the screen needs no click, and still counts as changed', async () => {
    draw()
    await leaveBoth()
    pull.threads = [thread('A'), thread('B', { isResolved: true })]
    await again()
    await waitFor(() => expect(slot('review-thread-changed')?.textContent).toBe('This thread was resolved after you read it.'))
    expect(chosen(2)).toEqual(['Leave as it is'])
    expect(await submitted()).toMatchObject({ 'choice:B': 'leave', 'seen:B': reviewThreadSeen(thread('B')) })
  })

  it('waits for a read that is not old before it says what the person saw', async () => {
    pull.sync = { status: 'refreshing', pollAfterMs: 10 }
    draw()
    await waitFor(() => expect(box(1).getByText('Text of A1.')).toBeTruthy())
    expect(send().disabled).toBe(true)
    pull = { threads: [replied('A'), thread('B')] }
    await waitFor(() => expect(box(1).getByText('Text of A2.')).toBeTruthy())
    await leaveBoth()
    expect(slot('review-thread-changed')).toBeNull()
    expect(await submitted()).toMatchObject({ 'seen:A': reviewThreadSeen(replied('A')) })
  })

  it('blocks an approved write if the current read fails', async () => {
    draw()
    await loaded()
    fireEvent.click(choice(1, 'Resolve'))
    fireEvent.click(choice(2, 'Leave open'))
    await ready()
    answer = () => jsonResponse({ available: false, reason: 'GitHub unavailable' })
    await again()
    await waitFor(() => expect(slot('review-threads-unavailable')?.textContent).toContain('GitHub unavailable'))
    expect(send().disabled).toBe(true)
    expect(slot('review-threads-writes')).toBeNull()
  })

  it('preselects nothing on a card that asks again', async () => {
    draw({ input: { follows: CARD } })
    await waitFor(() => expect(box(1).getByText('Text of A1.')).toBeTruthy())
    expect(slot('review-threads-follows')!.textContent).toContain('Review the latest comments')
    expect(slot('review-threads-open')!.textContent).toBe('Choose for threads 1, 2 before you send.')
    expect(send().disabled).toBe(true)
  })

  it.each([
    ['a merged pull request', () => { pull.state = 'merged' }, 'review-threads-closed', 'This pull request is merged.'],
    ['another head', () => { pull.headSha = 'b'.repeat(40) }, 'review-threads-older', 'The agent wrote this for an older head, aaaaaaaa. The pull request is now at bbbbbbbb.'],
  ])('says so for %s', async (_name, arrange, name, text) => {
    arrange()
    draw()
    await waitFor(() => expect(slot(name)?.textContent).toBe(text))
  })

  it.each([
    ['one thread', () => { pull.threads = [thread('A'), { state: 'unread', threadId: 'B', reason: 'HTTP 502' }] }, 'review-thread-unread', 'HTTP 502'],
    ['all of it', () => { answer = () => jsonResponse({ available: false, reason: 'GitHub rate limit' }) }, 'review-threads-unavailable', 'GitHub rate limit'],
    ['the cockpit', () => { answer = () => new Response('{}', { status: 500 }) }, 'review-threads-unavailable', 'did not answer'],
  ])('cannot send while %s is unread, and reads again on request', async (_name, arrange, name, reason) => {
    const working = answer
    arrange()
    draw()
    await waitFor(() => expect(slot(name)?.textContent).toContain(reason))
    expect(send().disabled).toBe(true)
    expect(box(1).queryByRole('textbox')).toBeNull()
    pull = { threads: [thread('A'), thread('B')] }
    answer = working
    fireEvent.click(screen.getByRole('button', { name: 'Read again' }))
    await waitFor(() => expect(choice(2, 'Resolve').disabled).toBe(false))
    expect(api.requests.at(-1)!.url).toContain('refresh=1')
  })

  it.each<[string, typeof outcome, string]>([
    ['a failed write', { threads: [{ threadId: 'A', outcome: 'failed', message: 'Resolution failed.' }], followUpCardId: CARD }, 'Thread 1: Resolution failed. A new card asks you again.'],
    ['one thread', { threads: [{ threadId: 'A', outcome: 'changed', reason: 'new_comment' }], followUpCardId: CARD }, 'One thread got a new comment before you sent your choices, so your choice for it does not count. A new card asks you again.'],
    ['two threads', { threads: [{ threadId: 'A', outcome: 'changed', reason: 'resolved' }, { threadId: 'B', outcome: 'changed', reason: 'deleted' }] }, '2 threads changed before you sent your choices, so your choices for them do not count.'],
  ])('reports %s after the submit', async (_name, data, text) => {
    outcome = data
    draw()
    await leaveBoth()
    await submitted()
    expect(await screen.findByText(text)).toBeTruthy()
  })

  it('reads and sends through the host of a task on another host', async () => {
    draw({ hostId: 'lab' })
    await leaveBoth()
    await submitted()
    const paths = api.requests.filter(({ url }) => url.includes('/cards/')).map(({ url }) => new URL(url, 'http://localhost').pathname)
    expect(paths).toEqual([`/api/v1/hosts/lab/api/v1/p/acme/runs/${RUN}/cards/${CARD}/threads`, `/api/v1/hosts/lab/api/v1/p/acme/runs/${RUN}/cards/${CARD}/submit`])
  })

  it('takes "Go to the answer" to the first choice', async () => {
    const { container } = draw({ place: 'page' })
    await loaded()
    expect(firstActionControl(container)).toBe(choice(1, 'Resolve'))
  })
})

const pathLink = () => box(1).getByRole('link', { name: 'src/a.ts:3' })

it.each([
  ['changed', 'changes', 0], ['file', 'files?path=src%2Fa.ts', 1], ['failure', 'files?path=src%2Fa.ts', 1],
  ['unknown', 'changes', 0], ['diff failure', 'changes', 0],
] as const)('opens a %s review path in the thread with one read per distinct file', async (state, route, reads) => {
  api.prepend({ path: /\/changes$/, respond: () => {
    if (state === 'unknown') return new Promise(() => {})
    if (state === 'diff failure') return jsonResponse({ error: 'Offline' }, 503)
    return jsonResponse({ files: state === 'changed' ? [{ path: 'src/a.ts' }] : [] })
  } }, { path: /\/file-link/, respond: () => state === 'failure' ? jsonResponse({ error: 'Offline' }, 503) : jsonResponse({ type: 'file' }) })
  draw({ thread: true })
  await loaded()
  if (state !== 'unknown') await waitFor(() => expect(client.isFetching()).toBe(0))
  await waitFor(() => expect(api.requests.filter(r => r.url.includes('/file-link'))).toHaveLength(reads))
  expect(pathLink().title).toBe('Open file in the side pane')
  fireEvent.click(pathLink())
  expect(document.querySelector('output')!.textContent).toBe(`/tasks/${RUN}/${route}`)
})

it.each([true, false])('keeps the edit and native thread link for an unavailable file (removed: %s)', async removed => {
  api.prepend({ path: /\/changes$/, respond: () => jsonResponse({ files: [] }) },
    { path: /\/file-link/, respond: () => jsonResponse({ type: 'unavailable', reason: 'Missing' }) })
  draw({ thread: true, removed })
  await loaded()
  await waitFor(() => expect(client.isFetching()).toBe(0))
  fireEvent.click(choice(1, 'Return to agent'))
  const link = pathLink()
  expect(link.title).toBe('Open thread on GitHub')
  expect(link.getAttribute('href')).toBe(`${PR_URL}#discussion_A1`)
  expect(link.getAttribute('target')).toBe('_blank')
  expect(link.getAttribute('rel')).toBe('noopener noreferrer')
  expect(fireEvent.click(link)).toBe(true)
  expect(chosen(1)).toContain('Return to agent')
  expect(api.requests.filter(r => r.url.includes('/file-link'))).toHaveLength(removed ? 0 : 1)
})

it('takes a review path to its stored change even after worktree removal', async () => {
  const patch = 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n'
  api.prepend({ path: /\/changes$/, respond: () => jsonResponse({ error: 'No worktree' }, 409) },
    { path: /\/result\?/, respond: () => jsonResponse({
      taskId: RUN, revision: 1, observedAt: TS, source: 'stored', status: RUN_STATUS.done, outcome: 'completed',
      lastExecutionOutcome: 'completed', settled: true, partial: false,
      workspace: { kind: 'owned', state: 'deleted', branch: 'review' }, summary: { state: 'unavailable', reason: 'no-assistant-output' },
      head: { state: 'deleted', reason: 'missing', sha: HEAD }, artifacts: { state: 'available', items: [], truncated: false },
      diff: { state: 'available', truncated: false, bytes: patch.length, patch, patchTruncated: false },
    }) })
  draw({ thread: true, removed: true })
  await loaded()
  await waitFor(() => expect(api.requests.some(r => r.url.includes('/result?'))).toBe(true))
  await waitFor(() => expect(client.isFetching()).toBe(0))
  fireEvent.click(pathLink())
  expect(document.querySelector('output')!.textContent).toBe(`/tasks/${RUN}/changes`)
  expect(api.requests.some(r => r.url.includes('/file-link'))).toBe(false)
})

it('reads the diff once and each distinct missing file once for a review with many threads', async () => {
  const threads = Array.from({ length: 9 }, (_, i) => thread(`T${i}`, { path: `src/${i % 3}.ts` }))
  pull.threads = threads
  api.prepend({ path: /\/changes$/, respond: () => jsonResponse({ files: [{ path: 'src/0.ts' }] }) },
    { path: /\/file-link/, respond: () => jsonResponse({ type: 'file' }) })
  draw({ thread: true, input: { threads: threads.map(({ threadId }) => ({ threadId, recommendation: 'return' })) } })
  await waitFor(() => expect(box(9).getByRole('link', { name: 'src/2.ts:3' })).toBeTruthy())
  await waitFor(() => expect(client.isFetching()).toBe(0))
  expect(api.requests.filter(r => r.url.endsWith('/changes'))).toHaveLength(1)
  const reads = api.requests.filter(r => r.url.includes('/file-link')).map(r => new URL(r.url, 'http://localhost').searchParams.get('path'))
  expect(reads.sort()).toEqual(['src/1.ts', 'src/2.ts'])
})
