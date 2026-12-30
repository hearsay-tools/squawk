import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { queryKeys } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import type { ApiRun, ChangesPayload, RunCommitsResponse } from '@open-mercato/cezar-api-client'

import { resetSelectedFiles, selectedFile, setSelectedFile } from './selected-file'
import { TaskCommitsRoute } from './task-commits'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  resetSelectedFiles()
})

const RUN: ApiRun = {
  id: 'r1',
  title: 'Do the thing',
  workflow: 'quick-task',
  task: 'Do the thing.',
  status: RUN_STATUS.review,
  createdAt: '2026-07-15T08:00:00.000Z',
  tokensUsed: 0,
  archived: false,
  worktreePath: '/tmp/wt/r1',
  branch: 'cez/abc12345',
  steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0, sessionId: 's-1' }],
}

const COMMITS: RunCommitsResponse = {
  commits: [
    { sha: 'a'.repeat(40), subject: 'Add the notes', author: 'Agent', when: '2 hours ago' },
    { sha: 'b'.repeat(40), subject: 'Start the task', author: 'Agent', when: '3 hours ago' },
  ],
}

const CHANGES: ChangesPayload = {
  files: [{ path: 'notes.md', status: 'added', adds: 1, dels: 0, binary: false, patch: '' }],
  stat: { adds: 1, dels: 0, files: 1 },
}

const COMMIT_DETAIL = {
  sha: 'a'.repeat(40),
  subject: 'Add the notes',
  author: 'Agent',
  when: '2 hours ago',
  stat: { adds: 3, dels: 1, files: 1 },
  files: [
    {
      path: 'notes.md',
      status: 'added',
      adds: 3,
      dels: 1,
      binary: false,
      patch: 'diff --git a/notes.md b/notes.md\n--- /dev/null\n+++ b/notes.md\n@@ -0,0 +1,2 @@\n+hello\n+world\n',
    },
  ],
}

const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

function renderCommits(run: ApiRun, commits: RunCommitsResponse, entry = '/tasks/r1/commits', overrides: Record<string, () => Response> = {}) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    const path = String(input).replace('?archived=recent', '')
    const override = overrides[path]
    if (override) return override()
    if (path === '/api/v1/runs/r1') return json(run)
    if (path === '/api/v1/runs/r1/commits') return json(commits)
    if (path === `/api/v1/runs/r1/commit/${'a'.repeat(40)}`) return json(COMMIT_DETAIL)
    if (path === `/api/v1/runs/r1/commit/${'b'.repeat(40)}`) {
      return json({ ...COMMIT_DETAIL, sha: 'b'.repeat(40), subject: 'Start the task', stat: { adds: 7, dels: 0, files: 1 } })
    }
    if (path === '/api/v1/runs/r1/changes') return json(CHANGES)
    if (path === '/api/v1/run-summaries') return json([])
    return json({})
  }))
  const client = createQueryClient()
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/tasks/:id/commits" element={<TaskCommitsRoute />} />
          <Route path="/tasks/:id/commits/:sha" element={<TaskCommitsRoute />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return client
}

