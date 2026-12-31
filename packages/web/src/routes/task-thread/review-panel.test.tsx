import { STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactElement } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { setApiScope } from '@open-mercato/cezar-api-client/utils/project-scope'
import type { ApiRun, RunStatus } from '@open-mercato/cezar-api-client'
import { Toaster, resetToasts } from '@/components/ui/toaster'

import { hasUnsavedPageInput, hasUnsentInput, trackTyping } from '@/lib/version-reload'

import { AcceptCelebration, ReviewPanel } from './review-panel'
import { resetReviewNotesDrafts } from './review-notes-drafts'
import { ThreadView } from './task-thread'
import { reduceThread } from './thread-state'
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  resetReviewNotesDrafts()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const run = (status: RunStatus, extra: Partial<ApiRun> = {}): ApiRun => ({
  finishBlocked: null,
  id: 'r1',
  title: 'do the thing plz',
  titleSummary: 'Do the thing',
  workflow: 'quick-task',
  task: 'Summarize what this project does.',
  status,
  createdAt: '2026-07-14T12:00:00.000Z',
  tokensUsed: 0,
  archived: false,
  steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0, sessionId: 'sess-1' }],
  ...extra,
}) as ApiRun

const DIFF = [
  'diff --git a/notes.md b/notes.md',
  'index 1111111..2222222 100644',
  '--- a/notes.md',
  '+++ b/notes.md',
  '@@ -1,2 +1,3 @@',
  ' # notes',
  '-old line',
  '+new line',
  '+another line',
  '',
].join('\n')

interface SentRequest {
  path: string
  method: string
  body: unknown
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Stubs fetch, records every request, and lets a test override specific `METHOD path` keys.
 *  Defaults: the diff answers `DIFF`, the runs list is empty, every mutation succeeds. */
function stubFetch(overrides: Record<string, () => Response> = {}): SentRequest[] {
  const sent: SentRequest[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input).replace('?archived=recent', '')
      const method = init.method ?? 'GET'
      sent.push({
        path,
        method,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      })
      const override = overrides[`${method} ${path}`]
      if (override) return override()
      if (path === '/api/v1/models?runner=claude') return jsonResponse({ runner: 'claude', models: [], source: 'unavailable', stale: false })
      if (method === 'GET' && path === '/api/v1/runs/r1/diff') return new Response(DIFF, { status: 200 })
      if (method === 'GET' && path === '/api/v1/run-summaries') return jsonResponse([])
      if (method === 'GET' && path === RUNNERS_PATH) return jsonResponse(RUNNERS_RESPONSE)
      if (method === 'GET' && path === '/api/v1/providers/status') {
        return jsonResponse({
          providers: [
            { provider: 'claude', status: 'connected', enabled: true },
            { provider: 'codex', status: 'not-installed', enabled: true },
            { provider: 'opencode', status: 'not-installed', enabled: true },
          ],
        })
      }
      return jsonResponse({})
    }),
  )
  return sent
}

function renderWithProviders(ui: ReactElement) {
  const client = createQueryClient()
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        {ui}
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return {
    ...view,
    client,
    rerenderWithProviders: (next: ReactElement) =>
      view.rerender(
        <QueryClientProvider client={client}>
          <MemoryRouter>
            {next}
            <Toaster />
          </MemoryRouter>
        </QueryClientProvider>,
      ),
  }
}

const diffFetches = (sent: SentRequest[]) =>
  sent.filter((r) => r.method === 'GET' && r.path === '/api/v1/runs/r1/diff').length

