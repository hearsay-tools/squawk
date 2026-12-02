import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import type { TaskResult } from '@open-mercato/cezar-api-client'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'

import { RunDiff } from './run-diff'

const FIXED_NOW = Date.parse('2026-12-01T10:15:00.000Z')
const OBSERVED_AT = '2026-12-01T10:10:00.000Z'
const HEAD_SHA = '1234567890abcdef1234567890abcdef12345678'

const PATCH = [
  'diff --git a/notes.md b/notes.md',
  'index 1111111..2222222 100644',
  '--- a/notes.md',
  '+++ b/notes.md',
  '@@ -1,2 +1,3 @@',
  ' # notes',
  '-old line',
  '+new line',
  '+extra line',
  '',
].join('\n')

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function storedResult(overrides: Partial<TaskResult> = {}): TaskResult {
  return {
    taskId: 'r1',
    revision: 0,
    observedAt: OBSERVED_AT,
    source: 'stored',
    status: RUN_STATUS.review,
    outcome: 'review-ready',
    lastExecutionOutcome: 'review-ready',
    settled: true,
    partial: false,
    workspace: { kind: 'owned', state: 'deleted', branch: 'cez/r1' },
    summary: { state: 'unavailable', reason: 'no-assistant-output' },
    head: { state: 'deleted', reason: 'missing', sha: HEAD_SHA },
    diff: { state: 'available', truncated: false, bytes: PATCH.length, patch: PATCH, patchTruncated: false },
    artifacts: { state: 'available', items: [], truncated: false },
    ...overrides,
  }
}

function stubFetch(routes: Record<string, () => Response>): string[] {
  const paths: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input)
      paths.push(path)
      const handler = routes[path]
      if (handler) return handler()
      return jsonResponse({ error: 'not found' }, 404)
    }),
  )
  return paths
}

