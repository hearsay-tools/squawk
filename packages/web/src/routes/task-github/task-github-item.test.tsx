import { githubItemSchema } from '@open-mercato/cezar-api-client/contract/github'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { onlineManager, QueryClientProvider, QueryObserver } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BesideProjectScope } from '@/api/project-scope-context'
import { createUsageStore } from '@/api/events'
import { useGlobalEvents } from '@/api/global-events'
import { useTaskRepoBase } from '@/api/queries-workspace'
import { createQueryClient } from '@/api/query-client'
import type { GithubItem, ProjectsResponse, RunRecord } from '@open-mercato/cezar-api-client'
import { AppearanceProvider } from '@/components/appearance-provider'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { ThemeProvider } from '@/components/theme-provider'
import { AppRoutes } from '@/routes'
import { summaryOf } from '@/test/run-summary-fixture'

/**
 * `/p/:projectId/tasks/:id/{issue,pr}/:n` (#692), one case per row of the spec's States table,
 * rendered through the real route map so the lazy route, the project scope and the header are the
 * ones the cockpit ships.
 */

/** The live event stream: only a test that mounts it has one. */
const stream = vi.hoisted(() => ({ emit: (_name: 'open' | 'error') => {} }))
vi.mock('@/api/live-workspace-source', () => ({ LiveWorkspaceSource: class {
  readyState = 0
  listeners = new Map<string, Array<(event: Event) => void>>()
  constructor() {
    stream.emit = (name) => {
      this.readyState = name === 'open' ? 1 : 0
      for (const listener of this.listeners.get(name) ?? []) listener(new Event(name))
    }
  }
  addEventListener(name: string, listener: (event: Event) => void) { this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener]) }
  removeEventListener() {}
  close() {}
} }))

const BOOT = 'boot'
const REPO = 'https://github.com/hearsay-tools/cezarion'

const HEALTH = {
  version: '0.0.0-test',
  repoRoot: '/home/u/cezar',
  repo: null,
  checks: [],
  defaultRunner: 'claude',
  forge: null,
  capabilities: { localHandoff: true, settingsAdmin: true, remoteSettingsAdmin: false, automations: false },
  projects: [{ id: BOOT, name: 'cezar' }],
  bootProject: BOOT,
}

const project = (id: string) => ({
  id,
  name: id,
  root: `/home/u/${id}`,
  addedAt: '',
  lastOpenedAt: '',
  source: 'local' as const,
  status: 'ok' as const,
  repoUrl: REPO,
})

const REGISTRY: ProjectsResponse = {
  projects: [project(BOOT), project('other'), project('third')],
  bootProject: BOOT,
  projectsDir: '~/cezar/projects',
}

const RUN = {
  id: 'r1',
  title: 'Do the thing',
  task: 'Do the thing',
  status: RUN_STATUS.done,
  createdAt: '2026-07-14T10:00:00Z',
  archived: false,
  workflow: 'quick-task',
  tokensUsed: 0,
  steps: [],
  prNumber: 5,
  issueNumber: 7,
}

const PR_5: GithubItem = {
  kind: githubItemSchema.shape.kind.enum.pr,
  number: 5,
  title: 'Ship the item tabs',
  author: 'grace',
  createdAt: '2026-09-30T08:00:00.000Z',
  labels: [],
  body: 'Adds a tab per linked item.',
  url: `${REPO}/pull/5`,
  comments: 0,
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

let paths: string[] = []
let run: Partial<RunRecord>
/** What the item route answers; `undefined` leaves it pending forever. */
let item: ((path: string) => Response) | undefined
/** What the list answers, which carries GitHub's current name; `undefined` leaves it pending forever. */
let list: ((path: string) => Response | Promise<Response>) | undefined
/** What the lazy checks route answers; `undefined` leaves it pending forever. */
let checks: ((path: string) => Response) | undefined

beforeEach(() => {
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  paths = []
  run = RUN
  item = undefined
  list = undefined
  checks = undefined
  localStorage.clear()
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input)
      paths.push(path)
      if (path === '/api/v1/health') return json(HEALTH)
      if (path === '/api/v1/projects') return json(REGISTRY)
      if (/^\/api\/v1\/(?:p\/[^/]+\/)?runs\/r1$/.test(path)) return json(run)
      if (path.includes('/github?limit=1') && list) return list(path)
      if (path.includes('/github/items/') && item) return item(path)
      if (path.includes('/github/checks') && checks) return checks(path)
      // Everything else stays pending: this file is about the item route, not the shell's data.
      return new Promise<never>(() => {})
    }),
  )
})

afterEach(() => {
  cleanup()
  onlineManager.setOnline(true)
  localStorage.clear()
  vi.unstubAllGlobals()
})

function NavigationProbe() {
  const location = useLocation()
  const navigate = useNavigate()
  return (
    <>
      <div data-testid="location" data-pathname={location.pathname} />
      <button onClick={() => navigate('/p/other/github/issues/7')}>Open GitHub issue</button>
      <button onClick={() => navigate('/p/other/tasks/r1/issue/7')}>Open task issue</button>
      <button onClick={() => navigate('/p/third/tasks/r1/pr/5')}>Open the third project’s PR tab</button>
      <button onClick={() => navigate('/p/other/tasks/r1/pr/5')}>Open the other project’s PR tab</button>
    </>
  )
}

function renderAt(entry: string) {
  const client = createQueryClient()
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <AppearanceProvider>
          <MemoryRouter initialEntries={[entry]}>
            <SidebarOriginProvider>
              <AppRoutes />
              <NavigationProbe />
            </SidebarOriginProvider>
          </MemoryRouter>
        </AppearanceProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  )
  return client
}

