import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider, type QueryKey } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { initHostContext, resetHostContextForTests } from '@/lib/host-context'
import { getHostConnectionSnapshot, resetHostConnectionForTests } from '@/api/host-connection'
import { setApiTransport } from '@/api/transport'
import * as live from '@/api/live-coordinator'
import { getRunChanges } from '@/api/client'
import { createQueryClient } from '@/api/query-client'
import { queryKeys } from '@/api/queries'
import type { ApiRun, ChangesPayload, HealthResponse, ProjectsResponse, RepoResponse, TaskResult } from '@open-mercato/cezar-api-client'
import { ProjectScopeProvider } from '@/api/project-scope-context'
import { makeProject } from '@/test/multi-host.testkit'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import type { GitActionBar } from '@/lib/git-actions'

import { TaskPreviewLayout } from '../task-thread/preview/task-preview-layout'
import { resetReviewNotesDrafts, reviewNotesDraft } from '../task-thread/review-notes-drafts'
import { GitToolbar } from './git-toolbar'
import { resetSelectedFiles, selectedFile, setSelectedFile } from './selected-file'
import { ChangesPane, ChangesView, TaskChangesRoute } from './task-changes'

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  vi.unstubAllGlobals()
  resetSelectedFiles()
})

// ---- fixtures --------------------------------------------------------------------------------

const RUN: ApiRun = {
  id: 'r1',
  title: 'do the thing plz',
  titleSummary: 'Do the thing',
  workflow: 'quick-task',
  task: 'Summarize what this project does.',
  status: RUN_STATUS.review,
  createdAt: '2026-07-15T08:00:00.000Z',
  tokensUsed: 0,
  archived: false,
  worktreePath: '/tmp/wt/r1',
  branch: 'cez/abc12345',
  baseBranch: 'main',
  steps: [
    { id: 'task', name: 'Do the task', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0, sessionId: 's-1' },
  ],
}

/** Past its review gate: no review strip, so the toolbar holds Draft PR (hearsay-tools/squawk#4665). */
const PARKED: ApiRun = { ...RUN, status: RUN_STATUS.done }
const parkedRun = { 'GET /api/v1/runs/r1': () => jsonResponse(PARKED) }

const HEALTH: HealthResponse = {
  version: '0.0.0-test',
  projects: [],
  bootProject: 'default',
  plugins: { loaded: [], failed: [] },
  repoRoot: '/repo',
  repo: { root: '/repo', branch: 'main', remote: 'git@github.com:acme/demo.git' },
  checks: [],
  defaultRunner: 'claude',
  forge: { kind: 'github', available: true },
  capabilities: { localHandoff: true, settingsAdmin: true, remoteSettingsAdmin: false, tokenMetrics: true, tokenUsageMetrics: true, costMetrics: true, automations: false, preview: false },
}

/** The registry: the boot project (`default`) and its remote both on GitHub. */
const PROJECTS: ProjectsResponse = {
  projects: [makeProject('default', 'demo', { forge: 'github' })],
  bootProject: 'default',
  projectsDir: '/work',
}

/** The PROJECT-scoped `/repo` answer. The remote that gates Push is read from here rather than
 *  from `health.repo`, which describes the boot folder only (#791). */
const REPO: RepoResponse = {
  info: { root: '/repo', branch: 'main', remote: 'git@github.com:acme/demo.git' },
  status: [],
  log: [],
  branches: ['main'],
  baseBranch: null,
  tracking: null,
}

const CHANGES: ChangesPayload = {
  files: [
    {
      path: 'notes.md',
      status: 'added',
      adds: 2,
      dels: 0,
      binary: false,
      patch: 'diff --git a/notes.md b/notes.md\n--- /dev/null\n+++ b/notes.md\n@@ -0,0 +1,2 @@\n+one\n+two\n',
    },
    {
      path: 'src/util/a.ts',
      status: 'modified',
      adds: 3,
      dels: 1,
      binary: false,
      patch:
        'diff --git a/src/util/a.ts b/src/util/a.ts\n--- a/src/util/a.ts\n+++ b/src/util/a.ts\n@@ -1,2 +1,4 @@\n context\n-gone\n+one\n+two\n+three\n',
    },
  ],
  stat: { adds: 5, dels: 1, files: 2 },
}

interface SentRequest {
  path: string
  method: string
  body: unknown
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Fetch stub in the house style (review-panel.test.tsx): records requests, serves the run,
 *  health and changes fixtures, and lets a test override specific `METHOD path` keys. */
function stubFetch(overrides: Record<string, () => Response> = {}): SentRequest[] {
  const sent: SentRequest[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      // A scoped request (`/api/v1/p/<id>/…`) answers like the boot project's.
      const path = String(input).replace('?archived=recent', '').replace(/^\/api\/v1\/p\/[^/]+\//, '/api/v1/')
      const method = init.method ?? 'GET'
      sent.push({ path, method, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
      const override = overrides[`${method} ${path}`]
      if (override) return override()
      if (method === 'GET' && path === '/api/v1/runs/r1') return jsonResponse(RUN)
      if (method === 'GET' && path === '/api/v1/runs/r1/changes') return jsonResponse(CHANGES)
      if (method === 'GET' && path === '/api/v1/health') return jsonResponse(HEALTH)
      if (method === 'GET' && path === '/api/v1/repo') return jsonResponse(REPO)
      if (method === 'GET' && path === '/api/v1/projects') return jsonResponse(PROJECTS)
      if (method === 'GET' && path === '/api/v1/run-summaries') return jsonResponse([])
      return jsonResponse({})
    }),
  )
  return sent
}

function renderChangesRoute(prefix = '') {
  const client = createQueryClient()
  client.setQueryDefaults(queryKeys.runs.detail('r1'), { retry: false })
  const route = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[`${prefix}/tasks/r1/changes`]}>
        <Routes>
          <Route path={`${prefix}/tasks/:id/changes`} element={<TaskChangesRoute />} />
        </Routes>
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>
  )
  const view = render(route())
  return async (queryKey: QueryKey = queryKeys.runs.changes('r1')) => {
    await act(async () => { await client.invalidateQueries({ queryKey }) })
    // Observe the settled read even before Query's batched notification reaches React.
    view.rerender(route())
  }
}

const notesFile = () => waitFor(() => {
  const file = document.querySelector<HTMLButtonElement>('[data-slot="tree-file"][data-path="notes.md"]')
  if (!file) throw new Error('notes.md is missing from the changes tree')
  return file
})

const toolbarAction = (id: string) =>
  document.querySelector(`[data-slot="git-toolbar"] [data-action="${id}"]`) as HTMLButtonElement | null

// ---- the route -------------------------------------------------------------------------------