describe('a new read that fails after the tab showed its list', () => {
  const LIST = '/api/v1/runs/r1/commits'
  const DETAIL = '/api/v1/runs/r1'
  const answer = (status: number, error: string) => () => new Response(JSON.stringify({ error }), { status, headers: { 'content-type': 'application/json' } })
  const OUTAGES = [
    ['a server error', answer(500, 'broken')],
    ['no answer', () => { throw new TypeError('Failed to fetch') }],
  ] as const
  const list = () => screen.queryByRole('heading', { name: '2 commits in this task' })

  async function open(entry?: string) {
    const overrides: Record<string, () => Response> = {}
    const client = renderCommits(RUN, COMMITS, entry, overrides)
    await waitFor(() => expect(list()).toBeTruthy())
    /** Read `key` again until its query settles with `status`, then let the page render it. */
    const read = async (key: readonly unknown[], status: 'error' | 'success') => {
      await act(async () => { await client.invalidateQueries({ queryKey: key, exact: true }) })
      await waitFor(() => expect(client.getQueryState(key)).toMatchObject({ status, fetchStatus: 'idle' }), { timeout: 4_000 })
      await act(async () => {})
    }
    return { overrides, read }
  }

  it.each(OUTAGES)('keeps the list after %s', async (_, outage) => {
    const { overrides, read } = await open()
    overrides[LIST] = outage
    await read(queryKeys.runs.commits('r1'), 'error')
    expect(list()).toBeTruthy()
    expect(screen.queryByText('Could not load the commits')).toBeNull()
  })

  it('keeps the list beside a named commit', async () => {
    const { overrides, read } = await open(`/tasks/r1/commits/${'b'.repeat(40)}`)
    overrides[LIST] = answer(500, 'broken')
    await read(queryKeys.runs.commits('r1'), 'error')
    expect(list()).toBeTruthy()
    expect(document.querySelector('[data-slot="commit-back"]')).toBeNull()
  })

  it('keeps the tab when the task detail cannot be read again', async () => {
    const { overrides, read } = await open()
    overrides[DETAIL] = answer(500, 'broken')
    await read(queryKeys.runs.detail('r1'), 'error')
    expect(list()).toBeTruthy()
  })

  it('shows a refusal, keeps it through an outage, and shows the list after a good read', async () => {
    const { overrides, read } = await open()
    overrides[LIST] = answer(409, 'worktree reclaimed')
    await read(queryKeys.runs.commits('r1'), 'error')
    expect(screen.getByText('worktree reclaimed')).toBeTruthy()
    overrides[LIST] = answer(500, 'broken')
    await read(queryKeys.runs.commits('r1'), 'error')
    expect(screen.getByText('worktree reclaimed')).toBeTruthy()
    expect(list()).toBeNull()
    delete overrides[LIST]
    await read(queryKeys.runs.commits('r1'), 'success')
    expect(list()).toBeTruthy()
  })

  it.each([
    [500, 'Could not load the commits'],
    [409, 'No commits to show'],
  ])('still says so when the first read answers %i', async (status, title) => {
    renderCommits(RUN, COMMITS, undefined, { [LIST]: answer(status, 'the reason') })
    await waitFor(() => expect(screen.getByRole('heading', { name: title })).toBeTruthy())
    expect(screen.getByText('the reason')).toBeTruthy()
  })
})

