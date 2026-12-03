import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { ApiRun, RunEvent } from '@open-mercato/cezar-api-client'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type { RunHistoryState } from '@/api/run-history'
import { hasUnsentInput } from '@/lib/version-reload'
import { openHumanWait } from '@/test/run-summary-fixture'
import { RUNNERS_PATH, RUNNERS_RESPONSE, seedRunners } from '@/test/runners.testkit'
import { resetActivityDisclosureForTests } from './run-activity-dock'
import { SessionHeaderHarness } from './session-header.testkit'
import { ThreadView } from './task-thread'
import { reduceThread } from './thread-state'

vi.mock('@/api/live-workspace-source', () => ({
  LiveWorkspaceSource: class { readyState = 2; addEventListener() {} close() {} },
}))

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

/** Session's server: the providers are connected, and a sent message waits for `deliver`. */
function stubServer() {
  const pending: Array<() => void> = []
  vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input)
    if (path.endsWith('/messages') && init?.method === 'POST') {
      return new Promise<Response>((resolve) => pending.push(() => resolve(json({ delivered: true }))))
    }
    if (path === '/api/v1/providers/status') return Promise.resolve(json({ providers: [{ provider: 'claude', status: 'connected', enabled: true }] }))
    if (path === RUNNERS_PATH) return Promise.resolve(json(RUNNERS_RESPONSE))
    if (path.endsWith('/relationships')) return Promise.resolve(json({ workers: [] }))
    return Promise.resolve(json([]))
  }))
  return { deliver: () => pending.splice(0).forEach((resolve) => resolve()) }
}

const event = (seq: number, type: string, rest: Record<string, unknown> = {}) =>
  ({ seq, ts: '2026-12-03T12:00:00.000Z', type, ...rest }) as RunEvent

// real-clock: createdAt is a fixed label; no check reads the date.
const taskRun = (extra: Partial<ApiRun>): ApiRun => ({
  id: 'r1', title: 'Import', workflow: 'quick-task', task: 'Import the rows', status: RUN_STATUS.running,
  createdAt: '2026-12-03T12:00:00.000Z', tokensUsed: 0, archived: false, runner: 'claude', steps: [], finishBlocked: null, ...extra,
}) as ApiRun

const started = [event(1, 'turn.started', { turnId: 'turn_1' })]
const asked = [
  ...started,
  event(2, 'ask.requested', {
    requestId: 'ask_rows',
    questions: [
      { header: 'Rows', question: 'Which rows should the import keep?', options: [{ label: 'Keep the newest' }, { label: 'Keep the first' }] },
      { header: 'Log', question: 'Log the dropped rows?', options: [{ label: 'Yes' }, { label: 'No' }] },
    ],
  }),
]

/** Session over `events`; with `current`, the loaded history holds only `events` and the
 *  compact current context holds `current`, as when the question's turn is not loaded. */
function session(client: ReturnType<typeof createQueryClient>, run: ApiRun, events: RunEvent[], current?: RunEvent[]) {
  const history: RunHistoryState | undefined = current && {
    visibleEvents: events, currentEvents: current, currentComplete: true, isPending: false, contextPending: false, fallback: false,
    hasOlder: true, isFetchingOlder: false, olderError: undefined, loadOlder: async () => {}, jumpToLatest: async () => {}, retainedPages: 1,
  }
  return (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SessionHeaderHarness run={run} pinned>
          <ThreadView run={run} thread={reduceThread(events)} currentThread={reduceThread(current ?? events)} history={history} />
        </SessionHeaderHarness>
      </MemoryRouter>
    </QueryClientProvider>
  )
}

async function pickNewest() {
  const newest = screen.getByRole('button', { name: /Keep the newest/ }) as HTMLButtonElement
  await waitFor(() => expect(newest.disabled).toBe(false))
  fireEvent.click(newest)
}

beforeEach(() => { vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} })) })
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  resetActivityDisclosureForTests()
})

describe('Session drafts (hearsay-tools/squawk#4730)', () => {
  it('drops the answer draft when the thread shows the question answered from the composer or elsewhere', async () => {
    stubServer()
    const client = seedRunners(createQueryClient())
    const waiting = taskRun({ status: RUN_STATUS.waiting, waits: [openHumanWait(2)] } as Partial<ApiRun>)
    const view = render(session(client, waiting, asked))
    await pickNewest()
    expect(hasUnsentInput()).toBe(true)
    // The reply reaches the agent; no answered card mounts for the question.
    view.rerender(session(client, taskRun({}), [...asked, event(3, 'user-message', { text: 'Keep both rows' })]))
    expect(hasUnsentInput()).toBe(false)
  })

  it('drops an answered question\'s draft when Session returns to a later gate without a card', async () => {
    stubServer()
    const client = seedRunners(createQueryClient())
    const waiting = taskRun({ status: RUN_STATUS.waiting, waits: [openHumanWait(2)] } as Partial<ApiRun>)
    const view = render(session(client, waiting, asked))
    await pickNewest()
    expect(hasUnsentInput()).toBe(true)
    // Another tab of the task: meanwhile another browser answers, and the agent opens a plain "your turn".
    view.rerender(<QueryClientProvider client={client}><MemoryRouter /></QueryClientProvider>)
    const gate = taskRun({ status: RUN_STATUS.waiting, waits: [openHumanWait()] } as Partial<ApiRun>)
    view.rerender(session(client, gate, [...asked, event(3, 'user-message', { text: 'Keep both rows' })]))
    expect(hasUnsentInput()).toBe(false)
  })

  it('drops the answer draft of a question whose turn is outside the loaded history once it is answered', async () => {
    stubServer()
    const client = seedRunners(createQueryClient())
    const later = [event(50, 'note', { message: 'later work' })]
    const waiting = taskRun({ status: RUN_STATUS.waiting, waits: [openHumanWait(2)] } as Partial<ApiRun>)
    const view = render(session(client, waiting, later, [...asked, ...later]))
    await pickNewest()
    expect(hasUnsentInput()).toBe(true)
    // The compact context drops a delivered ask, and the loaded history never held it.
    const answered = [...later, event(51, 'user-message', { text: 'Keep both rows' })]
    view.rerender(session(client, taskRun({}), answered, [...started, ...answered]))
    expect(hasUnsentInput()).toBe(false)
  })

  it('clears the composer text a send delivered after Session unmounted', async () => {
    const server = stubServer()
    const client = seedRunners(createQueryClient())
    const running = taskRun({})
    const view = render(session(client, running, started))
    const composer = screen.getByRole('textbox', { name: 'Reply to the agent' }) as HTMLTextAreaElement
    await waitFor(() => expect(composer.disabled).toBe(false))
    fireEvent.change(composer, { target: { value: 'Keep both rows' } })
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(vi.mocked(fetch).mock.calls.some(([input]) => String(input).endsWith('/messages'))).toBe(true))
    // Another tab of the task: Session unmounts while the send is in flight.
    view.rerender(<QueryClientProvider client={client}><MemoryRouter /></QueryClientProvider>)
    await act(async () => { server.deliver() })
    expect(hasUnsentInput()).toBe(false)
    view.rerender(session(client, running, started))
    expect(screen.getByRole('textbox', { name: 'Reply to the agent' })).toHaveProperty('value', '')
  })
})