describe('the Changes tab route', () => {
  it('marks health ready only after its answer renders, even when the forge is unavailable', async () => {
    let answerHealth!: (response: Response) => void
    const healthAnswer = new Promise<Response>((resolve) => { answerHealth = resolve })
    stubFetch(parkedRun)
    const fetchFixture = globalThis.fetch
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === '/api/v1/health' ? healthAnswer : fetchFixture(input, init))
    renderChangesRoute()
    const toolbar = () => document.querySelector('[data-slot="git-toolbar"]')
    await waitFor(() => expect(toolbar()).not.toBeNull())
    expect(toolbar()?.getAttribute('data-health-ready')).toBe('false')

    const signedOut = { kind: 'github', available: false, reason: 'gh is not logged in' }
    await act(async () => answerHealth(jsonResponse({ ...HEALTH, forge: signedOut })))
    await waitFor(() => expect(toolbar()?.getAttribute('data-health-ready')).toBe('true'))
    expect(toolbarAction('create-pr')?.disabled).toBe(true)
    expect(toolbarAction('create-pr')?.title).toContain('gh is not logged in')
  })

  it("renders under the task layout's run header, with the Changes tab active and all tabs deep-linkable", async () => {
    stubFetch()
    // The task layout renders the header above every tab (hearsay-tools/squawk#4695); the route
    // renders none of its own.
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={['/tasks/r1/changes']}>
          <Routes>
            <Route path="/tasks/:id" element={<TaskPreviewLayout />}>
              <Route path="changes" element={<TaskChangesRoute />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(document.querySelector('[data-slot="run-header"]')).not.toBeNull())
    await waitFor(() => expect(document.querySelector('[data-slot="git-toolbar"]')).not.toBeNull())
    expect(document.querySelectorAll('[data-slot="run-header"]')).toHaveLength(1)

    const tabs = [...document.querySelectorAll('[data-slot="run-tabs"] a')].map((a) => ({
      text: a.textContent,
      href: a.getAttribute('href'),
      current: a.getAttribute('aria-current'),
    }))
    expect(tabs).toEqual([
      { text: 'Session', href: '/tasks/r1', current: null },
      { text: 'Overview', href: '/tasks/r1/overview', current: null },
      { text: 'Changes', href: '/tasks/r1/changes', current: 'page' },
      { text: 'Commits', href: '/tasks/r1/commits', current: null },
      { text: 'Files', href: '/tasks/r1/files', current: null },
    ])
  })

  // hearsay-tools/squawk#4665: one Draft PR on the page. At review the task layout's review strip
  // holds it, so the toolbar leaves it out; past review the toolbar holds it again.
  it.each([
    { name: 'at review, in the review strip', run: RUN, strip: 1, toolbar: 0 },
    { name: 'past review, in the toolbar', run: PARKED, strip: 0, toolbar: 1 },
  ])('shows exactly one Draft PR control $name', async ({ run, strip, toolbar }) => {
    stubFetch({ 'GET /api/v1/runs/r1': () => jsonResponse(run) })
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={['/tasks/r1/changes']}>
          <Routes>
            <Route path="/tasks/:id" element={<TaskPreviewLayout />}>
              <Route path="changes" element={<TaskChangesRoute />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(toolbarAction('push')?.disabled).toBe(false))
    if (strip) await waitFor(() => expect(document.querySelector('[data-slot="review-strip"]')).not.toBeNull())
    expect(screen.getAllByRole('button', { name: 'Draft PR' })).toHaveLength(1)
    expect(document.querySelectorAll('[data-slot="review-strip"] [data-slot="review-draft-pr"]')).toHaveLength(strip)
    expect(document.querySelectorAll('[data-slot="git-toolbar"] [data-action="create-pr"]')).toHaveLength(toolbar)
  })

  it('leaves the existing PR link to the review strip', async () => {
    const pullRequestUrl = 'https://github.com/acme/demo/pull/9'
    stubFetch({ 'GET /api/v1/runs/r1': () => jsonResponse({ ...RUN, pullRequestUrl }) })
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={['/tasks/r1/changes']}>
          <Routes>
            <Route path="/tasks/:id" element={<TaskPreviewLayout />}>
              <Route path="changes" element={<TaskChangesRoute />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(toolbarAction('push')?.disabled).toBe(false))
    const strip = document.querySelector('[data-slot="review-strip"]')!
    expect(strip.querySelector(`a[href="${pullRequestUrl}"]`)).not.toBeNull()
    expect(document.querySelector('[data-slot="git-toolbar"] [data-action="view-pr"]')).toBeNull()
    expect(toolbarAction('commit')).not.toBeNull()
  })

  // hearsay-tools/squawk#4684: Draft PR reads the task's own project forge, not health's boot
  // one. The boot project has no forge remote; the second project (`web`) is on GitHub.
  describe('Draft PR follows the task project forge', () => {
    const twoProjects = (bootForge: string | undefined, webForge: string | undefined): ProjectsResponse => ({
      ...PROJECTS,
      projects: [
        makeProject('default', 'demo', bootForge ? { forge: bootForge } : {}),
        makeProject('web', 'web', webForge ? { forge: webForge } : {}),
      ],
    })
    const draftPr = () =>
      (document.querySelector('[data-slot="review-draft-pr"]') ?? toolbarAction('create-pr')) as HTMLButtonElement | null

    it.each([
      { name: 'boot project without a forge', projectId: null, boot: undefined, web: 'github', health: null, enabled: false },
      { name: 'second project on GitHub', projectId: 'web', boot: undefined, web: 'github', health: null, enabled: true },
      { name: 'boot project on GitHub (the reverse)', projectId: null, boot: 'github', web: undefined, health: { kind: 'github', available: true }, enabled: true },
      { name: 'second project without a forge (the reverse)', projectId: 'web', boot: 'github', web: undefined, health: { kind: 'github', available: true }, enabled: false },
    ])('$name: the toolbar and the review strip agree', async ({ projectId, boot, web, health, enabled }) => {
      const states: { strip: boolean; disabled: boolean; title: string }[] = []
      for (const [run, strip] of [[PARKED, false], [RUN, true]] as const) {
        stubFetch({
          'GET /api/v1/runs/r1': () => jsonResponse(run),
          'GET /api/v1/health': () => jsonResponse({ ...HEALTH, forge: health }),
          'GET /api/v1/projects': () => jsonResponse(twoProjects(boot, web)),
        })
        const { unmount } = render(
          <QueryClientProvider client={createQueryClient()}>
            <ProjectScopeProvider projectId={projectId}>
              <MemoryRouter initialEntries={['/tasks/r1/changes']}>
                <Routes>
                  <Route path="/tasks/:id" element={<TaskPreviewLayout />}>
                    <Route path="changes" element={<TaskChangesRoute />} />
                  </Route>
                </Routes>
              </MemoryRouter>
            </ProjectScopeProvider>
          </QueryClientProvider>,
        )
        await waitFor(() => expect(document.querySelector('[data-health-ready="true"]')).not.toBeNull())
        if (strip) await waitFor(() => expect(document.querySelector('[data-slot="review-strip"]')).not.toBeNull())
        const button = draftPr()
        expect(button?.closest('[data-slot="review-strip"]') !== null).toBe(strip)
        states.push({ strip, disabled: button?.disabled ?? true, title: button?.title ?? '' })
        unmount()
      }
      for (const state of states) expect(state.disabled).toBe(!enabled)
      const [toolbarState, stripState] = states
      if (!enabled) {
        expect(toolbarState?.title).toContain('no supported forge remote')
        expect(stripState?.title).toBe(toolbarState?.title)
      }
    })
  })

  it('builds the tree (compacted folders, per-file ±) and renders the diff beside it', async () => {
    stubFetch()
    renderChangesRoute()

    await waitFor(() => expect(document.querySelector('[data-slot="changes-tree"]')).not.toBeNull())
    // src/util is a pure chain → one compacted row.
    const dir = document.querySelector('[data-slot="tree-dir"]') as HTMLElement
    expect(dir.textContent).toContain('src/util')
    expect(dir.textContent).toContain('+3')
    expect(dir.textContent).toContain('−1')
    const fileRows = [...document.querySelectorAll('[data-slot="tree-file"]')].map((el) => el.textContent)
    expect(fileRows.some((t) => t?.includes('a.ts'))).toBe(true)
    expect(fileRows.some((t) => t?.includes('notes.md'))).toBe(true)

    // The facade renders both files (the engine chunk is lazy — wait for it).
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))
    // The aggregate animated stat shows the payload's totals.
    expect(document.querySelector('[data-slot="changes-stat"]')?.textContent).toContain('+5')
    expect(document.querySelector('[data-slot="changes-stat"]')?.textContent).toContain('−1')
    // Collapsing a folder folds its rows.
    fireEvent.click(dir)
    expect(document.querySelectorAll('[data-slot="tree-file"]')).toHaveLength(1)
  })

  it('shows the empty state when the worktree is clean', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/changes': () => jsonResponse({ files: [], stat: { adds: 0, dels: 0, files: 0 } }),
    })
    renderChangesRoute()
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 2, name: 'No changes yet' })).toBeTruthy(),
    )
    // Commit has nothing to do — disabled, and it says why.
    expect(toolbarAction('commit')?.disabled).toBe(true)
    expect(toolbarAction('commit')?.title).toContain('no changes to commit')
  })

  it('explains what a repointed review worktree is showing', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/changes': () =>
        jsonResponse({
          files: [],
          stat: { adds: 0, dels: 0, files: 0 },
          repointedHead: { headBranch: 'review/pr-42', taskBranch: 'cez/abc12345' },
        }),
    })
    renderChangesRoute()

    await waitFor(() => expect(document.querySelector('[data-slot="repointed-head-note"]')).not.toBeNull())
    expect(document.querySelector('[data-slot="repointed-head-note"]')?.textContent).toContain(
      "HEAD is on review/pr-42, not this task's branch cez/abc12345 — showing only what this task changed there.",
    )
  })

  it('a 409 ("no worktree") renders the server reason and disables the git actions', async () => {
    stubFetch({
      ...parkedRun,
      'GET /api/v1/runs/r1/changes': () =>
        jsonResponse({ error: 'no worktree — this task ran directly in the repo working tree' }, 409),
    })
    renderChangesRoute()
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 2, name: 'No changes to show' })).toBeTruthy(),
    )
    expect(document.querySelector('[data-slot="centered-state"]')?.textContent).toContain('no worktree')
    expect(toolbarAction('commit')?.disabled).toBe(true)
    expect(toolbarAction('push')?.disabled).toBe(true)
    expect(toolbarAction('create-pr')?.disabled).toBe(true)
  })

  it('commit flow: dialog prefilled with the auto-summary, POSTs the edited message, toasts the sha', async () => {
    const sent = stubFetch({
      'POST /api/v1/runs/r1/git/commit': () => jsonResponse({ committed: true, sha: 'abc1234def5678' }),
    })
    renderChangesRoute()
    await waitFor(() => expect(toolbarAction('commit')?.disabled).toBe(false))

    fireEvent.click(toolbarAction('commit')!)
    const box = (await screen.findByLabelText('Commit message')) as HTMLTextAreaElement
    // Prefilled from the run's display title (titleSummary wins over the raw title).
    expect(box.value).toBe('Do the thing')

    fireEvent.change(box, { target: { value: 'feat: polished commit message' } })
    fireEvent.click(document.querySelector('[data-slot="commit-confirm"]')!)

    await waitFor(() => {
      const post = sent.find((r) => r.method === 'POST' && r.path === '/api/v1/runs/r1/git/commit')
      expect(post?.body).toEqual({ message: 'feat: polished commit message' })
    })
    await waitFor(() => expect(document.body.textContent).toContain('Committed abc1234'))
    await waitFor(() => expect(screen.queryByLabelText('Commit message')).toBeNull())
  })

  it('a commit 409 surfaces git’s own words as a danger toast and keeps the dialog open', async () => {
    stubFetch({
      'POST /api/v1/runs/r1/git/commit': () =>
        jsonResponse({ error: 'nothing to commit — the working tree is clean' }, 409),
    })
    renderChangesRoute()
    await waitFor(() => expect(toolbarAction('commit')?.disabled).toBe(false))

    fireEvent.click(toolbarAction('commit')!)
    await screen.findByLabelText('Commit message')
    fireEvent.click(document.querySelector('[data-slot="commit-confirm"]')!)

    await waitFor(() =>
      expect(document.body.textContent).toContain('nothing to commit — the working tree is clean'),
    )
    expect(screen.queryByLabelText('Commit message')).not.toBeNull()
  })

  it('push clicks through to POST git/push and toasts the destination', async () => {
    const sent = stubFetch({
      'POST /api/v1/runs/r1/git/push': () =>
        jsonResponse({ pushed: true, branch: 'cez/abc12345', remote: 'origin', upstreamSet: true }),
    })
    renderChangesRoute()
    await waitFor(() => expect(toolbarAction('push')?.disabled).toBe(false))
    fireEvent.click(toolbarAction('push')!)
    await waitFor(() =>
      expect(sent.some((r) => r.method === 'POST' && r.path === '/api/v1/runs/r1/git/push')).toBe(true),
    )
    await waitFor(() =>
      expect(document.body.textContent).toContain('Pushed cez/abc12345 to origin (upstream set)'),
    )
  })

  // #791: `/api/v1/health` reports the boot folder, so a Squawk booted outside a git repo answered
  // `repo: null` and Push went dark for every project. The remote must come from the
  // project-scoped `/repo` instead.
  it('offers Push from the project remote even when the boot folder has no git repo', async () => {
    stubFetch({
      'GET /api/v1/health': () => jsonResponse({ ...HEALTH, repo: null }),
    })
    renderChangesRoute()
    await waitFor(() => expect(toolbarAction('push')?.disabled).toBe(false))
  })

  it('Draft PR uses the existing /pr flow and flips to View PR once the record carries the URL', async () => {
    let record: ApiRun = PARKED
    const sent = stubFetch({
      'POST /api/v1/runs/r1/pr': () => {
        // The server completes the run with the PR badge; the invalidated refetch sees it.
        record = { ...RUN, status: RUN_STATUS.done, pullRequestUrl: 'https://github.com/acme/demo/pull/9' }
        return jsonResponse({ url: 'https://github.com/acme/demo/pull/9', dryRun: true }, 201)
      },
      'GET /api/v1/runs/r1': () => jsonResponse(record),
    })
    renderChangesRoute()
    await waitFor(() => expect(toolbarAction('create-pr')?.disabled).toBe(false))

    fireEvent.click(toolbarAction('create-pr')!)
    await waitFor(() =>
      expect(sent.some((r) => r.method === 'POST' && r.path === '/api/v1/runs/r1/pr')).toBe(true),
    )
    await waitFor(() => {
      const link = document.querySelector('[data-slot="git-toolbar"] a[data-action="view-pr"]')
      expect(link?.getAttribute('href')).toBe('https://github.com/acme/demo/pull/9')
    })
    expect(toolbarAction('create-pr')).toBeNull()
  })

  it('hosted mode (localHandoff: false) hides the overflow menu entirely', async () => {
    stubFetch({
      'GET /api/v1/health': () =>
        jsonResponse({ ...HEALTH, capabilities: { localHandoff: false } }),
    })
    renderChangesRoute()
    await waitFor(() => expect(document.querySelector('[data-slot="git-toolbar"]')).not.toBeNull())
    await waitFor(() => expect(toolbarAction('commit')?.disabled).toBe(false))
    expect(document.querySelector('[aria-label="More git actions"]')).toBeNull()
  })

  it('local mode offers the terminal handoff in the overflow menu', async () => {
    stubFetch()
    renderChangesRoute()
    await waitFor(() =>
      expect(document.querySelector('[aria-label="More git actions"]')).not.toBeNull(),
    )
  })
})