describe('the Commits tab route', () => {
  it('lists the task commits, auto-selects the first commit with its diff and stats, and lists changed files', async () => {
    renderCommits(RUN, COMMITS)
    await waitFor(() => expect(screen.getByRole('heading', { name: '2 commits in this task' })).toBeTruthy())
    const links = [...document.querySelectorAll('[data-slot="task-commits"] a')].map((a) => a.getAttribute('href'))
    expect(links).toEqual([`/tasks/r1/commits/${'a'.repeat(40)}`, `/tasks/r1/commits/${'b'.repeat(40)}`])
    await waitFor(() => expect(document.querySelector('[data-slot="task-commit-preview"]')).not.toBeNull())
    await waitFor(() => expect(document.querySelector('[data-slot="task-commit-preview"] [data-slot="diff-file"]')).not.toBeNull())
    const previewText = document.querySelector('[data-slot="task-commit-preview"]')?.textContent ?? ''
    expect(previewText).toContain('2h·aaaaaaaa')
    expect(previewText).toContain('+3')
    expect(previewText).toContain('−1')
    // The file list is the selected commit's own, each row with its ± counts.
    await waitFor(() => expect(screen.getByRole('heading', { name: '1 file in aaaaaaaa' })).toBeTruthy())
    const fileRow = document.querySelector('[data-slot="task-commit-file"]')
    expect(fileRow?.textContent).toContain('notes.md')
    expect(fileRow?.querySelector('[data-slot="change-counts"]')?.textContent).toBe('+3 −1')
    expect(screen.getByRole('link', { name: 'All task changes ›' }).getAttribute('href')).toBe('/tasks/r1/changes')
    // Every commit row carries its ± stat, not only the selected one.
    const secondRow = document.querySelector(`[data-slot="task-commits"] a[href="/tasks/r1/commits/${'b'.repeat(40)}"]`)
    await waitFor(() => expect(secondRow?.textContent).toContain('+7'))
  })

  it('on desktop keeps the list beside the commit a deep link names, marking its row', async () => {
    renderCommits(RUN, COMMITS, `/tasks/r1/commits/${'b'.repeat(40)}`)
    await waitFor(() => expect(document.querySelector('[data-slot="task-commit-preview"]')?.getAttribute('data-sha')).toBe('b'.repeat(40)))
    await waitFor(() => expect(screen.getByRole('heading', { level: 3, name: 'Start the task' })).toBeTruthy())
    expect(screen.getByRole('heading', { name: '2 commits in this task' })).toBeTruthy()
    const selected = document.querySelector('[data-slot="task-commits"] [aria-current="true"]')
    expect(selected?.getAttribute('data-sha')).toBe('b'.repeat(40))
    expect(document.querySelector('[data-slot="commit-back"]')).toBeNull()
  })

  it.each([
    ['an empty list', () => json({ commits: [] })],
    ['a refused list', () => new Response(JSON.stringify({ error: 'no merge base' }), { status: 409, headers: { 'content-type': 'application/json' } })],
  ])('on desktop still opens a deep-linked commit when the task log is %s', async (_label, list) => {
    renderCommits(RUN, COMMITS, `/tasks/r1/commits/${'a'.repeat(40)}`, { '/api/v1/runs/r1/commits': list })
    await waitFor(() => expect(document.querySelector('[data-slot="task-commit"] [data-slot="commit-meta"]')).not.toBeNull())
    expect(document.querySelector('[data-slot="commit-back"]')?.getAttribute('href')).toBe('/tasks/r1/commits')
  })

  it('on a phone opens a deep-linked commit on its own page with a way back to the list', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
    // The phone run header watches its tab row with a ResizeObserver; jsdom has none.
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    renderCommits(RUN, COMMITS, `/tasks/r1/commits/${'b'.repeat(40)}`)
    await waitFor(() => expect(document.querySelector('[data-slot="task-commit"] [data-slot="commit-meta"]')).not.toBeNull())
    expect(document.querySelector('[data-slot="task-commits"]')).toBeNull()
    expect(document.querySelector('[data-slot="commit-back"]')?.getAttribute('href')).toBe('/tasks/r1/commits')
  })

  it('parks the diff file headers flush under the sticky run header, with no 16px sticky offset', async () => {
    renderCommits(RUN, COMMITS)
    await waitFor(() => expect(document.querySelector('[data-slot="task-commit-preview"] [data-slot="diff-file"]')).not.toBeNull())
    const classes: string[] = []
    for (let node = document.querySelector('[data-slot="task-commit-preview"] [data-slot="diff-file"]'); node; node = node.parentElement) classes.push(node.className)
    expect(classes.join(' ')).toContain('[--diff-sticky-top:var(--run-header-h,0px)]')
    expect(classes.join(' ')).not.toMatch(/\[--diff-sticky-top:1rem\]/)
  })

  // A usage-limit hold has no session, so the engine does not own it (`engineOwnsRun`): the tab
  // reads it like any parked run.
  it('lists the commits of a usage-limit hold', async () => {
    renderCommits({ ...RUN, status: RUN_STATUS.waiting, autoResumeAt: '2026-07-15T10:00:00.000Z' }, COMMITS)
    await waitFor(() => expect(screen.getByRole('heading', { name: '2 commits in this task' })).toBeTruthy())
  })

  it('says so when the task has not committed yet', async () => {
    renderCommits(RUN, { commits: [] })
    await waitFor(() => expect(screen.getByRole('heading', { name: 'No commits yet' })).toBeTruthy())
  })
})