describe('the review gate on the thread', () => {
  it('leaves the gate actions to the task layout strip: Session draws no review bar of its own', () => {
    stubFetch()
    renderWithProviders(<ThreadView run={run('review')} thread={reduceThread([])} />)
    expect(document.querySelector('[data-slot="thread-dock"]')?.getAttribute('data-decision-mode')).toBe('review')
    for (const slot of ['review-panel', 'review-banner', 'review-actions', 'review-accept']) {
      expect(document.querySelector(`[data-slot="${slot}"]`), slot).toBeNull()
    }
  })

  it('shows the working spinner only during a live running turn, not while monitoring', () => {
    stubFetch()
    const { rerenderWithProviders } = renderWithProviders(
      <ThreadView run={run('running')} thread={reduceThread([])} />,
    )
    const working = () => document.querySelector('[data-slot="working-indicator"]')
    expect(working()).not.toBeNull()
    expect(working()?.textContent).toContain('Working')
    expect(screen.getByRole('status', { name: 'Working' })).toBeTruthy()
    // The spinner is the only motion, and it stops under reduced motion.
    expect(working()?.querySelector('.shimmer')).toBeNull()
    const spinner = screen.getByRole('status', { name: 'Working' }).getAttribute('class')?.split(' ')
    expect(spinner).toContain('motion-safe:animate-spin')
    expect(spinner).not.toContain('animate-spin')

    rerenderWithProviders(<ThreadView run={run('running')} thread={reduceThread([])} />)
    expect(screen.getByRole('status', { name: 'Working' })).toBeTruthy()

    // waiting hands off to the dock's reply hint, queued to the placeholder, closed states to
    // the footer — none of them should keep the spinner up.
    for (const status of ['waiting', 'queued', 'done', 'review', 'failed'] as const) {
      rerenderWithProviders(<ThreadView run={run(status)} thread={reduceThread([])} />)
      expect(working(), `no spinner for ${status}`).toBeNull()
    }
  })

  it('renders the diff as per-file sections: path, ± counts, marked add/del lines', async () => {
    stubFetch()
    renderWithProviders(<ReviewPanel run={run('review')} />)

    await waitFor(() => {
      expect(document.querySelector('[data-slot="diff-file"]')).not.toBeNull()
    })
    expect(document.querySelector('[data-slot="diff-file-path"]')?.textContent).toBe('notes.md')
    // The summary line and the per-file counts agree with the hunk.
    expect(document.querySelector('[data-slot="run-diff"]')?.textContent).toContain('1 file changed')
    expect(document.querySelector('[data-slot="diff-file"]')?.textContent).toContain('+2')
    expect(document.querySelector('[data-slot="diff-file"]')?.textContent).toContain('−1')
    const body = document.querySelector('[data-slot="diff-file-body"]') as HTMLElement
    expect(body.querySelectorAll('[data-line="add"]')).toHaveLength(2)
    expect(body.querySelectorAll('[data-line="del"]')).toHaveLength(1)
  })

  it('exposes the complete file path and rename path in Review diff card headers (hearsay-tools/squawk#3525)', async () => {
    const longPath = 'packages/web/src/routes/task-thread/components/deeply/nested/very-long-review-header-file.tsx'
    const oldPath = 'packages/web/src/routes/task-thread/components/legacy/old-very-long-review-header-file.tsx'
    const longAndRenamedDiff = [
      `diff --git a/${longPath} b/${longPath}`,
      'index 1111111..2222222 100644',
      `--- a/${longPath}`,
      `+++ b/${longPath}`,
      '@@ -1,1 +1,2 @@',
      ' export {}',
      '+export const a = 1',
      `diff --git a/${oldPath} b/${longPath}.renamed`,
      'similarity index 100%',
      `rename from ${oldPath}`,
      `rename to ${longPath}.renamed`,
      '',
    ].join('\n')
    stubFetch({
      'GET /api/v1/runs/r1/diff': () => new Response(longAndRenamedDiff, { status: 200 }),
    })
    renderWithProviders(<ReviewPanel run={run('review')} />)

    await waitFor(() => {
      expect(document.querySelectorAll('[data-slot="diff-file-path"]')).toHaveLength(2)
    })
    const paths = Array.from(document.querySelectorAll<HTMLElement>('[data-slot="diff-file-path"]'))
    expect(paths[0]!.textContent).toBe(longPath)
    expect(paths[0]!.getAttribute('title')).toBe(longPath)
    expect(paths[0]!.className).toContain('wrap-anywhere')
    expect(paths[0]!.className).not.toContain('truncate')

    const renameLabel = `${oldPath} → ${longPath}.renamed`
    expect(paths[1]!.textContent).toBe(renameLabel)
    expect(paths[1]!.getAttribute('title')).toBe(renameLabel)
    expect(paths[1]!.className).toContain('wrap-anywhere')
    expect(paths[1]!.className).not.toContain('truncate')
  })

  it('a non-diff server answer ("(no worktree — …)") renders as its own words', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/diff': () =>
        new Response('(no worktree — this task ran directly in the repo working tree)', { status: 200 }),
    })
    renderWithProviders(<ReviewPanel run={run('review')} />)
    await waitFor(() => {
      expect(document.querySelector('[data-slot="run-diff-empty"]')?.textContent).toContain(
        'no worktree',
      )
    })
  })

  it('refetches the diff on every re-entry into review (legacy parity)', async () => {
    const sent = stubFetch()
    const { rerenderWithProviders } = renderWithProviders(
      <ThreadView run={run('review')} thread={reduceThread([])} />,
    )
    await waitFor(() => expect(document.querySelector('[data-slot="diff-file"]')).not.toBeNull())
    const afterFirstEntry = diffFetches(sent)
    expect(afterFirstEntry).toBeGreaterThanOrEqual(1)

    // Send-back path: the run leaves review (panel unmounts), works, and gates again.
    rerenderWithProviders(<ThreadView run={run('waiting')} thread={reduceThread([])} />)
    expect(document.querySelector('[data-slot="review-panel"]')).toBeNull()
    rerenderWithProviders(<ThreadView run={run('review')} thread={reduceThread([])} />)

    // Re-entry must hit the server again — never show the pre-send-back diff from cache.
    await waitFor(() => expect(diffFetches(sent)).toBeGreaterThan(afterFirstEntry))
  })

  it('↩ Send back delivers the notes as legacy continue semantics and folds the cleared box', async () => {
    const sent = stubFetch()
    renderWithProviders(<ReviewPanel run={run('review')} />)

    const { notes, sendBack } = await openNotes()
    expect(sendBack.textContent).toBe('Send back with notes')
    fireEvent.change(notes, { target: { value: 'fix the port handling' } })
    fireEvent.click(sendBack)

    await waitFor(() => {
      expect(sent.find((r) => r.method === 'POST' && r.path === '/api/v1/runs/r1/continue')).toMatchObject({
        body: { text: 'Review feedback:\nfix the port handling' },
      })
    })
    await waitFor(() => expect(screen.queryByLabelText('Notes for the agent')).toBeNull())
  })

  it('Send back that settles after navigation refreshes the project it started in', async () => {
    stubFetch()
    const base = globalThis.fetch
    let release!: () => void
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => String(input).endsWith('/continue')
      ? new Promise<Response>(resolve => { release = () => resolve(base(input, init)) })
      : base(input, init))
    const { client } = renderWithProviders(<ReviewPanel run={run('review')} />)
    client.setQueryData(['default', 'runs', 'list'], [])
    const { notes, sendBack } = await openNotes()
    fireEvent.change(notes, { target: { value: 'again' } })
    fireEvent.click(sendBack)
    await waitFor(() => expect(release).toBeDefined())
    setApiScope('next')
    try {
      await act(async () => release())
      await waitFor(() => expect(client.getQueryState(['default', 'runs', 'list'])?.isInvalidated).toBe(true))
    } finally {
      setApiScope(null)
    }
  })

  it('⌘↵ in the notes box submits; plain Enter stays a newline', async () => {
    const sent = stubFetch()
    renderWithProviders(<ReviewPanel run={run('review')} />)

    const { notes } = await openNotes()
    fireEvent.change(notes, { target: { value: 'more tests' } })
    fireEvent.keyDown(notes, { key: 'Enter' })
    expect(sent.filter((r) => r.path === '/api/v1/runs/r1/continue')).toHaveLength(0)

    fireEvent.keyDown(notes, { key: 'Enter', metaKey: true })
    await waitFor(() => {
      expect(sent.filter((r) => r.method === 'POST' && r.path === '/api/v1/runs/r1/continue')).toHaveLength(1)
    })
  })

  it('provider loss disables Send back, keeps the notes folded and blocks a forced click', async () => {
    const sent = stubFetch({
      'GET /api/v1/providers/status': () =>
        jsonResponse({
          providers: [
            { provider: 'claude', status: 'disconnected', enabled: true },
            { provider: 'codex', status: 'unknown', enabled: true },
            { provider: 'opencode', status: 'not-installed', enabled: true },
          ],
        }),
    })
    renderWithProviders(<ReviewPanel run={run('review', { runner: 'claude' })} />)

    const sendBack = screen.getByRole<HTMLButtonElement>('button', { name: /Send back/ })
    await waitFor(() => expect(sendBack.disabled).toBe(true))
    expect(await screen.findByRole('link', { name: 'Configure providers' })).toBeTruthy()
    expect(screen.queryByLabelText('Notes for the agent')).toBeNull()

    // React drops a click on a disabled button even with the attribute stripped, so the notes
    // box (and with it the ⌘↵ path) never opens while no provider can continue the session.
    sendBack.removeAttribute('disabled')
    fireEvent.click(sendBack)
    await act(() => Promise.resolve())
    expect(screen.queryByLabelText('Notes for the agent')).toBeNull()
    expect(sent.filter((request) => request.path === '/api/v1/runs/r1/continue')).toHaveLength(0)
  })

  it('Send back explicitly selects a connected fallback for a disconnected run provider', async () => {
    const sent = stubFetch({
      'GET /api/v1/providers/status': () =>
        jsonResponse({
          providers: [
            { provider: 'claude', status: 'disconnected', enabled: true },
            { provider: 'codex', status: 'connected', enabled: true },
            { provider: 'opencode', status: 'not-installed', enabled: true },
          ],
        }),
    })
    renderWithProviders(<ReviewPanel run={run('review', { runner: 'claude' })} />)

    const { notes, sendBack } = await openNotes()
    fireEvent.change(notes, { target: { value: 'use the available provider' } })
    fireEvent.click(sendBack)

    await waitFor(() =>
      expect(sent.find((request) => request.path === '/api/v1/runs/r1/continue')?.body).toEqual({
        text: 'Review feedback:\nuse the available provider',
        runner: 'codex',
        expectedResult: 'none',
      }),
    )
  })

  it('the notes box stays folded until Send back unfolds and focuses it', async () => {
    const sent = stubFetch()
    renderWithProviders(<ReviewPanel run={run('review')} />)

    expect(screen.queryByLabelText('Notes for the agent')).toBeNull()
    const sendBack = screen.getByRole<HTMLButtonElement>('button', { name: /Send back/ })
    expect(sendBack.getAttribute('aria-expanded')).toBe('false')
    const { notes } = await openNotes()
    expect(sendBack.getAttribute('aria-expanded')).toBe('true')
    expect(sendBack.getAttribute('aria-controls')).toBe(notes.id)
    await waitFor(() => expect(document.activeElement).toBe(notes))
    expect(sent.filter((r) => r.method === 'POST')).toHaveLength(0)
    expect(document.querySelector('[data-slot="toast"]')).toBeNull()
  })

  it('empty notes: no POST, persistent inline error linked via aria-invalid/aria-describedby, focus back on the box, clears on non-empty input', async () => {
    const sent = stubFetch()
    renderWithProviders(<ReviewPanel run={run('review')} />)

    const { notes, sendBack } = await openNotes()
    expect(notes.getAttribute('aria-invalid')).toBeNull()
    expect(notes.getAttribute('aria-describedby')).toBeNull()
    expect(document.querySelector('[data-slot="review-notes-error"]')).toBeNull()

    notes.blur()
    fireEvent.click(sendBack)
    expect(sent.filter((r) => r.method === 'POST')).toHaveLength(0)
    expect(document.querySelector('[data-slot="toast"]')).toBeNull()
    expect(document.activeElement).toBe(notes)

    const errorEl = document.querySelector('[data-slot="review-notes-error"]')
    expect(errorEl?.textContent).toBe('Write what to change first.')
    expect(errorEl?.getAttribute('role')).toBe('alert')
    expect(errorEl?.id).toBe('review-notes-error')
    expect(notes.getAttribute('aria-invalid')).toBe('true')
    expect(notes.getAttribute('aria-describedby')).toBe('review-notes-error')

    // Whitespace-only input keeps the validation error visible.
    fireEvent.change(notes, { target: { value: '   ' } })
    expect(document.querySelector('[data-slot="review-notes-error"]')).not.toBeNull()
    expect(notes.getAttribute('aria-invalid')).toBe('true')

    // Typing non-empty text clears the inline validation error and ARIA links.
    fireEvent.change(notes, { target: { value: 'Fix the port handling' } })
    expect(document.querySelector('[data-slot="review-notes-error"]')).toBeNull()
    expect(notes.getAttribute('aria-invalid')).toBeNull()
    expect(notes.getAttribute('aria-describedby')).toBeNull()
  })

  it('⌘↵ on empty notes triggers the inline validation error without POSTing', async () => {
    const sent = stubFetch()
    renderWithProviders(<ReviewPanel run={run('review')} />)

    const { notes } = await openNotes()
    fireEvent.keyDown(notes, { key: 'Enter', metaKey: true })
    expect(sent.filter((r) => r.method === 'POST')).toHaveLength(0)
    expect(document.querySelector('[data-slot="review-notes-error"]')?.textContent).toBe('Write what to change first.')
    expect(notes.getAttribute('aria-invalid')).toBe('true')
    expect(notes.getAttribute('aria-describedby')).toBe('review-notes-error')
  })

  it('Draft PR success: POSTs /pr and the toast carries the returned URL', async () => {
    const sent = stubFetch({
      'POST /api/v1/runs/r1/pr': () => jsonResponse({ url: 'https://github.com/x/y/pull/7', dryRun: true }, 201),
    })
    renderWithProviders(<ReviewPanel run={run('review')} />)

    fireEvent.click(screen.getByRole('button', { name: /Draft PR/ }))
    await waitFor(() => {
      expect(document.querySelector('[data-slot="toast"]')?.textContent).toBe(
        'Draft PR created — https://github.com/x/y/pull/7',
      )
    })
    expect(sent.filter((r) => r.method === 'POST' && r.path === '/api/v1/runs/r1/pr')).toHaveLength(1)
  })

  it('Draft PR 409: the server message as a danger toast + the copyable manual merge line', async () => {
    stubFetch({
      'POST /api/v1/runs/r1/pr': () =>
        jsonResponse({ error: 'gh pr create failed: not logged in', manual: 'git merge cez/r1' }, 409),
    })
    renderWithProviders(<ReviewPanel run={run('review')} />)

    fireEvent.click(screen.getByRole('button', { name: /Draft PR/ }))
    await waitFor(() => {
      expect(document.querySelector('[data-slot="review-manual"]')?.textContent).toContain(
        'manual path: git merge cez/r1',
      )
    })
    const toastEl = document.querySelector('[data-slot="toast"]')
    expect(toastEl?.textContent).toBe('gh pr create failed: not logged in')
    expect(toastEl?.getAttribute('data-tone')).toBe('danger')
    // The button stays usable — the user may fix gh auth and retry.
    expect((screen.getByRole('button', { name: /Draft PR/ }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('an already-open PR replaces Draft PR with an Open PR #N link (no duplicate PRs)', () => {
    stubFetch()
    renderWithProviders(
      <ReviewPanel run={run('review', { pullRequestUrl: 'https://github.com/x/y/pull/9' })} />,
    )
    const link = document.querySelector('[data-slot="pr-link"]') as HTMLAnchorElement
    expect(link.href).toBe('https://github.com/x/y/pull/9')
    expect(link.textContent).toBe('Open PR #9')
    expect(screen.queryByRole('button', { name: /Draft PR/ })).toBeNull()
  })

  it('a created PR in pullRequests without the pullRequestUrl scalar still replaces Draft PR', () => {
    stubFetch()
    renderWithProviders(
      <ReviewPanel
        run={run('review', { pullRequests: [{ number: 41, url: 'https://github.com/x/y/pull/41', source: 'created' }] })}
      />,
    )
    const link = document.querySelector('[data-slot="pr-link"]') as HTMLAnchorElement
    expect(link.href).toBe('https://github.com/x/y/pull/41')
    expect(link.textContent).toBe('Open PR #41')
    expect(screen.queryByRole('button', { name: /Draft PR/ })).toBeNull()
  })

  it.each([
    ['a declared PR the task only reviews', [{ number: 7, url: 'https://github.com/x/y/pull/7', source: 'declared' as const }]],
    ['a created PR with a non-http URL', [{ number: 8, url: 'ftp://github.com/x/y/pull/8', source: 'created' as const }]],
    ['no linked PR', undefined],
  ])('keeps Draft PR visible and enabled with %s', (_label, pullRequests) => {
    stubFetch()
    renderWithProviders(<ReviewPanel run={run('review', pullRequests ? { pullRequests } : {})} />)
    expect(document.querySelector('[data-slot="pr-link"]')).toBeNull()
    expect((screen.getByRole('button', { name: /Draft PR/ }) as HTMLButtonElement).disabled).toBe(false)
  })

  it.each([undefined, 'Collect worker results.'])('hides Accept when Finish is not explicitly allowed: %s', finishBlocked => {
    stubFetch()
    renderWithProviders(<ReviewPanel run={run('review', { finishBlocked })} />)
    expect(screen.queryByRole('button', { name: /Accept/ })).toBeNull()
  })

  it('✓ Accept POSTs the one shared finish action (review-accept semantics)', async () => {
    const sent = stubFetch()
    renderWithProviders(<ReviewPanel run={run('review')} />)

    fireEvent.click(screen.getByRole('button', { name: /Accept/ }))
    await waitFor(() => {
      expect(sent.filter((r) => r.method === 'POST' && r.path === '/api/v1/runs/r1/finish')).toHaveLength(1)
    })
  })
})

describe('Send back notes across tab switches (hearsay-tools/squawk#4381)', () => {
  it('keeps the box open with the typed notes when the panel mounts again', async () => {
    stubFetch()
    const first = renderWithProviders(<ReviewPanel run={run('review')} />)
    const { notes } = await openNotes()
    fireEvent.change(notes, { target: { value: 'rename the flag' } })
    expect(hasUnsentInput()).toBe(true)
    // Session → Changes unmounts the panel; Changes → Session mounts a new one.
    // The notes outlive the panel, so a version reload on the Changes tab must still wait.
    first.unmount()
    expect(hasUnsentInput()).toBe(true)
    renderWithProviders(<ReviewPanel run={run('review')} />)
    const again = screen.getByLabelText<HTMLTextAreaElement>('Notes for the agent')
    expect(again.value).toBe('rename the flag')
    expect(screen.getByRole('button', { name: 'Send back with notes' }).getAttribute('aria-expanded')).toBe('true')
    expect(hasUnsentInput()).toBe(true)
  })

  it('holds a reload for the notes, and not the page: the task keeps them', async () => {
    const stop = trackTyping()
    stubFetch()
    renderWithProviders(<ReviewPanel run={run('review')} />)
    const { notes } = await openNotes()
    fireEvent.input(notes, { target: { value: 'rename the flag' } })
    expect([hasUnsentInput(), hasUnsavedPageInput()]).toEqual([true, false])
    stop()
  })

  it('another task starts with its own folded box', async () => {
    stubFetch()
    const first = renderWithProviders(<ReviewPanel run={run('review')} />)
    const { notes } = await openNotes()
    fireEvent.change(notes, { target: { value: 'for r1 only' } })
    first.unmount()
    renderWithProviders(<ReviewPanel run={run('review', { id: 'r2' })} />)
    expect(screen.queryByLabelText('Notes for the agent')).toBeNull()
  })

  it('Cancel folds the box and drops the notes', async () => {
    stubFetch()
    const first = renderWithProviders(<ReviewPanel run={run('review')} />)
    const { notes } = await openNotes()
    fireEvent.change(notes, { target: { value: 'never mind' } })
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByLabelText('Notes for the agent')).toBeNull()
    expect(hasUnsentInput()).toBe(false)
    first.unmount()
    renderWithProviders(<ReviewPanel run={run('review')} />)
    expect(screen.queryByLabelText('Notes for the agent')).toBeNull()
  })

  it('a successful Send back clears the kept draft', async () => {
    stubFetch()
    const first = renderWithProviders(<ReviewPanel run={run('review')} />)
    const { notes, sendBack } = await openNotes()
    fireEvent.change(notes, { target: { value: 'fix it' } })
    fireEvent.click(sendBack)
    await waitFor(() => expect(screen.queryByLabelText('Notes for the agent')).toBeNull())
    first.unmount()
    renderWithProviders(<ReviewPanel run={run('review')} />)
    expect(screen.queryByLabelText('Notes for the agent')).toBeNull()
  })

  it('notes typed while Send back is pending stay after it succeeds', async () => {
    let answer: (response: Response) => void = () => {}
    stubFetch({
      'POST /api/v1/runs/r1/continue': (() => new Promise<Response>((resolve) => { answer = resolve })) as unknown as () => Response,
    })
    renderWithProviders(<ReviewPanel run={run('review')} />)
    const { notes, sendBack } = await openNotes()
    fireEvent.change(notes, { target: { value: 'first round' } })
    fireEvent.click(sendBack)
    await waitFor(() => expect(sendBack.disabled).toBe(true))
    fireEvent.change(notes, { target: { value: 'second round' } })
    answer(jsonResponse({ ok: true }))
    await waitFor(() => expect(sendBack.disabled).toBe(false))
    expect(screen.getByLabelText<HTMLTextAreaElement>('Notes for the agent').value).toBe('second round')
  })

  it('Accept clears the kept draft', async () => {
    stubFetch()
    renderWithProviders(<ReviewPanel run={run('review')} />)
    const { notes } = await openNotes()
    fireEvent.change(notes, { target: { value: 'unused' } })
    fireEvent.click(screen.getByRole('button', { name: /Accept/ }))
    await waitFor(() => expect(screen.queryByLabelText('Notes for the agent')).toBeNull())
  })
})

describe('the accept celebration', () => {
  it('review → done shows the one-shot twinkle overlay and clears it after ~1.5s', () => {
    vi.useFakeTimers()
    stubFetch()
    const { rerenderWithProviders } = renderWithProviders(<AcceptCelebration status="review" />)
    expect(document.querySelector('[data-slot="accept-celebration"]')).toBeNull()

    rerenderWithProviders(<AcceptCelebration status="done" />)
    const overlay = document.querySelector('[data-slot="accept-celebration"]')
    expect(overlay).not.toBeNull()
    expect(overlay?.getAttribute('aria-hidden')).toBe('true')

    act(() => vi.advanceTimersByTime(1600))
    expect(document.querySelector('[data-slot="accept-celebration"]')).toBeNull()
  })

  it('does NOT celebrate transitions that are not review → done', () => {
    stubFetch()
    const { rerenderWithProviders } = renderWithProviders(<AcceptCelebration status="waiting" />)
    rerenderWithProviders(<AcceptCelebration status="done" />)
    expect(document.querySelector('[data-slot="accept-celebration"]')).toBeNull()
  })

  it('prefers-reduced-motion: reduce → no overlay at all', () => {
    stubFetch()
    vi.stubGlobal(
      'matchMedia',
      vi.fn((query: string) => ({ matches: query === '(prefers-reduced-motion: reduce)' })),
    )
    const { rerenderWithProviders } = renderWithProviders(<AcceptCelebration status="review" />)
    rerenderWithProviders(<AcceptCelebration status="done" />)
    expect(document.querySelector('[data-slot="accept-celebration"]')).toBeNull()
  })
})

/** Send back unfolds the notes box first; it is not in the DOM until then. */
async function openNotes(): Promise<{ notes: HTMLTextAreaElement; sendBack: HTMLButtonElement }> {
  const sendBack = screen.getByRole<HTMLButtonElement>('button', { name: /Send back/ })
  await waitFor(() => expect(sendBack.disabled).toBe(false))
  fireEvent.click(sendBack)
  const notes = screen.getByLabelText<HTMLTextAreaElement>('Notes for the agent')
  return { notes, sendBack }
}

it('keeps review actions in the banner before the diff', async () => {
  stubFetch()
  renderWithProviders(<ReviewPanel run={run('review')} />)
  const banner = document.querySelector('[data-slot="review-banner"]')!
  expect(banner.querySelector('[data-slot="review-accept"]')).not.toBeNull()
  expect(banner.querySelector('[data-slot="review-send-back"]')).not.toBeNull()
  expect(banner.querySelector('[data-slot="review-draft-pr"]')).not.toBeNull()
})