// ---- the toolbar as a pure projector of policy fixtures ---------------------------------------

describe('the Changes tab sticky diff headers', () => {
  it('parks file headers flush under the sticky run header: no 16px offset for scrolled lines to peek through', async () => {
    stubFetch()
    renderChangesRoute()
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))
    const classes: string[] = []
    for (let node = document.querySelector('[data-slot="diff-file"]'); node; node = node.parentElement) classes.push(node.className)
    expect(classes.join(' ')).toContain('[--diff-sticky-top:var(--run-header-h,0px)]')
    expect(classes.join(' ')).not.toMatch(/\[--diff-sticky-top:1rem\]/)
  })
})

describe('the Changes tab Markdown preview (hearsay-tools/cezarion#1012)', () => {
  const toggle = () => document.querySelector<HTMLButtonElement>('[data-slot="markdown-preview-toggle"]')

  it('offers the toggle at every width and previews the complete worktree file', async () => {
    const sent = stubFetch({
      'GET /api/v1/runs/r1/files?path=notes.md': () =>
        jsonResponse({ type: 'file', path: 'notes.md', size: 30, binary: false, tooLarge: false, content: '# Notes\n\none\n\ntwo' }),
    })
    renderChangesRoute()
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))
    const button = toggle()!
    expect(button.getAttribute('aria-pressed')).toBe('false')
    // Phones keep it: unlike unified/split, it is not inside the ≥md-only group.
    expect(button.closest('.hidden')).toBeNull()
    // So does a wrap switch: one copy sits beside the branch chip, outside the ≥md-only group.
    const wraps = [...document.querySelectorAll('[data-slot="wrap-toggle"]')]
    expect(wraps.some((wrap) => wrap.closest('.hidden') === null)).toBe(true)

    fireEvent.click(button)
    expect(button.getAttribute('aria-pressed')).toBe('true')
    await waitFor(() => expect(document.querySelector('[data-slot="diff-markdown-preview"] h1')?.textContent).toBe('Notes'))
    expect(sent.some((request) => request.path === '/api/v1/runs/r1/files?path=notes.md')).toBe(true)
    // The TypeScript file keeps its diff rows.
    expect(document.querySelector('[data-path="src/util/a.ts"] [data-slot="diff-line"]')).not.toBeNull()
  })

  it('disables the layout and wrap toggles with a hint while the preview is on', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/files?path=notes.md': () =>
        jsonResponse({ type: 'file', path: 'notes.md', size: 30, binary: false, tooLarge: false, content: '# Notes\n\none\n\ntwo' }),
    })
    renderChangesRoute()
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))
    const controls = () => [
      ...document.querySelectorAll<HTMLButtonElement>('[data-slot="diff-mode-toggle"] button, [data-slot="wrap-toggle"]'),
    ]
    expect(controls().length).toBeGreaterThanOrEqual(3)
    expect(controls().every((control) => !control.disabled)).toBe(true)
    expect(document.querySelector('[data-slot="markdown-preview-hint"]')).toBeNull()

    fireEvent.click(toggle()!)
    expect(controls().every((control) => control.disabled)).toBe(true)
    expect(document.querySelector('[data-slot="markdown-preview-hint"]')?.textContent).toContain('Full-document preview')
    // The preview switch itself stays live, so the way back is never disabled.
    expect(toggle()!.disabled).toBe(false)

    fireEvent.click(toggle()!)
    expect(controls().every((control) => !control.disabled)).toBe(true)
    expect(document.querySelector('[data-slot="markdown-preview-hint"]')).toBeNull()
  })

  it('has no toggle when nothing in the diff is previewable Markdown', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/changes': () =>
        jsonResponse({ ...CHANGES, files: CHANGES.files.filter((file) => file.path !== 'notes.md') }),
    })
    renderChangesRoute()
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(1))
    expect(toggle()).toBeNull()
    expect(document.querySelector('[data-slot="diff-file-preview-toggle"]')).toBeNull()
  })
})