/** An element inside the item route, or null — never `undefined`, so `not.toBeNull()` means it. */
const inRoute = (selector: string) => document.querySelector(`[data-route="task-github-item"] ${selector}`)
const itemRequests = () => paths.filter((path) => path.includes('/github/items/'))
const tabRow = async () =>
  within(await waitFor(() => {
    const row = document.querySelector('[data-slot="run-tabs"]')
    if (!row) throw new Error('the header has not rendered yet')
    return row as HTMLElement
  }))

describe('TaskGithubItemRoute', () => {
  it.each(['issue', 'pr'] as const)('renders GitHub label colours on the task %s tab', async (kind) => {
    const number = kind === 'issue' ? 7 : 5
    item = () => json({
      available: true,
      item: { ...PR_5, kind, number, labels: ['bug', 'unknown'] },
      labelColors: { bug: 'd73a4a' },
    })
    renderAt(`/p/other/tasks/r1/${kind}/${number}`)
    await waitFor(() => expect(inRoute('[data-slot="gh-label"][data-label="bug"]')).not.toBeNull())
    const bug = inRoute('[data-slot="gh-label"][data-label="bug"]') as HTMLElement
    expect(bug.style.backgroundColor).toContain('215, 58, 74')
    expect((inRoute('[data-slot="gh-label"][data-label="unknown"]') as HTMLElement).style.backgroundColor).toBe('')
  })

  it.each([undefined, {}])('keeps labels neutral when the colour map is %j', async (labelColors) => {
    item = () => json({ available: true, item: { ...PR_5, labels: ['bug'] }, labelColors })
    renderAt('/p/other/tasks/r1/pr/5')
    await waitFor(() => expect(inRoute('[data-slot="gh-label"]')).not.toBeNull())
    const chip = inRoute('[data-slot="gh-label"]') as HTMLElement
    expect(chip.textContent).toBe('bug')
    expect(chip.style.backgroundColor).toBe('')
  })

  describe('Start task', () => {
    const issue: GithubItem = { ...PR_5, kind: 'issue', number: 7, url: `${REPO}/issues/7` }
    const action = (name: string) => inRoute(`[data-slot="gh-header-action"] [data-action="gh-header-${name}"]`)
    /** The tasks of the project, as the server lists them. */
    const serveTasks = (...tasks: Partial<RunRecord>[]) => {
      const originalFetch = globalThis.fetch
      vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (/\/run-summaries(\?|$)/.test(String(input))) return json(tasks.map((task) => summaryOf({ ...RUN, ...task })))
        if (String(input).includes('/github?')) return json({ available: true, repo: REPO.replace('https://github.com/', ''), syncedAt: '', issues: [issue], prs: [] })
        return originalFetch(input, init)
      }))
    }

    it.each([['issue', 7], ['pr', 5]] as const)('is on the %s tab, and the task of the tab does not count', async (kind, number) => {
      item = () => json({ available: true, item: kind === 'issue' ? issue : PR_5 })
      serveTasks({})
      renderAt(`/p/other/tasks/r1/${kind}/${number}`)
      await waitFor(() => expect((action('start') as HTMLButtonElement | null)?.disabled).toBe(false), { timeout: 10_000 })
      expect(action('view-task')).toBeNull()
      expect(paths.some((path) => path.endsWith('/workflows'))).toBe(false)
    })

    it.each([[RUN_STATUS.running, 'outline'], [RUN_STATUS.done, 'primary']])('with the task of the tab %s is a button of the kind %s', async (status, variant) => {
      run = { ...RUN, status }
      item = () => json({ available: true, item: issue })
      serveTasks(run)
      renderAt('/p/other/tasks/r1/issue/7')
      await waitFor(() => expect((action('start') as HTMLButtonElement | null)?.disabled).toBe(false), { timeout: 10_000 })
      expect((action('start') as HTMLElement).dataset.variant).toBe(variant)
    })

    it('shows another task that works on the issue', async () => {
      item = () => json({ available: true, item: issue })
      serveTasks({}, { id: 'r2', status: RUN_STATUS.running })
      renderAt('/p/other/tasks/r1/issue/7')
      await waitFor(() => expect(action('view-task')?.getAttribute('href')).toBe('/p/other/tasks/r2'), { timeout: 10_000 })
      expect(action('start')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: 'Open GitHub issue' }))
      await waitFor(() => expect(document.querySelector('[data-slot="gh-back-row"] [data-action="gh-header-view-task"]')).not.toBeNull(), { timeout: 10_000 })
    }, 20_000)
  })

  it('shows the detail skeleton under the header while the item loads', async () => {
    renderAt('/p/other/tasks/r1/pr/5')
    const tabs = await tabRow()
    expect(tabs.getByRole('link', { name: 'Pull request #5' }).getAttribute('aria-current')).toBe('page')
    await waitFor(() => expect(inRoute('[data-slot="task-github-loading"]')).not.toBeNull())
  })

  it('says why GitHub is unavailable and links the item out', async () => {
    item = () => json({ available: false, reason: 'gh is not installed' })
    renderAt('/p/other/tasks/r1/pr/5')
    expect(await screen.findByText('gh is not installed')).toBeTruthy()
    const link = screen.getByRole('link', { name: /open on GitHub/ })
    expect(link.getAttribute('href')).toBe(`${REPO}/pull/5`)
  })

  it('says the item was not found in the project repository', async () => {
    item = () => json({ available: true, item: null })
    renderAt('/p/other/tasks/r1/issue/7')
    expect(await screen.findByText('Issue #7 was not found in hearsay-tools/cezarion')).toBeTruthy()
  })

  it('refuses a number the task is not linked to, without asking GitHub', async () => {
    item = () => json({ available: true, item: PR_5 })
    renderAt('/p/other/tasks/r1/pr/99')
    expect(await screen.findByText('#99 is not linked to this task')).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Back to the session' }).getAttribute('href')).toBe('/p/other/tasks/r1')
    expect(itemRequests()).toEqual([])
  })

  describe('after the repository is renamed and the remote keeps the old name', () => {
    const NEW = 'https://github.com/hearsay-tools/squawk'
    const named = (repo: string) => json({ available: true, repo, issues: [], prs: [] })
    const links = (address: string) => ({ ...RUN, prNumber: undefined, issueNumber: undefined, pullRequestUrl: `${address}/pull/5`, referencedIssueUrl: `${address}/issues/7` })
    const nameRequests = () => paths.filter((path) => path.includes('/github?limit=1'))
    beforeEach(() => {
      run = links(NEW)
      item = (path) => json({ available: true, item: path.includes('/issue/') ? { ...PR_5, kind: 'issue', number: 7, url: `${NEW}/issues/7` } : PR_5 })
    })

    it.each([['issue', 7, 'Issue #7'], ['pr', 5, 'Pull request #5']] as const)('opens the %s of a direct visit once GitHub gives the name', async (kind, number, name) => {
      let answer!: (response: Response) => void
      list = () => new Promise((resolve) => { answer = resolve })
      renderAt(`/p/other/tasks/r1/${kind}/${number}`)
      await waitFor(() => expect(answer).toBeDefined())
      await waitFor(() => expect(inRoute('[data-slot="task-github-loading"]')).not.toBeNull())
      expect(screen.queryByText(/is not linked to this task/)).toBeNull()
      expect(itemRequests()).toEqual([])
      answer(named('hearsay-tools/squawk'))
      await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
      expect((await tabRow()).getByRole('link', { name }).getAttribute('aria-current')).toBe('page')
      expect(nameRequests()).toHaveLength(1)
    })

    it('says GitHub is unavailable when the name cannot be read, and Retry opens the item', async () => {
      // Another host has a pull request with the same number, and it comes first.
      run = { ...links(NEW), pullRequestUrl: 'https://git.example.com/a/b/pull/5', referencedPullRequestUrl: `${NEW}/pull/5` }
      list = () => json({ available: false, reason: 'gh auth token expired', issues: [], prs: [] })
      renderAt('/p/other/tasks/r1/pr/5')
      expect(await screen.findByText('gh auth token expired')).toBeTruthy()
      expect(screen.getByRole('link', { name: /open on GitHub/ }).getAttribute('href')).toBe(`${NEW}/pull/5`)
      expect(itemRequests()).toEqual([])
      list = () => named('hearsay-tools/squawk')
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
    })

    // The server can answer from a list it saved before the rename.
    const saved = (sync: object) => json({ available: true, repo: 'hearsay-tools/cezarion', issues: [], prs: [], sync })

    it('waits while the server refreshes a name saved before the rename', async () => {
      let answers = 0
      list = () => (answers++ === 0 ? saved({ status: 'refreshing', pollAfterMs: 50 }) : named('hearsay-tools/squawk'))
      const refusals: boolean[] = []
      const observer = new MutationObserver(() => refusals.push(document.body.textContent.includes('is not linked to this task')))
      observer.observe(document.body, { childList: true, subtree: true })
      renderAt('/p/other/tasks/r1/pr/5')
      await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
      observer.disconnect()
      expect(answers).toBe(2)
      expect(refusals).not.toContain(true)
    })

    it.each(['stale', 'rate-limited'])('offers Retry when the refresh of a saved name ended %s', async (status) => {
      let answers = 0
      list = () => (answers++ === 0 ? saved({ status: 'refreshing', pollAfterMs: 50 }) : saved({ status, error: 'GitHub did not answer' }))
      renderAt('/p/other/tasks/r1/pr/5')
      expect(await screen.findByText('GitHub did not answer')).toBeTruthy()
      expect(itemRequests()).toEqual([])
      list = () => named('hearsay-tools/squawk')
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
      expect(nameRequests().at(-1)).toContain('refresh=1')
    })

    it('forces a refresh only for Retry, not for the reads after a failure or a recovery', async () => {
      const failed = () => json({ available: false, reason: 'gh auth token expired', issues: [], prs: [] })
      list = failed
      const client = renderAt('/p/other/tasks/r1/pr/5')
      fireEvent.click(await screen.findByRole('button', { name: 'Retry' }))
      await waitFor(() => expect(nameRequests()).toHaveLength(2))
      await waitFor(() => expect((screen.getByRole('button', { name: 'Retry' }) as HTMLButtonElement).disabled).toBe(false))
      // What a login change does, for each state of the name.
      const reread = async (count: number) => {
        void client.invalidateQueries({ queryKey: ['other', 'github'] })
        await waitFor(() => expect(nameRequests()).toHaveLength(count))
      }
      await reread(3)
      await screen.findByRole('button', { name: 'Retry' })
      list = () => named('hearsay-tools/squawk')
      await reread(4)
      await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
      await reread(5)
      expect(nameRequests().map((path) => path.includes('refresh=1'))).toEqual([false, true, false, false, false])
    })

    describe('Retry', () => {
      // Only their order matters.
      const [OLD_LIST, NEW_LIST] = [1, 2].map((ms) => new Date(ms).toISOString())
      const at = (repo: string, sync: object) => json({ available: true, repo, issues: [], prs: [], sync })
      const retryButton = () => screen.getByRole('button', { name: 'Retry' }) as HTMLButtonElement
      let requests: Array<{ path: string; answer: (response: Response) => void }>
      const requestOf = (project: string, forced: boolean) =>
        requests.find(({ path }) => path.includes(`/p/${project}/`) && path.includes('refresh=1') === forced)
      /** The name cannot be read at first; every request after that waits for the test. */
      const renderUnavailable = async () => {
        requests = []
        list = () => json({ available: false, reason: 'gh auth token expired', issues: [], prs: [] })
        const client = renderAt('/p/other/tasks/r1/pr/5')
        await screen.findByText('gh auth token expired')
        list = (path) => new Promise((answer) => { requests.push({ path, answer }) })
        return client
      }
      function SecondObserver() {
        const { repoBase } = useTaskRepoBase(run as RunRecord)
        return <output data-testid="second">{JSON.stringify(repoBase)}</output>
      }

      it('stays on screen, with no request, when a part of the page that reads the name mounts after the failure', async () => {
        const client = await renderUnavailable()
        fireEvent.click(document.querySelector('[data-slot="run-activity-trigger"]')!)
        await waitFor(() => expect(document.querySelector('[data-slot="run-activity-popover"]')).not.toBeNull())
        expect(client.isFetching({ queryKey: ['other', 'github', 'repo-name'] })).toBe(0)
        expect(nameRequests()).toHaveLength(1)
        expect(inRoute('[data-slot="task-github-loading"]')).toBeNull()
        expect(screen.getByText('gh auth token expired')).toBeTruthy()
      })

      it('is not needed when a part of the page mounts one minute after the failure', async () => {
        await renderUnavailable()
        vi.useFakeTimers({ toFake: ['Date'] })
        try {
          vi.advanceTimersByTime(60_000)
          fireEvent.click(document.querySelector('[data-slot="run-activity-trigger"]')!)
          await waitFor(() => expect(requestOf('other', false)).toBeDefined())
          requestOf('other', false)!.answer(named('hearsay-tools/squawk'))
          await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
          expect(nameRequests()).toHaveLength(2)
        } finally {
          vi.useRealTimers()
        }
      })

      it('is not needed when the page opens again after the failure', async () => {
        await renderUnavailable()
        list = () => named('hearsay-tools/squawk')
        fireEvent.click(screen.getByRole('button', { name: 'Open GitHub issue' }))
        await waitFor(() => expect(document.querySelector('[data-slot="run-header"]')).toBeNull())
        fireEvent.click(screen.getByRole('button', { name: 'Open the other project’s PR tab' }))
        await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
        expect(nameRequests().map((path) => path.includes('refresh=1'))).toEqual([false, false])
      })

      it.each([
        ['an older list still refreshing', { status: 'refreshing', syncedAt: OLD_LIST, pollAfterMs: 60_000 }],
        ['an older list marked stale', { status: 'stale', syncedAt: OLD_LIST, error: 'GitHub did not answer' }],
        ['an older list marked fresh', { status: 'fresh', syncedAt: OLD_LIST }],
      ])('keeps the tab it opened when a read of a second observer brings %s later', async (_case, late) => {
        const client = await renderUnavailable()
        fireEvent.click(retryButton())
        await waitFor(() => expect(requestOf('other', true)).toBeDefined())
        // Both start a normal read while Retry runs: the second observer, then a login change.
        render(
          <QueryClientProvider client={client}>
            <BesideProjectScope projectId="other"><SecondObserver /></BesideProjectScope>
          </QueryClientProvider>,
        )
        void client.invalidateQueries({ queryKey: ['other', 'github'] })
        await waitFor(() => expect(requestOf('other', false)).toBeDefined())

        requestOf('other', true)!.answer(at('hearsay-tools/squawk', { status: 'fresh', syncedAt: NEW_LIST }))
        await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
        const lost: string[] = []
        const observer = new MutationObserver(() => {
          if (inRoute('[data-slot="gh-detail-inner"]') === null) lost.push(document.body.textContent)
        })
        observer.observe(document.body, { childList: true, subtree: true })
        for (const { path, answer } of requests) if (!path.includes('refresh=1')) answer(at('hearsay-tools/cezarion', late))
        await waitFor(() => expect(client.isFetching({ queryKey: ['other', 'github', 'repo-name'] })).toBe(0))
        observer.disconnect()

        expect(lost).toEqual([])
        expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull()
        expect((await tabRow()).getByRole('link', { name: 'Pull request #5' })).toBeTruthy()
        expect(screen.getByTestId('second').textContent).toContain('hearsay-tools/squawk')
      })

      it.each([
        ['the same time', { status: 'fresh', syncedAt: NEW_LIST }],
        ['no time', { status: 'fresh' }],
      ])('is replaced by a later answer with %s', async (_case, sync) => {
        const client = await renderUnavailable()
        list = () => at('hearsay-tools/squawk', { status: 'fresh', syncedAt: NEW_LIST })
        fireEvent.click(retryButton())
        await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
        list = () => at('hearsay-tools/cezarion', sync)
        void client.invalidateQueries({ queryKey: ['other', 'github', 'repo-name'] })
        expect(await screen.findByText('#5 is not linked to this task')).toBeTruthy()
      })

      it('fails at once offline, sends nothing later and does not hold back other reads', async () => {
        const client = await renderUnavailable()
        onlineManager.setOnline(false)
        const other = vi.fn(async () => 'read')
        const unrelated = new QueryObserver(client, { queryKey: ['unrelated'], queryFn: other })
        const unsubscribe = unrelated.subscribe(() => {})
        fireEvent.click(retryButton())
        await waitFor(() => expect(client.getMutationCache().getAll().at(-1)?.state.status).toBe('error'))
        await waitFor(() => expect(retryButton().disabled).toBe(false))
        expect(screen.getByText('Offline.')).toBeTruthy()
        expect(screen.queryByText('gh auth token expired')).toBeNull()
        expect(requests).toEqual([])
        expect(other).not.toHaveBeenCalled()

        onlineManager.setOnline(true)
        await waitFor(() => expect(unrelated.getCurrentResult().data).toBe('read'))
        unsubscribe()
        expect(requestOf('other', true)).toBeUndefined()
        await waitFor(() => expect(retryButton().disabled).toBe(false))
        fireEvent.click(retryButton())
        await waitFor(() => expect(requestOf('other', true)).toBeDefined())
      })

      it('ends a read that hangs, without holding back other reads after a reconnect', async () => {
        const client = await renderUnavailable()
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] })
        try {
          fireEvent.click(retryButton())
          await waitFor(() => expect(requestOf('other', true)).toBeDefined())
          expect(retryButton().disabled).toBe(true)
          onlineManager.setOnline(false)
          const unrelated = new QueryObserver(client, { queryKey: ['unrelated'], queryFn: async () => 'read' })
          const unsubscribe = unrelated.subscribe(() => {})
          onlineManager.setOnline(true)
          await waitFor(() => expect(unrelated.getCurrentResult().data).toBe('read'))
          unsubscribe()
          expect(client.isMutating()).toBe(1)

          await vi.advanceTimersByTimeAsync(45_000)
          expect(client.isMutating()).toBe(0)
          await waitFor(() => expect(retryButton().disabled).toBe(false))
          expect(screen.getByText('GitHub did not give the repository name in time.')).toBeTruthy()
        } finally {
          vi.useRealTimers()
        }
      })

      describe('and a read that hangs', () => {
        beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout'] }) })
        afterEach(() => {
          vi.restoreAllMocks()
          vi.useRealTimers()
        })
        const nameKey = ['other', 'github', 'repo-name']
        const forced = () => requests.filter(({ path }) => path.includes('refresh=1'))

        it('is usable after its own timeout while an ordinary read still runs', async () => {
          list = () => at('hearsay-tools/cezarion', { status: 'stale', syncedAt: OLD_LIST, error: 'GitHub did not answer' })
          const client = renderAt('/p/other/tasks/r1/pr/5')
          await screen.findByText('GitHub did not answer')
          requests = []
          list = (path) => new Promise((answer) => { requests.push({ path, answer }) })
          fireEvent.click(retryButton())
          await waitFor(() => expect(forced()).toHaveLength(1))
          await vi.advanceTimersByTimeAsync(20_000)
          void client.invalidateQueries({ queryKey: nameKey })
          await waitFor(() => expect(requestOf('other', false)).toBeDefined())
          await vi.advanceTimersByTimeAsync(26_000)
          expect(client.isMutating()).toBe(0)
          expect(client.isFetching({ queryKey: nameKey })).toBe(1)
          await waitFor(() => expect(retryButton().disabled).toBe(false))
          fireEvent.click(retryButton())
          await waitFor(() => expect(forced()).toHaveLength(2))
          forced()[1]!.answer(at('hearsay-tools/squawk', { status: 'fresh', syncedAt: NEW_LIST }))
          await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())

          await vi.advanceTimersByTimeAsync(45_000)
          expect(client.isFetching({ queryKey: nameKey })).toBe(0)
          expect(client.getQueryCache().find({ queryKey: nameKey, exact: false })?.state.status).toBe('error')
          expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull()
          expect((await tabRow()).getByRole('link', { name: 'Pull request #5' })).toBeTruthy()
        })

        it('ends with the page that asked, and leaves no timeout behind', async () => {
          requests = []
          list = (path) => new Promise((answer) => { requests.push({ path, answer }) })
          const cleared = vi.spyOn(globalThis, 'clearTimeout')
          const started = vi.spyOn(globalThis, 'setTimeout')
          const client = renderAt('/p/other/tasks/r1/pr/5')
          await waitFor(() => expect(requestOf('other', false)).toBeDefined())
          expect(started.mock.calls.map(([, ms]) => ms)).toContain(45_000)
          const timer = started.mock.results[started.mock.calls.findIndex(([, ms]) => ms === 45_000)]!.value
          fireEvent.click(screen.getByRole('button', { name: 'Open the third project’s PR tab' }))
          await waitFor(() => expect(cleared).toHaveBeenCalledWith(timer))
          await vi.advanceTimersByTimeAsync(45_000)
          expect(client.getQueryCache().find({ queryKey: nameKey, exact: false })?.state).toMatchObject({ fetchStatus: 'idle', error: null })
        })

        it('is offered when the first read of the name hangs', async () => {
          requests = []
          list = (path) => new Promise((answer) => { requests.push({ path, answer }) })
          renderAt('/p/other/tasks/r1/pr/5')
          await waitFor(() => expect(requestOf('other', false)).toBeDefined())
          await waitFor(() => expect(inRoute('[data-slot="task-github-loading"]')).not.toBeNull())
          await vi.advanceTimersByTimeAsync(45_000)
          expect(await screen.findByText('GitHub did not give the repository name in time.')).toBeTruthy()
          fireEvent.click(retryButton())
          await waitFor(() => expect(forced()).toHaveLength(1))
          forced()[0]!.answer(named('hearsay-tools/squawk'))
          await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
        })
      })

      it.each([
        ['fails', () => json({ available: false, reason: 'gh is not installed', issues: [], prs: [] }), 'gh is not installed'],
        ['gives a stale list', () => at('hearsay-tools/cezarion', { status: 'stale', syncedAt: OLD_LIST, error: 'GitHub did not answer' }), 'GitHub did not answer'],
      ])('shows its reason until a later read %s', async (_case, answer, reason) => {
        const client = await renderUnavailable()
        fireEvent.click(retryButton())
        await waitFor(() => expect(requestOf('other', true)).toBeDefined())
        expect(screen.getByText('gh auth token expired')).toBeTruthy()
        requestOf('other', true)!.answer(json({ available: false, reason: 'API rate limit exceeded', issues: [], prs: [] }))
        expect(await screen.findByText('API rate limit exceeded')).toBeTruthy()
        list = answer
        void client.invalidateQueries({ queryKey: ['other', 'github', 'repo-name'] })
        expect(await screen.findByText(reason)).toBeTruthy()
        expect(screen.queryByText('API rate limit exceeded')).toBeNull()
      })

      it('keeps the reason of its failure out of another project', async () => {
        await renderUnavailable()
        onlineManager.setOnline(false)
        fireEvent.click(retryButton())
        expect(await screen.findByText('Offline.')).toBeTruthy()
        onlineManager.setOnline(true)
        list = () => json({ available: false, reason: 'gh is not installed', issues: [], prs: [] })
        fireEvent.click(screen.getByRole('button', { name: 'Open the third project’s PR tab' }))
        expect(await screen.findByText('gh is not installed')).toBeTruthy()
        expect(screen.queryByText('Offline.')).toBeNull()
      })

      it('stays with the project it was pressed in', async () => {
        await renderUnavailable()
        fireEvent.click(retryButton())
        await waitFor(() => expect(requestOf('other', true)).toBeDefined())
        fireEvent.click(screen.getByRole('button', { name: 'Open the third project’s PR tab' }))
        await waitFor(() => expect(requestOf('third', false)).toBeDefined())
        expect(requestOf('third', true)).toBeUndefined()
        requestOf('other', true)!.answer(named('hearsay-tools/squawk'))
        requestOf('third', false)!.answer(named('hearsay-tools/cezarion'))
        expect(await screen.findByText('#5 is not linked to this task')).toBeTruthy()

        fireEvent.click(screen.getByRole('button', { name: 'Open the other project’s PR tab' }))
        await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
        expect(requests.filter(({ path }) => path.includes('refresh=1'))).toHaveLength(1)
      })
    })

    describe('and the name gets old while the page is open', () => {
      const FIVE_MINUTES = 5 * 60_000
      const OLD_NAME = 'GitHub gave the repository name more than 5 minutes ago.'
      const NOT_LINKED = '#5 is not linked to this task'
      const fresh = (repo: string) => json({ available: true, repo, issues: [], prs: [], sync: { status: 'fresh' } })
      const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms) })
      function LiveEvents() {
        useGlobalEvents(createUsageStore())
        return null
      }
      const reconnect = async () => {
        const reads = () => paths.filter((path) => path.endsWith('/runs/r1')).length
        const before = reads()
        await act(async () => { stream.emit('error'); stream.emit('open') })
        await waitFor(() => expect(reads()).toBeGreaterThan(before))
      }
      beforeEach(() => {
        vi.useFakeTimers({ shouldAdvanceTime: true, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
        list = () => fresh('hearsay-tools/cezarion')
      })
      afterEach(() => { vi.useRealTimers() })

      it.each([['with', reconnect], ['without', async () => {}]])('offers Retry %s a reconnect, asks nothing by itself, and Retry opens the item', async (_case, meanwhile) => {
        const client = renderAt('/p/other/tasks/r1/pr/5')
        render(<QueryClientProvider client={client}><LiveEvents /></QueryClientProvider>)
        await act(async () => { stream.emit('open') })
        expect(await screen.findByText(NOT_LINKED)).toBeTruthy()
        list = () => fresh('hearsay-tools/squawk')
        await meanwhile()
        await pass(FIVE_MINUTES - 60_000)
        expect(screen.getByText(NOT_LINKED)).toBeTruthy()

        await pass(60_000)
        expect(screen.getByText(OLD_NAME)).toBeTruthy()
        expect(screen.queryByText(NOT_LINKED)).toBeNull()
        await pass(3 * FIVE_MINUTES)
        expect(nameRequests()).toHaveLength(1)

        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
        expect(nameRequests()).toHaveLength(2)
        expect(nameRequests()[1]).toContain('refresh=1')
      })

      it('stops confirming the name with no other render and no request', async () => {
        const client = createQueryClient()
        const { result } = renderHook(() => useTaskRepoBase(run as RunRecord), {
          wrapper: ({ children }) => (
            <QueryClientProvider client={client}><BesideProjectScope projectId="other">{children}</BesideProjectScope></QueryClientProvider>
          ),
        })
        await waitFor(() => expect(result.current.name).toMatchObject({ confirmed: true, failure: undefined }))
        const asked = paths.length
        await pass(FIVE_MINUTES)
        expect(result.current.name).toMatchObject({ confirmed: false, failure: OLD_NAME })
        await pass(3 * FIVE_MINUTES)
        expect(paths).toHaveLength(asked)
      })

      it('gives the reason of a failed Retry, and refuses the link again once Retry confirms the name', async () => {
        renderAt('/p/other/tasks/r1/pr/5')
        await screen.findByText(NOT_LINKED)
        await pass(FIVE_MINUTES)
        list = () => json({ available: false, reason: 'gh auth token expired', issues: [], prs: [] })
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        expect(await screen.findByText('gh auth token expired')).toBeTruthy()
        list = () => fresh('hearsay-tools/cezarion')
        fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
        expect(await screen.findByText(NOT_LINKED)).toBeTruthy()
      })

      it('waits for the read of a page that opens again', async () => {
        renderAt('/p/other/tasks/r1/pr/5')
        await screen.findByText(NOT_LINKED)
        fireEvent.click(screen.getByRole('button', { name: 'Open the third project’s PR tab' }))
        await waitFor(() => expect(nameRequests()).toHaveLength(2))
        await pass(FIVE_MINUTES)
        let answer!: (response: Response) => void
        list = () => new Promise((resolve) => { answer = resolve })
        fireEvent.click(screen.getByRole('button', { name: 'Open the other project’s PR tab' }))
        await waitFor(() => expect(answer).toBeDefined())
        await waitFor(() => expect(inRoute('[data-slot="task-github-loading"]')).not.toBeNull())
        expect(screen.queryByText(OLD_NAME)).toBeNull()
        answer(fresh('hearsay-tools/squawk'))
        await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
      })

      it('keeps a tab that the name proved', async () => {
        list = () => fresh('hearsay-tools/squawk')
        renderAt('/p/other/tasks/r1/pr/5')
        await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
        await pass(FIVE_MINUTES)
        expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull()
        expect((await tabRow()).getByRole('link', { name: 'Pull request #5' })).toBeTruthy()
        expect(nameRequests()).toHaveLength(1)
      })

      it('still refuses a link on another host', async () => {
        run = { ...links(NEW), pullRequestUrl: 'https://git.example.com/hearsay-tools/squawk/pull/5' }
        renderAt('/p/other/tasks/r1/pr/5')
        await waitFor(() => expect(nameRequests()).toHaveLength(1))
        expect(await screen.findByText(NOT_LINKED)).toBeTruthy()
        await pass(FIVE_MINUTES)
        expect(screen.getByText(NOT_LINKED)).toBeTruthy()
        expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull()
      })
    })

    it('refuses a link of another repository once the name is confirmed', async () => {
      list = () => json({ available: true, repo: 'hearsay-tools/cezarion', issues: [], prs: [], sync: { status: 'fresh' } })
      renderAt('/p/other/tasks/r1/pr/5')
      expect(await screen.findByText('#5 is not linked to this task')).toBeTruthy()
    })

    it('keeps the tab when a later read of the name fails', async () => {
      list = () => named('hearsay-tools/squawk')
      const client = renderAt('/p/other/tasks/r1/pr/5')
      await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
      list = () => json({ available: false, reason: 'offline', issues: [], prs: [] })
      await client.invalidateQueries({ queryKey: ['other', 'github', 'repo-name'] })
      expect(nameRequests()).toHaveLength(2)
      expect((await tabRow()).getByRole('link', { name: 'Pull request #5' })).toBeTruthy()
      expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull()
    })

    it('does not use the late name of one project in the next', async () => {
      const answers = new Map<string, (response: Response) => void>()
      list = (path) => new Promise((resolve) => { answers.set(path.split('/')[4]!, resolve) })
      renderAt('/p/other/tasks/r1/pr/5')
      await waitFor(() => expect(answers.has('other')).toBe(true))
      fireEvent.click(screen.getByRole('button', { name: 'Open the third project’s PR tab' }))
      await waitFor(() => expect(answers.has('third')).toBe(true))
      answers.get('other')!(named('hearsay-tools/squawk'))
      answers.get('third')!(named('hearsay-tools/cezarion'))
      expect(await screen.findByText('#5 is not linked to this task')).toBeTruthy()
      expect(itemRequests()).toEqual([])
    })

    it.each([
      ['the current name on the remote', REPO, true],
      ['another host', 'https://git.example.com/hearsay-tools/squawk', false],
    ])('asks for no name with %s', async (_case, address, linked) => {
      run = links(address)
      renderAt('/p/other/tasks/r1/pr/5')
      if (linked) await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
      else expect(await screen.findByText('#5 is not linked to this task')).toBeTruthy()
      expect(nameRequests()).toEqual([])
    })
  })

  it('shows a failed request inline and retries with refresh=1', async () => {
    item = (path) => (path.endsWith('refresh=1') ? json({ available: true, item: PR_5 }) : json({ error: 'boom' }, 500))
    renderAt('/p/other/tasks/r1/pr/5')
    // The client retries a 5xx once on its own (query-client.ts), so the error lands after a backoff.
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }, { timeout: 5000 }))
    await waitFor(() => expect(itemRequests()).toContain('/api/v1/p/other/github/items/pr/5?refresh=1'))
    await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
  })

  it('renders the shared detail with no back link and no PR sub-nav', async () => {
    item = () => json({ available: true, item: PR_5 })
    renderAt('/p/other/tasks/r1/pr/5')
    await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
    expect(screen.getByRole('heading', { name: /Ship the item tabs/ })).toBeTruthy()
    expect(document.querySelector('[data-slot="gh-back"]')).toBeNull()
    expect(document.querySelector('nav[aria-label="Pull request detail"]')).toBeNull()
    expect(document.querySelector('[data-slot="gh-files-changed"]')).not.toBeNull()
    expect((await tabRow()).getByRole('link', { name: 'Pull request #5' }).getAttribute('aria-current')).toBe('page')
    expect(itemRequests()).toEqual(['/api/v1/p/other/github/items/pr/5'])
  })

  it('asks the new project again when the same number opens in another project', async () => {
    item = () => json({ available: true, item: PR_5 })
    renderAt('/p/other/tasks/r1/pr/5')
    await waitFor(() => expect(itemRequests()).toContain('/api/v1/p/other/github/items/pr/5'))
    fireEvent.click(screen.getByRole('button', { name: 'Open the third project’s PR tab' }))
    await waitFor(() => expect(itemRequests()).toContain('/api/v1/p/third/github/items/pr/5'))
  })

  it('files a Retry answer under the project it was asked in, after a project switch', async () => {
    let releaseRetry: (() => void) | undefined
    item = (path) => {
      if (path.startsWith('/api/v1/p/third/')) return json({ available: true, item: { ...PR_5, title: 'The third project’s PR' } })
      if (!path.endsWith('refresh=1')) return json({ error: 'boom' }, 500)
      // Held open: the user switches projects before this answer lands.
      return new Promise<Response>((resolve) => {
        releaseRetry = () => resolve(json({ available: true, item: { ...PR_5, title: 'The other project’s PR' } }))
      }) as unknown as Response
    }
    const client = renderAt('/p/other/tasks/r1/pr/5')
    fireEvent.click(await screen.findByRole('button', { name: 'Retry' }, { timeout: 5000 }))
    await waitFor(() => expect(releaseRetry).toBeDefined())
    fireEvent.click(screen.getByRole('button', { name: 'Open the third project’s PR tab' }))
    expect(await screen.findByRole('heading', { name: /The third project’s PR/ })).toBeTruthy()

    expect(client.isMutating()).toBe(1)
    releaseRetry!()
    // The Retry settles only after it has filed its answer in the cache.
    await waitFor(() => expect(client.isMutating()).toBe(0))
    expect(screen.getByRole('heading', { name: /The third project’s PR/ })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: /The other project’s PR/ })).toBeNull()

    // And the project it was asked in has it: back there, the answer shows without a new request.
    const before = itemRequests().length
    fireEvent.click(screen.getByRole('button', { name: 'Open the other project’s PR tab' }))
    expect(await screen.findByRole('heading', { name: /The other project’s PR/ })).toBeTruthy()
    expect(itemRequests().length).toBe(before)
  })

  it('hydrates the PR’s checks badge, linking to its checks on GitHub', async () => {
    // The item route answers `checks: null` (forge/github.ts); the badge comes from the lazy
    // checks route, exactly as in the GitHub view.
    item = () => json({ available: true, item: { ...PR_5, checks: null } })
    checks = () => json({ available: true, checks: { 5: 'passing' } })
    renderAt('/p/other/tasks/r1/pr/5')
    const badge = await waitFor(() => {
      const found = inRoute('[data-slot="gh-checks"]')
      if (!found) throw new Error('no checks badge yet')
      return found
    })
    expect(badge.getAttribute('data-checks')).toBe('passing')
    expect(badge.getAttribute('href')).toBe(`${REPO}/pull/5/checks`)
    expect(paths).toContain('/api/v1/p/other/github/checks?prs=5')
  })

  it('falls back to the item’s own rollup when checks are unavailable, like the GitHub view', async () => {
    item = () => json({ available: true, item: { ...PR_5, checks: 'failing' } })
    checks = () => json({ available: false, reason: 'gh is not installed' })
    renderAt('/p/other/tasks/r1/pr/5')
    await waitFor(() => expect(paths).toContain('/api/v1/p/other/github/checks?prs=5'))
    await waitFor(() => expect(inRoute('[data-slot="gh-checks"]')?.getAttribute('data-checks')).toBe('failing'))
  })

  it('asks for no checks on an issue tab', async () => {
    item = () => json({ available: true, item: { ...PR_5, kind: 'issue', number: 7, url: `${REPO}/issues/7` } })
    checks = () => json({ available: true, checks: {} })
    renderAt('/p/other/tasks/r1/issue/7')
    await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
    expect(paths.filter((path) => path.includes('/github/checks'))).toEqual([])
  })

  it('retries an unavailable answer past the item cache and renders the item', async () => {
    // A gh/auth/transport failure is a 200 `{ available: false }`, cached for a minute client-side;
    // Retry must ask gh again (refresh=1) rather than wait that out.
    item = (path) =>
      path.endsWith('refresh=1')
        ? json({ available: true, item: PR_5 })
        : json({ available: false, reason: 'gh auth token expired' })
    renderAt('/p/other/tasks/r1/pr/5')
    expect(await screen.findByText('gh auth token expired')).toBeTruthy()
    // The way out to github.com stays beside the retry.
    expect(screen.getByRole('link', { name: /open on GitHub/ }).getAttribute('href')).toBe(`${REPO}/pull/5`)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    await waitFor(() => expect(itemRequests()).toContain('/api/v1/p/other/github/items/pr/5?refresh=1'))
    await waitFor(() => expect(inRoute('[data-slot="gh-detail-inner"]')).not.toBeNull())
    expect(screen.queryByText('gh auth token expired')).toBeNull()
  })
})