function renderRunDiff(props: { runId?: string; projectId?: string; resultVersion?: string | number } = {}) {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <RunDiff runId={props.runId ?? 'r1'} projectId={props.projectId} resultVersion={props.resultVersion} />
    </QueryClientProvider>,
  )
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: FIXED_NOW })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('RunDiff', () => {
  it('renders live diff directly without requesting /result when the worktree exists', async () => {
    const paths = stubFetch({
      '/api/v1/runs/r1/diff': () => new Response(PATCH, { status: 200 }),
    })
    renderRunDiff()

    await waitFor(() => expect(document.querySelector('[data-slot="diff-file"]')).not.toBeNull())
    expect(document.querySelector('[data-slot="stored-diff-note"]')).toBeNull()
    expect(document.querySelector('[data-slot="diff-file-path"]')?.textContent).toBe('notes.md')
    expect(paths.some((p) => p.includes('/result'))).toBe(false)
  })

  it('falls back to stored diff with snapshot banner when /diff returns the missing-worktree text', async () => {
    const paths = stubFetch({
      '/api/v1/runs/r1/diff': () =>
        new Response('(no worktree — this task ran directly in the repo working tree)', { status: 200 }),
      '/api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () => jsonResponse(storedResult()),
    })
    renderRunDiff()

    await waitFor(() => expect(document.querySelector('[data-slot="diff-file"]')).not.toBeNull())
    const banner = document.querySelector('[data-slot="stored-diff-note"]')
    expect(banner).not.toBeNull()
    expect(banner?.textContent).toContain('Stored snapshot')
    expect(banner?.querySelector('[data-slot="stored-diff-summary"]')?.textContent).toBe(
      'Worktree removed — read-only diff captured 5m ago.',
    )
    expect(banner?.querySelector('time')?.getAttribute('dateTime')).toBe(OBSERVED_AT)
    expect(banner?.querySelector('time')?.textContent).toBe('5m ago')
    expect(banner?.querySelector('[data-slot="sha"]')?.textContent).toBe('HEAD 12345678')
    expect(banner?.querySelector('[data-slot="stored-diff-truncated"]')).toBeNull()
    expect(document.querySelector('[data-slot="run-diff"]')?.textContent).toContain('1 file changed')
    expect(paths).toContain('/api/v1/runs/r1/result?includeDiff=1&maxChars=200000')
  })

  it('falls back to stored diff with truncation notice when /diff fails with 409', async () => {
    stubFetch({
      '/api/v1/runs/r1/diff': () => jsonResponse({ error: 'worktree missing' }, 409),
      '/api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () =>
        jsonResponse(storedResult({
          diff: { state: 'available', truncated: true, bytes: PATCH.length, patch: PATCH, patchTruncated: false },
        })),
    })
    renderRunDiff()

    await waitFor(() => expect(document.querySelector('[data-slot="stored-diff-truncated"]')).not.toBeNull())
    expect(document.querySelector('[data-slot="diff-file-path"]')?.textContent).toBe('notes.md')
    expect(document.querySelector('[data-slot="stored-diff-note"]')?.textContent).toContain('Truncated')
  })

  it('shows empty stored snapshot message with banner when stored patch is empty', async () => {
    stubFetch({
      '/api/v1/runs/r1/diff': () =>
        new Response('(no worktree — this task ran directly in the repo working tree)', { status: 200 }),
      '/api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () =>
        jsonResponse(storedResult({
          diff: { state: 'available', truncated: false, bytes: 0, patch: '', patchTruncated: false },
        })),
    })
    renderRunDiff()

    await waitFor(() => expect(document.querySelector('[data-slot="stored-diff-note"]')).not.toBeNull())
    expect(document.querySelector('[data-slot="run-diff-empty"]')?.textContent).toBe(
      'No changes recorded in stored snapshot',
    )
  })

  it('preserves the original missing-worktree message or error when no stored diff is available', async () => {
    stubFetch({
      '/api/v1/runs/r1/diff': () =>
        new Response('(no worktree — this task ran directly in the repo working tree)', { status: 200 }),
      '/api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () =>
        jsonResponse(storedResult({ diff: { state: 'unavailable', reason: 'unsupported' } })),
    })
    const first = renderRunDiff()
    await waitFor(() =>
      expect(document.querySelector('[data-slot="run-diff-empty"]')?.textContent).toContain('no worktree'),
    )
    expect(document.querySelector('[data-slot="stored-diff-note"]')).toBeNull()
    first.unmount()

    stubFetch({
      '/api/v1/runs/r1/diff': () => jsonResponse({ error: 'git diff failed' }, 409),
      '/api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () =>
        jsonResponse(storedResult({ diff: { state: 'deleted', reason: 'missing' } })),
    })
    renderRunDiff()
    await waitFor(() => expect(document.body.textContent).toContain('git diff failed'))
    expect(document.querySelector('[data-slot="stored-diff-note"]')).toBeNull()
  })

  it('forwards explicit projectId to the stored result query', async () => {
    const paths = stubFetch({
      '/api/v1/p/proj-2/runs/r1/diff': () =>
        new Response('(no worktree — this task ran directly in the repo working tree)', { status: 200 }),
      '/api/v1/p/proj-2/runs/r1/result?includeDiff=1&maxChars=200000': () => jsonResponse(storedResult()),
    })
    renderRunDiff({ projectId: 'proj-2' })

    await waitFor(() => expect(document.querySelector('[data-slot="diff-file"]')).not.toBeNull())
    expect(paths).toContain('/api/v1/p/proj-2/runs/r1/result?includeDiff=1&maxChars=200000')
  })

  it.each([
    { label: 'live source with available workspace', overrides: { source: 'live' as const, workspace: { kind: 'owned' as const, state: 'available' as const, branch: 'cez/r1' } } },
    { label: 'stored source with unavailable workspace', overrides: { source: 'stored' as const, workspace: { kind: 'owned' as const, state: 'unavailable' as const, branch: 'cez/r1' } } },
  ])('uses neutral banner wording for $label instead of claiming worktree removal', async ({ overrides }) => {
    stubFetch({
      '/api/v1/runs/r1/diff': () => jsonResponse({ error: 'temporary git error' }, 500),
      '/api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () => jsonResponse(storedResult(overrides)),
    })
    renderRunDiff()

    await waitFor(() => expect(document.querySelector('[data-slot="stored-diff-note"]')).not.toBeNull())
    const summary = document.querySelector('[data-slot="stored-diff-summary"]')?.textContent
    expect(summary).toBe('Read-only diff captured 5m ago.')
    expect(summary).not.toContain('Worktree removed')
  })

  it('refetches stored diff when resultVersion changes on a mounted RunDiff', async () => {
    const rev1Patch = 'diff --git a/v1.ts b/v1.ts\n--- /dev/null\n+++ b/v1.ts\n@@ -0,0 +1 @@\n+first\n'
    const rev2Patch = 'diff --git a/v2.ts b/v2.ts\n--- /dev/null\n+++ b/v2.ts\n@@ -0,0 +1 @@\n+second\n'
    let activePatch = rev1Patch
    stubFetch({
      '/api/v1/runs/r1/diff': () =>
        new Response('(no worktree — this task ran directly in the repo working tree)', { status: 200 }),
      '/api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () =>
        jsonResponse(storedResult({
          diff: { state: 'available', truncated: false, bytes: activePatch.length, patch: activePatch, patchTruncated: false },
        })),
    })
    const client = createQueryClient()
    const view = render(
      <QueryClientProvider client={client}>
        <RunDiff runId="r1" resultVersion="0::" />
      </QueryClientProvider>,
    )

    await waitFor(() => expect(document.querySelector('[data-slot="diff-file-path"]')?.textContent).toBe('v1.ts'))
    activePatch = rev2Patch
    view.rerender(
      <QueryClientProvider client={client}>
        <RunDiff runId="r1" resultVersion="1:snap-2:" />
      </QueryClientProvider>,
    )
    await waitFor(() => expect(document.querySelector('[data-slot="diff-file-path"]')?.textContent).toBe('v2.ts'))
  })
})