describe('GitToolbar renders policy fixtures verbatim', () => {
  const noop = () => {}
  const renderToolbar = (bar: GitActionBar) =>
    render(
      <GitToolbar
        bar={bar}
        branch="cez/abc12345"
        stat={{ adds: 12, dels: 3, files: 2 }}
        mode="unified"
        wrap={false}
        onModeChange={noop}
        onWrapChange={noop}
        onAction={noop}
      />,
    )

  it('keeps the layout and wrap toggles live when preview is stale and its switch is gone', () => {
    const bar: GitActionBar = { primary: { id: 'commit', label: 'Commit', enabled: true }, primaryVariant: 'primary', secondary: [], menu: [] }
    const { rerender } = render(
      <GitToolbar bar={bar} mode="unified" wrap={false} preview onPreviewChange={noop} onModeChange={noop} onWrapChange={noop} onAction={noop} />,
    )
    const toggles = () =>
      [...document.querySelectorAll<HTMLButtonElement>('[data-slot="diff-mode-toggle"] button, [data-slot="wrap-toggle"]')]
    expect(toggles().every((toggle) => toggle.disabled)).toBe(true)
    expect(document.querySelector('[data-slot="markdown-preview-hint"]')).not.toBeNull()

    rerender(<GitToolbar bar={bar} mode="unified" wrap={false} preview onModeChange={noop} onWrapChange={noop} onAction={noop} />)
    expect(toggles().every((toggle) => !toggle.disabled)).toBe(true)
    expect(document.querySelector('[data-slot="markdown-preview-hint"]')).toBeNull()
  })

  it('disabled entries render disabled with the policy reason as the tooltip', () => {
    renderToolbar({
      primary: { id: 'commit', label: 'Commit', enabled: false, reason: 'Commit unavailable — no changes to commit' }, primaryVariant: 'primary',
      secondary: [
        { id: 'push', label: 'Push', enabled: false, reason: 'Push unavailable — no remote configured' },
      ],
      menu: [],
    })
    const commit = toolbarAction('commit')!
    expect(commit.disabled).toBe(true)
    expect(commit.title).toBe('Commit unavailable — no changes to commit')
    const push = toolbarAction('push')!
    expect(push.disabled).toBe(true)
    expect(push.title).toBe('Push unavailable — no remote configured')
    // No menu entries → no kebab at all.
    expect(document.querySelector('[aria-label="More git actions"]')).toBeNull()
  })

  it('view-pr renders as a real external link carrying the policy href', () => {
    renderToolbar({
      primary: { id: 'view-pr', label: 'View PR', enabled: true, href: 'https://github.com/acme/demo/pull/7' }, primaryVariant: 'primary',
      secondary: [{ id: 'commit', label: 'Commit', enabled: true }],
      menu: [],
    })
    const link = document.querySelector('a[data-action="view-pr"]')!
    expect(link.getAttribute('href')).toBe('https://github.com/acme/demo/pull/7')
    expect(link.getAttribute('target')).toBe('_blank')
  })

  it('view-pr with a non-http href renders disabled, not as a clickable no-op (#431)', () => {
    const onAction = vi.fn()
    render(
      <GitToolbar
        bar={{
          primary: { id: 'view-pr', label: 'View PR', enabled: true, href: 'javascript:void(0)' }, primaryVariant: 'primary',
          secondary: [],
          menu: [],
        }}
        mode="unified"
        wrap={false}
        onModeChange={noop}
        onWrapChange={noop}
        onAction={onAction}
      />,
    )
    // No link at all — and the fallback button is inert, with the reason as its tooltip.
    expect(document.querySelector('a[data-action="view-pr"]')).toBeNull()
    const button = toolbarAction('view-pr')!
    expect(button.disabled).toBe(true)
    expect(button.title).toContain('View PR unavailable')
    fireEvent.click(button)
    expect(onAction).not.toHaveBeenCalled()
  })

  it('draws the primary in the variant the policy gives it', () => {
    const { unmount } = renderToolbar({ primary: { id: 'commit', label: 'Commit', enabled: true }, primaryVariant: 'outline', secondary: [], menu: [] })
    expect(screen.getByRole('button', { name: 'Commit' }).dataset.variant).toBe('outline')
    unmount()
    renderToolbar({ primary: { id: 'commit', label: 'Commit', enabled: true }, primaryVariant: 'primary', secondary: [], menu: [] })
    expect(screen.getByRole('button', { name: 'Commit' }).dataset.variant).toBe('primary')
  })

  it('shows the branch chip and the aggregate ± stat', () => {
    renderToolbar({ primary: { id: 'commit', label: 'Commit', enabled: true }, primaryVariant: 'primary', secondary: [], menu: [] })
    expect(document.querySelector('[data-slot="branch-chip"]')?.textContent).toContain('cez/abc12345')
    const stat = document.querySelector('[data-slot="changes-stat"]')?.textContent
    expect(stat).toContain('+12')
    expect(stat).toContain('−3')
  })

  it('the unified/split and wrap toggles reflect and report their state', () => {
    const onModeChange = vi.fn()
    const onWrapChange = vi.fn()
    render(
      <GitToolbar
        bar={{ primary: { id: 'commit', label: 'Commit', enabled: true }, primaryVariant: 'primary', secondary: [], menu: [] }}
        mode="unified"
        wrap={false}
        onModeChange={onModeChange}
        onWrapChange={onWrapChange}
        onAction={noop}
      />,
    )
    const split = document.querySelector('[data-slot="diff-mode-toggle"] [data-mode="split"]')!
    expect(split.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(split)
    expect(onModeChange).toHaveBeenCalledWith('split')
    fireEvent.click(document.querySelector('[data-slot="wrap-toggle"]')!)
    expect(onWrapChange).toHaveBeenCalledWith(true)
  })
})

describe('Changes tab action and file outcomes', () => {
  it.each([
    { action: 'push', path: '/api/v1/runs/r1/git/push' },
    { action: 'create-pr', path: '/api/v1/runs/r1/pr' },
  ])('reports a failed $action request', async ({ action, path }) => {
    const sent = stubFetch({ ...parkedRun, [`POST ${path}`]: () => jsonResponse({ error: 'Remote refused this operation' }, 409) })
    renderChangesRoute()
    await waitFor(() => expect(toolbarAction(action)?.disabled).toBe(false))
    fireEvent.click(toolbarAction(action)!)
    await screen.findByText('Remote refused this operation', { exact: true })
    expect(document.querySelector('[data-slot="toast"]')?.getAttribute('data-tone')).toBe('danger')
    expect(sent.filter((request) => request.method === 'POST').map((request) => request.path)).toEqual([path])
  })

  it('reports a push without adding the upstream-set suffix when tracking already exists', async () => {
    stubFetch({ 'POST /api/v1/runs/r1/git/push': () => jsonResponse({ pushed: true, branch: 'topic', remote: 'fork', upstreamSet: false }) })
    renderChangesRoute()
    await waitFor(() => expect(toolbarAction('push')?.disabled).toBe(false))
    fireEvent.click(toolbarAction('push')!)
    await screen.findByText('Pushed topic to fork', { exact: true })
  })

  it.each([
    { command: undefined, copyFails: false, message: 'Terminal is unavailable' },
    { command: 'cd /worktree && agent resume', copyFails: false, message: 'No terminal found — command copied to clipboard.' },
    { command: 'cd /worktree && agent resume', copyFails: true, message: 'Run manually: cd /worktree && agent resume' },
  ])('handles the terminal refusal: $message', async ({ command, copyFails, message }) => {
    const copy = vi.fn(() => copyFails ? Promise.reject(new Error('Clipboard denied')) : Promise.resolve())
    vi.stubGlobal('navigator', { clipboard: { writeText: copy } })
    const sent = stubFetch({ 'POST /api/v1/runs/r1/open-in-cli': () => jsonResponse({ error: 'Terminal is unavailable', command }, 409) })
    renderChangesRoute()
    const more = await screen.findByRole('button', { name: 'More git actions' })
    fireEvent.pointerDown(more, { button: 0, ctrlKey: false, pointerType: 'mouse' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Open in terminal' }))
    await screen.findByText(message, { exact: true })
    expect(sent.filter((request) => request.method === 'POST').map((request) => request.path)).toEqual(['/api/v1/runs/r1/open-in-cli'])
    if (command) expect(copy).toHaveBeenCalledExactlyOnceWith(command)
    else expect(copy).not.toHaveBeenCalled()
  })

  it.each([true, false])('serves image bytes and gates the app handoff with localHandoff=%s', async (localHandoff) => {
    const sent = stubFetch({
      'GET /api/v1/health': () => jsonResponse({ ...HEALTH, capabilities: { localHandoff } }),
      'GET /api/v1/runs/r1/changes': () => jsonResponse({ files: [{ path: 'art/logo.png', status: 'added', adds: 0, dels: 0, binary: true, image: true, patch: '' }], stat: { adds: 0, dels: 0, files: 1 } }),
      'POST /api/v1/runs/r1/open-in': () => jsonResponse({ error: 'No application registered' }, 409),
    })
    renderChangesRoute()
    const image = await screen.findByRole('img', { name: 'art/logo.png' })
    expect(image.getAttribute('src')).toBe('/api/v1/runs/r1/files?path=art%2Flogo.png&raw=1')
    if (localHandoff) {
      fireEvent.click(await screen.findByRole('button', { name: 'Open in default app' }))
      await screen.findByText('No application registered', { exact: true })
      expect(sent.find((request) => request.method === 'POST')).toMatchObject({ path: '/api/v1/runs/r1/open-in', body: { target: 'default', path: 'art/logo.png' } })
    } else expect(screen.queryByRole('button', { name: 'Open in default app' })).toBeNull()
  })

  it('keeps the open diff, scroll and keyboard focus through a failed refresh, then shows fresh changes', async () => {
    let offline = false
    stubFetch({
      'GET /api/v1/runs/r1/changes': () => {
        if (offline) throw new TypeError('Failed to fetch')
        return jsonResponse(CHANGES)
      },
    })
    const refresh = renderChangesRoute()
    const file = await notesFile()
    const tree = document.querySelector<HTMLElement>('[data-slot="changes-tree-pane"]')!
    tree.scrollTop = 42
    file.focus()
    offline = true
    await refresh()
    expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2)
    expect(document.activeElement).toBe(file)
    expect(document.querySelector('[data-slot="changes-tree-pane"]')?.scrollTop).toBe(42)

    stubFetch({ 'GET /api/v1/runs/r1/changes': () => jsonResponse({ files: [], stat: { adds: 0, dels: 0, files: 0 } }) })
    await refresh(queryKeys.runs.all)
    await screen.findByRole('heading', { name: 'No changes yet' })
  })

  it.each([
    ['interrupted 200', () => {
      const response = jsonResponse(CHANGES)
      vi.spyOn(response, 'text').mockRejectedValue(new TypeError('connection closed'))
      return response
    }],
    ['paused gateway', () => jsonResponse({ code: 'host-paused', error: 'paused' }, 409)],
    ['host identity change', () => jsonResponse({ code: 'host-identity-changed', error: 'changed' }, 409)],
  ] as const)('keeps the focused file during a refresh with %s', async (_, response) => {
    stubFetch()
    const refresh = renderChangesRoute()
    const file = await notesFile()
    file.focus()
    stubFetch({ 'GET /api/v1/runs/r1/changes': response })
    await refresh()
    expect(file.isConnected).toBe(true)
    expect(document.activeElement).toBe(file)
  })

  it.each([
    ['malformed 200', () => new Response('not JSON')],
    ['forbidden', () => jsonResponse({ code: 'host-paused', error: 'forbidden' }, 403)],
  ] as const)('does not mask a completed %s response with cached changes', async (_, response) => {
    stubFetch()
    const refresh = renderChangesRoute()
    await notesFile()
    stubFetch({ 'GET /api/v1/runs/r1/changes': response })
    await refresh()
    await screen.findByRole('heading', { name: 'Could not load the changes' })
  })

  it('keeps the diff through a run outage but respects a deleted task until a successful read', async () => {
    stubFetch()
    const refresh = renderChangesRoute()
    const file = await notesFile()
    const key = queryKeys.runs.detail('r1')
    const down = { 'GET /api/v1/runs/r1': () => jsonResponse({ error: 'Unavailable' }, 503) }
    stubFetch(down)
    await refresh(key)
    expect(file.isConnected).toBe(true)
    stubFetch({ 'GET /api/v1/runs/r1': () => jsonResponse({ error: 'deleted' }, 404) })
    await refresh(key)
    await screen.findByText('Task not found')
    stubFetch(down)
    await refresh(key)
    expect(screen.getByText('Task not found')).toBeTruthy()
    stubFetch()
    await refresh(key)
    await notesFile()
  })

  it('keeps a refusal through an outage and permits a fresh diff on recovery', async () => {
    stubFetch()
    const refresh = renderChangesRoute()
    await notesFile()
    stubFetch({
      'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'no worktree' }, 409),
      'GET /api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () => jsonResponse({ error: 'missing' }, 404),
    })
    await refresh()
    await screen.findByRole('heading', { name: 'No changes to show' })
    expect(document.querySelector('[data-slot="diff-file"]')).toBeNull()
    stubFetch({ 'GET /api/v1/runs/r1/changes': () => { throw new TypeError('Failed to fetch') } })
    await refresh()
    expect(screen.getByRole('heading', { name: 'No changes to show' })).toBeTruthy()
    expect(toolbarAction('push')?.disabled).toBe(true)
    stubFetch()
    await refresh()
    await notesFile()
    expect(toolbarAction('push')?.disabled).toBe(false)
  })

  it('reports an outage on the first changes read', async () => {
    stubFetch({ 'GET /api/v1/runs/r1/changes': () => { throw new TypeError('Failed to fetch') } })
    renderChangesRoute()
    await screen.findByRole('heading', { name: 'Could not load the changes' })
  })

  it('distinguishes an unavailable changes service from a worktree refusal', async () => {
    stubFetch({ 'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'Cannot read changes' }, 403) })
    renderChangesRoute()
    await screen.findByRole('heading', { name: 'Could not load the changes' })
    expect(screen.getByText('Cannot read changes', { exact: true })).toBeTruthy()
    expect(toolbarAction('push')?.disabled).toBe(false)
  })

  it.each([
    { type: 'dir', entries: [] },
    { type: 'file', binary: true, tooLarge: false, content: '# Unavailable' },
    { type: 'file', binary: false, tooLarge: true, content: '# Unavailable' },
    { type: 'file', binary: false, tooLarge: false },
    { error: 'File disappeared' },
  ])('falls back to the patch when the full file cannot be served: %j', async (entry) => {
    const sent = stubFetch({
      'GET /api/v1/runs/r1/changes': () => jsonResponse({ files: [{ ...CHANGES.files[0], status: 'modified' }], stat: CHANGES.stat }),
      'GET /api/v1/runs/r1/files?path=notes.md': () => jsonResponse({ path: 'notes.md', size: 10, ...entry }, 'error' in entry ? 404 : 200),
    })
    renderChangesRoute()
    const toggle = await waitFor(() => {
      const button = document.querySelector<HTMLButtonElement>('[data-slot="markdown-preview-toggle"]')
      expect(button).not.toBeNull()
      return button!
    })
    fireEvent.click(toggle)
    await screen.findByText('The full file could not be loaded. Showing the changed sections only.', { exact: true })
    expect(screen.queryByRole('heading', { name: 'Unavailable' })).toBeNull()
    expect(document.querySelector('[data-slot="diff-markdown-preview"]')?.textContent).toContain('one')
    expect(sent.some((request) => request.path === '/api/v1/runs/r1/files?path=notes.md')).toBe(true)
  })
})

describe('diff line notes on the Changes tab', () => {
  afterEach(() => resetReviewNotesDrafts())

  it.each(['', '/p/one'])('adds a line note to the Send back draft at %s while the task waits for review', async prefix => {
    stubFetch()
    renderChangesRoute(prefix)
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))

    fireEvent.click(screen.getAllByRole('button', { name: 'Add a note on line 3' })[0]!)
    fireEvent.change(screen.getByRole('textbox', { name: 'Note on line 3 of src/util/a.ts' }), { target: { value: 'Name it' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(reviewNotesDraft(prefix ? JSON.stringify(['one', 'r1']) : 'r1')).toEqual({ open: true, notes: '- `src/util/a.ts:3` — Name it' })
  })

  it('drops an unsaved line note when the Changes tab moves to another task', async () => {
    const sent = stubFetch({
      'GET /api/v1/runs/r2': () => jsonResponse({ ...RUN, id: 'r2', worktreePath: '/tmp/wt/r2' }),
      'GET /api/v1/runs/r2/changes': () => jsonResponse(CHANGES),
    })
    function GoToR2() {
      const navigate = useNavigate()
      return <button onClick={() => void navigate('/tasks/r2/changes')}>Go to r2</button>
    }
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter initialEntries={['/tasks/r1/changes']}>
          <GoToR2 />
          <Routes>
            <Route path="/tasks/:id/changes" element={<TaskChangesRoute />} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))
    fireEvent.click(screen.getAllByRole('button', { name: 'Add a note on line 3' })[0]!)
    fireEvent.change(screen.getByRole('textbox', { name: 'Note on line 3 of src/util/a.ts' }), { target: { value: 'For r1 only' } })

    fireEvent.click(screen.getByRole('button', { name: 'Go to r2' }))
    // Only r2's own view asks for r2's changes, and r1's view is gone once it does; the diff on
    // screen after that is r2's.
    await waitFor(() => expect(sent.some((request) => request.method === 'GET' && request.path === '/api/v1/runs/r2/changes')).toBe(true))
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))

    expect(screen.queryByRole('textbox', { name: 'Note on line 3 of src/util/a.ts' })).toBeNull()
  })

  it('offers no line notes when the task is not at its review gate', async () => {
    stubFetch({ 'GET /api/v1/runs/r1': () => jsonResponse({ ...RUN, status: RUN_STATUS.done }) })
    renderChangesRoute()
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))

    expect(screen.queryByRole('button', { name: /Add a note/ })).toBeNull()
  })
})