describe('the task\'s selected file on the Commits tab', () => {
  const realScrollIntoView = HTMLElement.prototype.scrollIntoView
  afterEach(() => {
    HTMLElement.prototype.scrollIntoView = realScrollIntoView
  })

  const TWO_FILES = {
    ...COMMIT_DETAIL,
    stat: { adds: 4, dels: 1, files: 2 },
    files: [
      ...COMMIT_DETAIL.files,
      { path: 'src/x.ts', status: 'added', adds: 1, dels: 0, binary: false, patch: 'diff --git a/src/x.ts b/src/x.ts\n@@ -0,0 +1 @@\n+x\n' },
    ],
  }
  const withTwoFiles = { [`/api/v1/runs/r1/commit/${'a'.repeat(40)}`]: () => json(TWO_FILES) }

  /** The diff file cards scrolled into view, by path. */
  function scrolledFiles() {
    const scrollIntoView = vi.fn()
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    return () => scrollIntoView.mock.contexts
      .map((element) => (element as HTMLElement).dataset.path)
      .filter((path) => path !== undefined)
  }

  it('scrolls the selected commit to the task\'s selected file when the commit touches it', async () => {
    const scrolled = scrolledFiles()
    setSelectedFile('r1', 'src/x.ts')
    renderCommits(RUN, COMMITS, '/tasks/r1/commits', withTwoFiles)

    await waitFor(() => expect(scrolled()).toEqual(['src/x.ts']))
    expect(document.querySelector('[data-slot="task-commit-file"][aria-current="true"]')?.textContent).toContain('src/x.ts')
    // The name wraps only after its `/` (hearsay-tools/squawk#4665): one break point, at the separator.
    const label = document.querySelector('[data-slot="task-commit-file"][aria-current="true"] [data-slot="path-label"]')!
    expect(label.innerHTML).toBe('<span class="whitespace-nowrap">src/</span><wbr><span class="whitespace-nowrap">x.ts</span>')
  })

  it('stays at the top of a commit that does not touch the selected file', async () => {
    const scrolled = scrolledFiles()
    setSelectedFile('r1', 'elsewhere.ts')
    renderCommits(RUN, COMMITS, '/tasks/r1/commits', withTwoFiles)
    await waitFor(() => expect(document.querySelectorAll('[data-slot="task-commit-preview"] [data-slot="diff-file"]')).toHaveLength(2))

    expect(scrolled()).toEqual([])
  })

  it('makes a file picked in the commit the task\'s selected file', async () => {
    const scrolled = scrolledFiles()
    renderCommits(RUN, COMMITS, '/tasks/r1/commits', withTwoFiles)
    await waitFor(() => expect(document.querySelectorAll('[data-slot="task-commit-preview"] [data-slot="diff-file"]')).toHaveLength(2))

    fireEvent.click([...document.querySelectorAll('[data-slot="task-commit-file"]')].find((row) => row.textContent?.includes('src/x.ts'))!)

    expect(selectedFile('r1')).toBe('src/x.ts')
    expect(scrolled()).toEqual(['src/x.ts'])
  })
})

describe('the Commits tab on a phone (hearsay-tools/squawk#4852)', () => {
  const realScrollIntoView = HTMLElement.prototype.scrollIntoView
  beforeEach(() => {
    HTMLElement.prototype.scrollIntoView = vi.fn()
  })
  afterEach(() => {
    HTMLElement.prototype.scrollIntoView = realScrollIntoView
  })

  /** The disclosure bar and the list it folds, which shows below md only while it is open. */
  function disclosure() {
    const bar = document.querySelector<HTMLButtonElement>('[data-slot="task-commits-toggle"]')!
    const body = document.getElementById(bar.getAttribute('aria-controls')!)!
    return { bar, open: bar.getAttribute('aria-expanded') === 'true' && body.dataset.state === 'open' }
  }

  it('folds the list into a closed bar that names the open commit, opens on tap and closes on another commit', async () => {
    renderCommits(RUN, COMMITS)
    await waitFor(() => expect(document.querySelector('[data-slot="task-commit-preview"] [data-slot="diff-file"]')).not.toBeNull())
    expect(disclosure().open).toBe(false)
    expect(disclosure().bar.textContent).toContain('Commits (2)')
    expect(document.querySelector('[data-slot="task-commits-toggle-detail"]')?.textContent).toBe('Add the notes')

    fireEvent.click(disclosure().bar)
    expect(disclosure().open).toBe(true)

    fireEvent.click(document.querySelector(`[data-slot="task-commits"] a[href="/tasks/r1/commits/${'b'.repeat(40)}"]`)!)
    await waitFor(() => expect(document.querySelector('[data-slot="task-commits-toggle-detail"]')?.textContent).toBe('Start the task'))
    expect(disclosure().open).toBe(false)
  })

  it('starts closed in phone mode on the bare Commits route', async () => {
    vi.stubGlobal('matchMedia', vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })))
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
    renderCommits(RUN, COMMITS)
    await waitFor(() => expect(document.querySelector('[data-slot="task-commit-preview"]')).not.toBeNull())
    expect(disclosure().open).toBe(false)
    expect(document.querySelector('[data-slot="task-commits-toggle-detail"]')?.textContent).toBe('Add the notes')
  })

  it('closes the list when a file of the commit is picked', async () => {
    renderCommits(RUN, COMMITS)
    await waitFor(() => expect(document.querySelector('[data-slot="task-commit-file"]')).not.toBeNull())
    fireEvent.click(disclosure().bar)
    expect(disclosure().open).toBe(true)

    fireEvent.click(document.querySelector('[data-slot="task-commit-file"]')!)
    expect(disclosure().open).toBe(false)
  })
})