describe('the task\'s selected file on the Changes tab', () => {
  const realScrollIntoView = HTMLElement.prototype.scrollIntoView
  afterEach(() => {
    HTMLElement.prototype.scrollIntoView = realScrollIntoView
  })

  /** The file cards the diff scrolled into view, by path. */
  function scrolledPaths() {
    const scrollIntoView = vi.fn()
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    return () => scrollIntoView.mock.contexts
      .map((element) => (element as HTMLElement).dataset.path)
      .filter((path) => path !== undefined)
  }

  it('opens at the task\'s selected file once the changes load', async () => {
    const scrolled = scrolledPaths()
    setSelectedFile('r1', 'src/util/a.ts')
    stubFetch()
    renderChangesRoute()

    await waitFor(() => expect(scrolled()).toEqual(['src/util/a.ts']))
    expect(document.querySelector('[data-slot="tree-file"][aria-current="true"]')?.getAttribute('data-path')).toBe('src/util/a.ts')
  })

  it('stays at the top when the selected file is no longer changed', async () => {
    const scrolled = scrolledPaths()
    setSelectedFile('r1', 'src/removed.ts')
    stubFetch()
    renderChangesRoute()
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))

    expect(scrolled()).toEqual([])
  })

  it('makes a file picked in the tree the task\'s selected file', async () => {
    const scrolled = scrolledPaths()
    stubFetch()
    renderChangesRoute()
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))

    fireEvent.click(document.querySelector('[data-slot="tree-file"][data-path="notes.md"]')!)

    expect(selectedFile('r1')).toBe('notes.md')
    expect(scrolled()).toEqual(['notes.md'])
  })
})

// hearsay-tools/squawk#4729: the side pane renders this view beside Session, so Commit, Push, Draft PR
// and the view switches work there as on the whole page; it adds only the transcript's reveal.
describe('ChangesView in the side pane', () => {
  const renderView = (revealRef: { current: ((path: string) => boolean) | null }) =>
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <ChangesView run={PARKED} revealRef={revealRef} />
          <Toaster />
        </MemoryRouter>
      </QueryClientProvider>,
    )

  it('shows the git toolbar above the changes: Commit opens the dialog, Push and Draft PR post, the view switches apply, and a changed file reveals', async () => {
    const sent = stubFetch({
      ...parkedRun,
      'POST /api/v1/runs/r1/git/push': () => jsonResponse({ pushed: true, branch: 'cez/abc12345', remote: 'origin', upstreamSet: false }),
      'POST /api/v1/runs/r1/pr': () => jsonResponse({ url: 'https://github.com/acme/demo/pull/9' }),
    })
    const revealRef: { current: ((path: string) => boolean) | null } = { current: null }
    renderView(revealRef)
    await waitFor(() => expect(toolbarAction('push')?.disabled).toBe(false))
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))
    expect(document.querySelector('[data-slot="git-toolbar"] ~ [data-slot="code-workbench"]')).not.toBeNull()

    fireEvent.click(toolbarAction('commit')!)
    expect(await screen.findByRole('dialog', { name: 'Commit changes' })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    fireEvent.click(toolbarAction('push')!)
    await screen.findByText('Pushed cez/abc12345 to origin', { exact: true })
    fireEvent.click(toolbarAction('create-pr')!)
    await waitFor(() => expect(sent.filter(request => request.method === 'POST').map(request => request.path)).toEqual(['/api/v1/runs/r1/git/push', '/api/v1/runs/r1/pr']))

    const wrap = document.querySelector<HTMLButtonElement>('[data-slot="wrap-toggle"]')!
    expect(wrap.getAttribute('aria-pressed')).toBe('true')
    fireEvent.click(wrap)
    await waitFor(() => expect(document.querySelector('[data-slot="wrap-toggle"]')?.getAttribute('aria-pressed')).toBe('false'))

    expect(revealRef.current?.('README.md')).toBe(false)
    const realScrollIntoView = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = vi.fn()
    try {
      act(() => { expect(revealRef.current?.('src/util/a.ts')).toBe(true) })
    } finally {
      HTMLElement.prototype.scrollIntoView = realScrollIntoView
    }
    expect(selectedFile('r1')).toBe('src/util/a.ts')
  })
})

describe('ChangesPane', () => {
  it('renders the tree and the diff without the run header or git toolbar, with line notes and the selected file', async () => {
    const scrollIntoView = vi.fn()
    const realScrollIntoView = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    setSelectedFile('r1', 'notes.md')
    stubFetch()
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <ChangesPane run={RUN} />
        </MemoryRouter>
      </QueryClientProvider>,
    )

    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))
    expect(document.querySelector('[data-slot="run-header"]')).toBeNull()
    expect(document.querySelector('[data-slot="git-toolbar"]')).toBeNull()
    expect(document.querySelector('[data-slot="changes-tree"]')).not.toBeNull()
    await waitFor(() => expect((scrollIntoView.mock.contexts[0] as HTMLElement | undefined)?.dataset.path).toBe('notes.md'))
    expect(screen.getAllByRole('button', { name: 'Add a note on this hunk' })).toHaveLength(2)
    HTMLElement.prototype.scrollIntoView = realScrollIntoView
  })

  const renderPane = (revealRef?: { current: ((path: string) => boolean) | null }) =>
    render(
      <QueryClientProvider client={createQueryClient()}>
        <MemoryRouter>
          <ChangesPane run={RUN} revealRef={revealRef} />
        </MemoryRouter>
      </QueryClientProvider>,
    )

  it('reveals a changed file through revealRef and refuses any other path (split workbench)', async () => {
    const scrollIntoView = vi.fn()
    const realScrollIntoView = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    stubFetch()
    const revealRef: { current: ((path: string) => boolean) | null } = { current: null }
    const view = renderPane(revealRef)
    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))
    expect(revealRef.current?.('README.md')).toBe(false)
    expect(selectedFile('r1')).toBeNull()
    let revealed: boolean | undefined
    act(() => { revealed = revealRef.current?.('src/util/a.ts') })
    expect(revealed).toBe(true)
    expect(selectedFile('r1')).toBe('src/util/a.ts')
    await waitFor(() => expect((scrollIntoView.mock.contexts.at(-1) as HTMLElement | undefined)?.dataset.path).toBe('src/util/a.ts'))
    view.unmount()
    expect(revealRef.current).toBeNull()
    HTMLElement.prototype.scrollIntoView = realScrollIntoView
  })

  function captureChangesPolls() {
    type Poll = NonNullable<live.LiveHandlers['value']>
    const polls: Poll[] = []
    const subscribe = vi.spyOn(live, 'subscribeLive').mockImplementation((demand, handlers) => {
      if (demand.kind === 'read' && demand.path.endsWith('/r1/changes') && handlers.value) polls.push(handlers.value)
      return Object.assign(() => {}, { rotateChanges: (poll: Poll) => { polls.push(poll) } })
    })
    return { subscribe, current: () => polls.at(-1)! }
  }

  function stalledChanges(status = 200) {
    const response = jsonResponse(CHANGES, status)
    let finish!: (body: string) => void
    const body = new Promise<string>(resolve => { finish = resolve })
    const text = vi.spyOn(response, 'text').mockReturnValue(body)
    const clone = jsonResponse({}, status)
    vi.spyOn(clone, 'text').mockReturnValue(body)
    vi.spyOn(response, 'clone').mockReturnValue(clone)
    return { response, finish, text }
  }

  it.each([false, true])('bounds a stalled Changes body and recovers only from a new poll (warm: %s)', async warm => {
    const client = createQueryClient()
    const queryKey = queryKeys.runs.changes('r1')
    const { subscribe, current } = captureChangesPolls()
    const { response, finish, text } = stalledChanges()
    if (warm) client.setQueryData(queryKey, CHANGES)
    const requests = stubFetch({ 'GET /api/v1/runs/r1/changes': () => response })
    vi.useFakeTimers()
    try {
      render(
        <QueryClientProvider client={client}>
          <MemoryRouter><ChangesView run={{ ...RUN, status: RUN_STATUS.running }} /></MemoryRouter>
        </QueryClientProvider>,
      )
      await act(async () => { await vi.advanceTimersByTimeAsync(9999) })
      expect(text).toHaveBeenCalledOnce()
      const old = current()
      const empty = { ...CHANGES, files: [] }
      const file = document.querySelector<HTMLElement>('[data-slot="tree-file"]')
      if (warm) { expect(file).toBeTruthy(); file!.focus() }
      await act(async () => { old(empty) })
      expect(client.getQueryState(queryKey)?.fetchStatus).toBe('fetching')
      await act(async () => { await vi.advanceTimersByTimeAsync(2) })
      expect(client.getQueryState(queryKey)).toMatchObject({ fetchStatus: 'idle', status: 'error' })
      await act(async () => { old(empty) })
      if (warm) expect(document.activeElement).toBe(file)
      else expect(screen.getByText('Could not load the changes')).toBeTruthy()
      await act(async () => { current()(CHANGES); await vi.advanceTimersByTimeAsync(1) })
      expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2)
      await act(async () => { finish(JSON.stringify(empty)); await vi.advanceTimersByTimeAsync(1) })
      expect(client.getQueryData(queryKey)).toEqual(CHANGES)
      expect(requests.filter(req => req.path.endsWith('/changes'))).toHaveLength(1)
    } finally { vi.useRealTimers(); subscribe.mockRestore() }
  })

  it.each([403, 409, 502])('preserves HTTP %i on timeout and ignores late gateway state', async status => {
    initHostContext({ pathname: '/h/remote-1' })
    const { response, finish } = stalledChanges(status)
    let stalled = true
    const restore = setApiTransport(async () => stalled ? response : jsonResponse(CHANGES))
    vi.useFakeTimers()
    try {
      const read = getRunChanges('r1').catch((error: unknown) => error)
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await Promise.race([read, 'pending'])).toMatchObject({ status })
      stalled = false
      await expect(getRunChanges('r1')).resolves.toEqual(CHANGES)
      expect(vi.getTimerCount()).toBe(0)
      finish(JSON.stringify({ code: 'host-paused', error: 'paused' }))
      await vi.advanceTimersByTimeAsync(1)
      expect(getHostConnectionSnapshot().offline).toBe(false)
    } finally {
      vi.useRealTimers()
      restore()
      resetHostConnectionForTests()
      resetHostContextForTests()
    }
  })

  it('bounds missing headers and distinguishes caller cancellation even when transport ignores abort', async () => {
    vi.useFakeTimers()
    const signals: AbortSignal[] = []
    const restore = setApiTransport((_url, init) => {
      signals.push(init!.signal!)
      return new Promise<Response>(() => {})
    })
    try {
      const caller = new AbortController()
      const read = () => getRunChanges('r1', { signal: caller.signal }).catch((error: unknown) => error)
      const timeout = read()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(await Promise.race([timeout, 'pending'])).toMatchObject({ status: 0 })
      expect(signals[0]?.aborted).toBe(true)
      expect(caller.signal.aborted).toBe(false)
      const cancelled = read()
      caller.abort(new Error('view closed'))
      await vi.advanceTimersByTimeAsync(0)
      expect(await Promise.race([cancelled, 'pending'])).toBe(caller.signal.reason)
      expect(signals[1]?.aborted).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
      await expect(read()).resolves.toBe(caller.signal.reason)
      expect(signals).toHaveLength(2)
    } finally { restore(); vi.useRealTimers() }
  })

  it('discards delayed Changes polls across denials, cancellation, recovery and query replacement', async () => {
    const client = createQueryClient()
    const key = queryKeys.runs.changes('r1')
    const { subscribe, current } = captureChangesPolls()
    const stale = { ...CHANGES, files: [] }
    try {
      stubFetch()
      const view = render(
        <QueryClientProvider client={client}>
          <MemoryRouter><ChangesView run={{ ...RUN, status: RUN_STATUS.running }} /></MemoryRouter>
        </QueryClientProvider>,
      )
      await notesFile()
      stubFetch({
        'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'reclaimed' }, 409),
        'GET /api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () => jsonResponse({ error: 'missing' }, 404),
      })
      const refresh = () => client.invalidateQueries({ queryKey: key })
      const before = current()
      await act(refresh)
      await screen.findByText('reclaimed')
      await act(async () => { before(stale) })
      expect(screen.getByText('reclaimed')).toBeTruthy()
      expect(client.getQueryData(key)).toEqual(CHANGES)
      const first = current()
      await act(refresh)
      await act(async () => { first(stale) })
      expect(screen.getByText('reclaimed')).toBeTruthy()
      const second = current()
      await act(async () => { second(CHANGES) })
      await notesFile()
      stubFetch()
      await act(refresh)
      await act(async () => { second(stale) })
      expect(client.getQueryData(key)).toEqual(CHANGES)
      const pending = current()
      await act(async () => {
        const read = refresh()
        pending(stale)
        await client.cancelQueries({ queryKey: key })
        await read
        pending(stale)
      })
      expect(client.getQueryData(key)).toEqual(CHANGES)
      const paused = current()
      const query = client.getQueryCache().find({ queryKey: key })!
      await act(async () => {
        query.setState({ fetchStatus: 'paused' })
        paused(stale)
        expect(query.state.fetchStatus).toBe('paused')
        query.setState({ fetchStatus: 'idle' })
        paused(stale)
      })
      expect(client.getQueryData(key)).toEqual(CHANGES)
      const removed = current()
      await act(async () => {
        client.removeQueries({ queryKey: key })
        client.setQueryData(key, CHANGES)
        removed(stale)
      })
      expect(client.getQueryData(key)).toEqual(CHANGES)
      const last = current()
      view.unmount()
      await act(async () => { last(stale) })
      expect(client.getQueryData(key)).toEqual(CHANGES)
    } finally { subscribe.mockRestore() }
  })

  it('restores a refused active diff only after a successful full live read', async () => {
    const client = createQueryClient()
    const key = queryKeys.runs.changes('r1')
    const { subscribe, current } = captureChangesPolls()
    try {
      stubFetch({
        'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'temporary refusal' }, 409),
        'GET /api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () => jsonResponse({ error: 'missing' }, 404),
      })
      render(
        <QueryClientProvider client={client}>
          <MemoryRouter><ChangesView run={{ ...RUN, status: RUN_STATUS.running }} /></MemoryRouter>
        </QueryClientProvider>,
      )
      await screen.findByText('temporary refusal')
      const poll = current()
      await act(async () => { client.setQueryData(key, CHANGES) })
      await act(async () => { poll(CHANGES, 'offline') })
      await act(async () => { poll(undefined) })
      await act(async () => { poll({ stat: CHANGES.stat }) })
      expect(screen.getByText('temporary refusal')).toBeTruthy()
      await act(async () => { poll(CHANGES) })
      await notesFile()
      expect(screen.queryByText('temporary refusal')).toBeNull()
    } finally {
      subscribe.mockRestore()
    }
  })

  it('honors a refusal read while closed through a later outage and an offline reset until a fresh read', async () => {
    const client = createQueryClient()
    const queryKey = queryKeys.runs.changes('r1')
    const read = () => client.fetchQuery({ queryKey, queryFn: () => getRunChanges('r1'), staleTime: 0, retry: false })
    stubFetch()
    await read()
    stubFetch({ 'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'reclaimed' }, 409) })
    await expect(read()).rejects.toMatchObject({ status: 409 })
    stubFetch({
      'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'Offline' }, 503),
      'GET /api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () => jsonResponse({ error: 'missing' }, 404),
    })
    await expect(read()).rejects.toMatchObject({ status: 503 })
    const pane = () => (
      <QueryClientProvider client={client}>
        <MemoryRouter><ChangesView run={RUN} /></MemoryRouter>
      </QueryClientProvider>
    )
    const view = render(pane())
    await screen.findByRole('heading', { name: 'No changes to show' })
    await act(async () => { await client.invalidateQueries({ queryKey }) })
    // Host disconnection clears the error without a successful response.
    client.getQueryCache().find({ queryKey })?.setState({ status: 'success', error: null, fetchStatus: 'idle' })
    view.rerender(pane())
    expect(screen.getByText('reclaimed')).toBeTruthy()
    expect(toolbarAction('push')?.disabled).toBe(true)
    stubFetch()
    await act(async () => { await client.invalidateQueries({ queryKey }) })
    await notesFile()
    expect(toolbarAction('push')?.disabled).toBe(false)
  })

  it('does not carry a refusal to another task or revive the refused diff on remount', async () => {
    const client = createQueryClient()
    client.setQueryData(queryKeys.runs.changes('r1'), CHANGES)
    client.setQueryData(queryKeys.runs.changes('r2'), CHANGES)
    const pane = (id: string) => (
      <QueryClientProvider client={client}>
        <MemoryRouter><ChangesPane key={id} run={{ ...RUN, id }} /></MemoryRouter>
      </QueryClientProvider>
    )
    stubFetch({ 'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'Access denied' }, 403) })
    const view = render(pane('r1'))
    await screen.findByText('Access denied')
    stubFetch({
      'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'Offline' }, 503),
      'GET /api/v1/runs/r2/changes': () => jsonResponse({ error: 'Offline' }, 503),
    })
    view.rerender(pane('r2'))
    await waitFor(() => expect(client.getQueryState(queryKeys.runs.changes('r2'))?.status).toBe('error'))
    await notesFile()
    view.rerender(pane('r1'))
    await waitFor(() => expect(client.getQueryState(queryKeys.runs.changes('r1'))?.error?.message).toContain('Offline'))
    view.rerender(pane('r1'))
    expect(screen.getByText('Access denied')).toBeTruthy()
  })

  it('shows the 409 and empty states in the pane too', async () => {
    stubFetch({ 'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'no worktree — removed' }, 409) })
    const view = renderPane()
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'No changes to show' })).toBeTruthy())
    view.unmount()
    stubFetch({ 'GET /api/v1/runs/r1/changes': () => jsonResponse({ files: [], stat: { adds: 0, dels: 0, files: 0 } }) })
    renderPane()
    await waitFor(() => expect(screen.getByRole('heading', { level: 2, name: 'No changes yet' })).toBeTruthy())
  })
})

describe('stored diff fallback when /changes returns 409 (E2 slice S4)', () => {
  const STORED_PATCH = `${CHANGES.files[0]!.patch}${CHANGES.files[1]!.patch}`
  const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12'

  const storedResult = (overrides: Partial<TaskResult> = {}): TaskResult => ({
    taskId: 'r1',
    revision: 0,
    observedAt: RUN.createdAt,
    source: 'stored',
    status: RUN_STATUS.done,
    outcome: 'completed',
    lastExecutionOutcome: 'completed',
    settled: true,
    partial: false,
    workspace: { kind: 'owned', state: 'deleted', branch: 'cez/abc12345' },
    summary: { state: 'unavailable', reason: 'no-assistant-output' },
    head: { state: 'deleted', reason: 'missing', sha: HEAD_SHA },
    diff: { state: 'available', truncated: false, bytes: STORED_PATCH.length, patch: STORED_PATCH, patchTruncated: false },
    artifacts: { state: 'available', items: [], truncated: false },
    ...overrides,
  })

  it('renders stored diff, tree, snapshot banner with time and HEAD SHA, keeps actions disabled, and fires no /files requests', async () => {
    const sent = stubFetch({
      'GET /api/v1/runs/r1': () => jsonResponse({ ...RUN, status: RUN_STATUS.review, worktreePath: undefined }),
      'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'no worktree — reclaimed' }, 409),
      'GET /api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () => jsonResponse(storedResult()),
    })
    renderChangesRoute()

    await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))
    const banner = document.querySelector('[data-slot="stored-diff-note"]')
    expect(banner).not.toBeNull()
    expect(banner?.textContent).toContain('Stored snapshot')
    expect(banner?.querySelector('[data-slot="stored-diff-summary"]')?.textContent).toContain(
      'Worktree removed — read-only diff captured',
    )
    expect(banner?.querySelector('time')?.getAttribute('dateTime')).toBe(RUN.createdAt)
    expect(banner?.querySelector('[data-slot="sha"]')?.textContent).toBe('HEAD abcdef12')
    expect(banner?.querySelector('[data-slot="sha"]')?.getAttribute('title')).toBe(HEAD_SHA)
    expect(banner?.querySelector('[data-slot="stored-diff-truncated"]')).toBeNull()

    // Tree and aggregate stat are populated from the stored patch.
    expect(document.querySelector('[data-slot="changes-tree"]')).not.toBeNull()
    expect(document.querySelector('[data-slot="changes-stat"]')?.textContent).toContain('+5')
    expect(document.querySelector('[data-slot="changes-stat"]')?.textContent).toContain('−1')

    // Live worktree git actions stay disabled (hasWorktree: false, including Terminal).
    expect(toolbarAction('commit')?.disabled).toBe(true)
    expect(toolbarAction('push')?.disabled).toBe(true)
    // At review the review strip holds Draft PR, so the toolbar has none (hearsay-tools/squawk#4665).
    expect(toolbarAction('create-pr')).toBeNull()
    const more = await screen.findByRole('button', { name: 'More git actions' })
    fireEvent.pointerDown(more, { button: 0, ctrlKey: false, pointerType: 'mouse' })
    const terminalItem = await screen.findByRole('menuitem', { name: 'Open in terminal' })
    expect(terminalItem.getAttribute('aria-disabled')).toBe('true')
    fireEvent.keyDown(terminalItem, { key: 'Escape' })

    // Stored mode omits line notes even at review status and fires zero /files requests.
    expect(screen.queryByRole('button', { name: /Add a note/ })).toBeNull()
    const previewToggle = document.querySelector<HTMLButtonElement>('[data-slot="markdown-preview-toggle"]')
    expect(previewToggle).not.toBeNull()
    fireEvent.click(previewToggle!)
    await waitFor(() => expect(document.querySelector('[data-slot="diff-markdown-preview"]')).not.toBeNull())
    expect(sent.some((request) => request.path.includes('/files'))).toBe(false)
  })

  it.each([
    { label: 'diff.truncated', diff: { state: 'available' as const, truncated: true, bytes: STORED_PATCH.length, patch: STORED_PATCH, patchTruncated: false } },
    { label: 'diff.patchTruncated', diff: { state: 'available' as const, truncated: false, bytes: STORED_PATCH.length, patch: STORED_PATCH, patchTruncated: true } },
  ])('shows the truncation badge in the snapshot banner when $label is true', async ({ diff }) => {
    stubFetch({
      'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'no worktree — reclaimed' }, 409),
      'GET /api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () =>
        jsonResponse(storedResult({ head: { state: 'deleted', reason: 'missing' }, diff })),
    })
    renderChangesRoute()

    await waitFor(() => expect(document.querySelector('[data-slot="stored-diff-truncated"]')).not.toBeNull())
    const banner = document.querySelector('[data-slot="stored-diff-note"]')
    expect(banner?.textContent).toContain('Truncated')
    expect(banner?.querySelector('[data-slot="sha"]')).toBeNull()
  })

  it('renders an empty stored snapshot with banner and neutral message', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'no worktree — reclaimed' }, 409),
      'GET /api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () =>
        jsonResponse(storedResult({
          diff: { state: 'available', truncated: false, bytes: 0, patch: '', patchTruncated: false },
        })),
    })
    renderChangesRoute()

    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 2, name: 'No changes recorded in stored snapshot' })).toBeTruthy(),
    )
    expect(document.querySelector('[data-slot="stored-diff-note"]')).not.toBeNull()
  })

  it('keeps "No changes to show" when no stored diff is available', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'no worktree — reclaimed before E2' }, 409),
      'GET /api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () =>
        jsonResponse(storedResult({
          source: 'live',
          diff: { state: 'deleted', reason: 'missing' },
        })),
    })
    renderChangesRoute()

    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 2, name: 'No changes to show' })).toBeTruthy(),
    )
    expect(document.querySelector('[data-slot="stored-diff-note"]')).toBeNull()
  })

  it('renders stored diff inside ChangesPane (split workbench) and supports revealRef', async () => {
    const scrollIntoView = vi.fn()
    const realScrollIntoView = HTMLElement.prototype.scrollIntoView
    HTMLElement.prototype.scrollIntoView = scrollIntoView
    try {
      stubFetch({
        'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'no worktree — reclaimed' }, 409),
        'GET /api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () => jsonResponse(storedResult()),
      })
      const revealRef: { current: ((path: string) => boolean) | null } = { current: null }
      render(
        <QueryClientProvider client={createQueryClient()}>
          <MemoryRouter>
            <ChangesPane run={{ ...RUN, worktreePath: undefined }} revealRef={revealRef} />
          </MemoryRouter>
        </QueryClientProvider>,
      )

      await waitFor(() => expect(document.querySelectorAll('[data-slot="diff-file"]')).toHaveLength(2))
      expect(document.querySelector('[data-slot="stored-diff-note"]')).not.toBeNull()
      let revealed: boolean | undefined
      act(() => { revealed = revealRef.current?.('src/util/a.ts') })
      expect(revealed).toBe(true)
    } finally {
      HTMLElement.prototype.scrollIntoView = realScrollIntoView
    }
  })

  it('refetches the stored diff when executionRevision or snapshotId updates on a mounted ChangesPane', async () => {
    const rev1Patch = 'diff --git a/v1.ts b/v1.ts\n--- /dev/null\n+++ b/v1.ts\n@@ -0,0 +1 @@\n+first\n'
    const rev2Patch = 'diff --git a/v2.ts b/v2.ts\n--- /dev/null\n+++ b/v2.ts\n@@ -0,0 +1 @@\n+second\n'
    let activePatch = rev1Patch
    stubFetch({
      'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'no worktree — reclaimed' }, 409),
      'GET /api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () =>
        jsonResponse(storedResult({
          diff: { state: 'available', truncated: false, bytes: activePatch.length, patch: activePatch, patchTruncated: false },
        })),
    })
    const client = createQueryClient()
    const runV1: ApiRun = { ...RUN, worktreePath: undefined, executionRevision: 0 }
    const runV2: ApiRun = { ...RUN, worktreePath: undefined, executionRevision: 1 }
    const view = render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ChangesPane run={runV1} />
        </MemoryRouter>
      </QueryClientProvider>,
    )

    await waitFor(() => expect(document.querySelector('[data-slot="diff-file"][data-path="v1.ts"]')).not.toBeNull())
    activePatch = rev2Patch
    view.rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <ChangesPane run={runV2} />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(document.querySelector('[data-slot="diff-file"][data-path="v2.ts"]')).not.toBeNull())
  })

  it('uses neutral banner wording in Changes when the fallback result does not confirm worktree deletion', async () => {
    stubFetch({
      'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'git diff refused' }, 409),
      'GET /api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () =>
        jsonResponse(storedResult({
          source: 'live',
          workspace: { kind: 'owned', state: 'available', branch: 'cez/abc12345' },
        })),
    })
    renderChangesRoute()

    await waitFor(() => expect(document.querySelector('[data-slot="stored-diff-note"]')).not.toBeNull())
    const summary = document.querySelector('[data-slot="stored-diff-summary"]')?.textContent
    expect(summary).toContain('Read-only diff captured')
    expect(summary).not.toContain('Worktree removed')
  })

  it('selects stored stats instead of retained live /changes stats after a 409 refetch, including empty snapshots', async () => {
    const oneLinePatch = 'diff --git a/only.ts b/only.ts\n--- /dev/null\n+++ b/only.ts\n@@ -0,0 +1 @@\n+one\n'
    let changesStatus: 'live' | 'refused' = 'live'
    let storedPatch = oneLinePatch
    stubFetch({
      'GET /api/v1/runs/r1/changes': () =>
        changesStatus === 'live'
          ? jsonResponse(CHANGES)
          : jsonResponse({ error: 'no worktree — reclaimed' }, 409),
      'GET /api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () =>
        jsonResponse(storedResult({
          diff: { state: 'available', truncated: false, bytes: storedPatch.length, patch: storedPatch, patchTruncated: false },
        })),
    })
    const client = createQueryClient()
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/tasks/r1/changes']}>
          <Routes>
            <Route path="/tasks/:id/changes" element={<TaskChangesRoute />} />
          </Routes>
          <Toaster />
        </MemoryRouter>
      </QueryClientProvider>,
    )

    await waitFor(() => expect(document.querySelector('[data-slot="changes-stat"]')?.textContent).toContain('+5'))
    expect(document.querySelector('[data-slot="changes-stat"]')?.textContent).toContain('−1')

    // Refetch fails with 409 while TanStack Query retains earlier `changes.data`: toolbar must show stored stat (+1 −0).
    changesStatus = 'refused'
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.runs.changes('r1') })
    })
    await waitFor(() => expect(document.querySelector('[data-slot="diff-file"][data-path="only.ts"]')).not.toBeNull())
    await waitFor(() => {
      const text = document.querySelector('[data-slot="changes-stat"]')?.textContent ?? ''
      expect(text).toContain('+1')
      expect(text).not.toContain('+5')
    })

    // An empty stored snapshot must also clear the stale live stat instead of falling back to retained changes.data.
    storedPatch = ''
    await act(async () => {
      await client.invalidateQueries({ queryKey: queryKeys.runs.all })
    })
    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 2, name: 'No changes recorded in stored snapshot' })).toBeTruthy(),
    )
    expect(document.querySelector('[data-slot="changes-stat"]')).toBeNull()
  })

  it('keeps Open in terminal enabled when /changes returns a 409 Git error on an existing worktree', async () => {
    stubFetch({
      'GET /api/v1/runs/r1': () => jsonResponse({ ...RUN, status: RUN_STATUS.done }),
      'GET /api/v1/runs/r1/changes': () => jsonResponse({ error: 'git diff exceeded 32 MiB output limit' }, 409),
      'GET /api/v1/runs/r1/result?includeDiff=1&maxChars=200000': () =>
        jsonResponse(storedResult({
          source: 'live',
          workspace: { kind: 'owned', state: 'available', branch: 'cez/abc12345' },
          diff: { state: 'unavailable', reason: 'unreadable', detail: 'diff exceeded 32 MiB' },
        })),
    })
    renderChangesRoute()

    await waitFor(() =>
      expect(screen.getByRole('heading', { level: 2, name: 'No changes to show' })).toBeTruthy(),
    )
    expect(toolbarAction('commit')?.disabled).toBe(true)
    expect(toolbarAction('push')?.disabled).toBe(true)
    expect(toolbarAction('create-pr')?.disabled).toBe(true)

    const more = await screen.findByRole('button', { name: 'More git actions' })
    fireEvent.pointerDown(more, { button: 0, ctrlKey: false, pointerType: 'mouse' })
    const terminalItem = await screen.findByRole('menuitem', { name: 'Open in terminal' })
    expect(terminalItem.getAttribute('aria-disabled')).toBeNull()
    fireEvent.keyDown(terminalItem, { key: 'Escape' })
  })
})
