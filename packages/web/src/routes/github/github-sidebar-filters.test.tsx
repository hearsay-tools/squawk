import { githubItemSchema } from '@open-mercato/cezar-api-client/contract/github'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { workspaceQueryKeys } from '@/api/query-keys'
import { summaryOf } from '@/test/run-summary-fixture'
import type { GithubData, GithubItem, GithubSearchData, HealthResponse, RunRecord } from '@open-mercato/cezar-api-client'

import { GithubRoute } from './github'
import { ListViewportResizeObserver } from './github-geometry.testkit'
import { rowLink } from './github.testkit'

/**
 * The GitHub view's filter chips through the real route: URL state, the task join,
 * the search-backed PR filters, their counts and reasons.
 */

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', ListViewportResizeObserver)
  Element.prototype.scrollIntoView = vi.fn()
  localStorage.clear()
  // The workspace-geometry effect runs inside a `main` (the test wraps one); desktop by default.
  setDesktop(true)
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const issue = (number: number, over: Partial<GithubItem> = {}): GithubItem => ({
  kind: 'issue', number, title: `Issue ${number}`, author: 'ada', createdAt: '2026-07-09T08:00:00.000Z',
  labels: [], body: '', url: `https://github.com/acme/demo/issues/${number}`, comments: 0, ...over,
})
const pr = (number: number, over: Partial<GithubItem> = {}): GithubItem => ({
  kind: githubItemSchema.shape.kind.enum.pr, number, title: `PR ${number}`, author: 'grace', createdAt: '2026-07-11T08:00:00.000Z',
  labels: [], body: '', url: `https://github.com/acme/demo/pull/${number}`, comments: 0, checks: null, ...over,
})
const run = (over: Record<string, unknown>) => ({ id: `r${Math.random()}`, title: 't', workflow: 'quick-task', task: 't', status: RUN_STATUS.done, createdAt: '2026-07-20T00:00:00Z', tokensUsed: 0, archived: false, steps: [], ...over }) as unknown as RunRecord

const GITHUB: GithubData = {
  available: true, repo: 'acme/demo', syncedAt: '2026-07-15T08:00:00.000Z', viewerLogin: 'Alice',
  issues: [
    issue(1, { assignees: ['alice'] }), issue(2, { assignees: ['bob'] }), issue(3), issue(4),
  ],
  prs: [pr(10, { author: 'alice' }), pr(11), pr(12)],
}
const HEALTH = {
  version: '0.0.0-test', projects: [], bootProject: 'default', repoRoot: '/repo', repo: { root: '/repo', branch: 'main' },
  checks: [], defaultRunner: 'claude', forge: { kind: 'github', available: true },
  capabilities: { localHandoff: true, settingsAdmin: true, remoteSettingsAdmin: false, tokenMetrics: true, tokenUsageMetrics: true, costMetrics: true, automations: false },
} as unknown as HealthResponse

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

interface Stub {
  gh?: GithubData
  runs?: RunRecord[] | 'error'
  uiState?: Record<string, unknown>
  /** `decoded query → response` for qualifier searches. */
  search?: ((query: string) => GithubSearchData | Response) | undefined
}

function stub(opts: Stub = {}) {
  const sent: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = String(input).replace('?archived=recent', '')
    sent.push(path)
    const method = init.method ?? 'GET'
    if (method !== 'GET') return json({})
    return githubResponse(path, opts) ?? cockpitResponse(path, opts) ?? json({})
  }))
  return sent
}

function githubResponse(path: string, opts: Stub): Response | undefined {
  if (path.includes('/run-summaries/archived')) return json({ runs: [], nextCursor: null, total: 0 })
  if (path.endsWith('/run-summaries')) return opts.runs === 'error' ? json({ error: 'boom' }, 400) : json((opts.runs ?? []).map(summaryOf))
  if (path.includes('/github/search')) {
    const q = decodeURIComponent((new URL(path, 'http://x').searchParams.get('q') ?? '').replace(/\+/g, ' '))
    const out = opts.search?.(q) ?? { available: true, items: [] }
    return out instanceof Response ? out : json(out)
  }
  if (path.startsWith('/api/v1/github/checks')) return json({ available: true, checks: {} })
  if (path.startsWith('/api/v1/github/comments/')) return json({ available: true, comments: [] })
  if (path === '/api/v1/github' || path.startsWith('/api/v1/github?')) return json(opts.gh ?? GITHUB)
}

function cockpitResponse(path: string, opts: Stub): Response | undefined {
  if (path === '/api/v1/ui-state') return json(opts.uiState ?? {})
  if (path === '/api/v1/workflows') return json({ workflows: [] })
  if (path === '/api/v1/runner-skills?runner=claude') return json({ runner: 'claude', skills: [], problems: [], source: 'live' })
  if (path === '/api/v1/providers/status') return json({ providers: [] })
  if (path === '/api/v1/health') return json(HEALTH)
  if (path.startsWith('/api/v1/models')) return json({ runner: 'claude', models: [], source: 'unavailable', stale: false })
}

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{pathname}{search}</output>
}

function renderAt(entry: string) {
  const client = createQueryClient()
  // The shell already read the registry. Even a stale entry must not cause another read here.
  client.setQueryData(workspaceQueryKeys.projects, { projects: [{ id: 'default', repoUrl: 'https://github.com/acme/demo' }] }, { updatedAt: 1 })
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <main data-slot="main"><Routes>
          <Route path="/github" element={<GithubRoute view="issues" />} />
          <Route path="/github/prs" element={<GithubRoute view="prs" />} />
          <Route path="/github/issues/:n" element={<GithubRoute view="issues" />} />
          <Route path="/github/prs/:n" element={<GithubRoute view="prs" />} />
        </Routes></main>
        <Where />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const numbers = () => [...document.querySelectorAll<HTMLElement>('[data-slot="gh-row"]')].map((row) => Number(row.dataset.number))
const where = () => screen.getByTestId('where').textContent
/** The detail link of a row. */
const openHref = async (number: number) =>
  rowLink(String(number)).getAttribute('href')
/** Open #`number` from the list: its item link. */
const openRowDetail = async (number: number) =>
  fireEvent.click(rowLink(String(number)))
function setDesktop(desktop: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: desktop && query === '(min-width: 48rem)', addEventListener() {}, removeEventListener() {} }))
}

describe('Issues filters in the URL', () => {
  it('?filter=assigned shows the viewer’s issues, survives a reload, and keeps the filter in row links', async () => {
    stub()
    const first = renderAt('/github?filter=assigned')
    await waitFor(() => expect(numbers()).toEqual([1]))
    expect(await openHref(1)).toBe('/github/issues/1?filter=assigned')
    first.unmount()
    renderAt('/github?filter=assigned')
    await waitFor(() => expect(numbers()).toEqual([1]))
  })

  it('an unknown value falls back to the whole list', async () => {
    stub()
    renderAt('/github?filter=nonsense')
    await waitFor(() => expect(numbers()).toEqual([1, 2, 3, 4]))
  })

  it('without a GitHub login, Assigned to me explains itself instead of showing everything', async () => {
    stub({ gh: { ...GITHUB, viewerLogin: undefined } })
    renderAt('/github?filter=assigned')
    await waitFor(() => expect(document.querySelector('[data-slot="gh-filter-gate"]')?.getAttribute('data-kind')).toBe('blocked'))
    expect(document.querySelector('[data-slot="gh-filter-gate"]')?.textContent).toContain('GitHub login unavailable')
    expect(numbers()).toEqual([])
  })

  it('with a GitHub App login, Assigned to me says that GitHub cannot assign issues to it', async () => {
    stub({ gh: { ...GITHUB, viewerLogin: 'acme-bot[bot]' } })
    renderAt('/github?filter=assigned')
    await waitFor(() => expect(document.querySelector('[data-slot="gh-filter-gate"]')?.textContent)
      .toContain('This project uses a GitHub App login. GitHub cannot assign issues to it.'))
    expect(numbers()).toEqual([])
  })

  it('with a GitHub App login, My PRs shows the pull requests of the App', async () => {
    stub({ gh: { ...GITHUB, viewerLogin: 'acme-bot[bot]', prs: [pr(10, { author: 'acme-bot[bot]' }), pr(11)] } })
    renderAt('/github/prs?filter=mine')
    await waitFor(() => expect(numbers()).toEqual([10]))
  })

  it('has-task / no-task join non-archived runs that reference an own-repo issue', async () => {
    const runs = [
      run({ issueNumber: 1 }),
      run({ issueNumber: 2, archived: true }),
      run({ referencedIssueUrl: 'https://github.com/other/repo/issues/3' }),
      run({ referencedIssueUrl: 'https://github.com/acme/demo/issues/4' }),
    ]
    stub({ runs })
    const has = renderAt('/github?filter=has-task')
    await waitFor(() => expect(numbers()).toEqual([1, 4]))
    has.unmount()
    renderAt('/github?filter=no-task')
    await waitFor(() => expect(numbers()).toEqual([2, 3]))
  })

  it.each([['has-task', 7], ['no-task', 8]] as const)('uses the shell repository for %s on closed hits with no open rows', async (filter, number) => {
    const sent = stub({
      gh: { ...GITHUB, issues: [], prs: [] },
      runs: [run({ referencedIssueUrl: issue(7).url }), run({ referencedIssueUrl: 'https://other.example/acme/demo/issues/8' })],
      search: q => ({ available: true, items: q === 'closed' ? [issue(7), issue(8)] : [] }),
    })
    renderAt(`/github?filter=${filter}&q=closed`)
    await screen.findByText('Found on GitHub')
    expect(numbers()).toEqual([number])
    expect(rowLink(number).nextElementSibling?.textContent).toBe(number === 7 ? 'Open task' : 'Start task')
    expect(sent).not.toContain('/api/v1/projects')
  })

  it('does not classify everything as "no task" while the runs are unavailable', async () => {
    stub({ runs: 'error' })
    renderAt('/github?filter=no-task')
    expect(await screen.findByText(/task list is unavailable/)).not.toBeNull()
    expect(numbers()).toEqual([])
  })

  it('Assigned to me is a sidebar filter only: the list has no assignee control', async () => {
    stub()
    renderAt('/github?filter=assigned')
    await waitFor(() => expect(numbers()).toEqual([1]))
    expect(screen.queryByRole('button', { name: /Assign/ })).toBeNull()
    // An `assignee` key in the URL is not a narrow: it changes nothing.
    cleanup()
    renderAt('/github?filter=all&assignee=bob')
    await waitFor(() => expect(numbers()).toEqual([1, 2, 3, 4]))
  })
})

describe('Pull request filters', () => {
  it('Mine matches the author login case-insensitively', async () => {
    stub()
    renderAt('/github/prs?filter=mine')
    await waitFor(() => expect(numbers()).toEqual([10]))
    expect(await openHref(10)).toBe('/github/prs/10?filter=mine')
  })

  it('Review requested renders the search HITS, including one past the open list, and opens its detail', async () => {
    const queries: string[] = []
    stub({
      search: (q) => {
        queries.push(q)
        return { available: true, items: [pr(12), pr(9999, { title: 'Far beyond the cap' })], truncated: true }
      },
    })
    renderAt('/github/prs?filter=review')
    await waitFor(() => expect(numbers()).toEqual([12, 9999]))
    expect(queries).toContain('is:open review-requested:@me')
    expect(document.querySelector('[data-slot="gh-filter-note"]')?.textContent).toContain('first 2 matches')
    await openRowDetail(9999)
    await waitFor(() => expect(where()).toBe('/github/prs/9999?filter=review'))
    expect(await screen.findByRole('heading', { name: /#9999 Far beyond the cap/ })).not.toBeNull()
  })

  it('Checks failing uses its own qualifier', async () => {
    const queries: string[] = []
    stub({ search: (q) => { queries.push(q); return { available: true, items: [pr(11)] } } })
    renderAt('/github/prs?filter=failing')
    await waitFor(() => expect(numbers()).toEqual([11]))
    expect(queries).toContain('is:open status:failure')
  })

  it('shows the reason, not an empty list, when the search is unavailable', async () => {
    stub({ search: () => ({ available: false, reason: 'rate limited', items: [] }) })
    renderAt('/github/prs?filter=review')
    expect(await screen.findByText(/rate limited/)).not.toBeNull()
    expect(numbers()).toEqual([])
  })

  it('a search-backed filter with zero hits says so and is not the "unfiltered" list', async () => {
    stub({ search: () => ({ available: true, items: [] }) })
    renderAt('/github/prs?filter=review')
    await screen.findByText(/match your filter/)
    expect(numbers()).toEqual([])
  })
})

describe('a blocked filter never lets the cross-state search leak rows', () => {
  const COUNT_QUERIES = new Set(['is:open review-requested:@me', 'is:open status:failure'])
  const type = (label: string, value: string) =>
    fireEvent.change(screen.getByRole('searchbox', { name: label }), { target: { value } })

  it('unavailable runs + typed text: no forge search, no Found on GitHub rows', async () => {
    const queries: string[] = []
    stub({
      runs: 'error',
      search: (q) => { queries.push(q); return { available: true, items: [issue(77, { title: 'Unrelated closed hit' })] } },
    })
    renderAt('/github?filter=no-task')
    await screen.findByText(/task list is unavailable/)
    vi.useFakeTimers()
    type('Search issues', 'unrelated')
    await act(async () => { await vi.advanceTimersByTimeAsync(900) })
    vi.useRealTimers()
    // The two qualifier searches behind the filter counts, and nothing for the typed text.
    expect(new Set(queries)).toEqual(COUNT_QUERIES)
    expect(document.querySelector('[data-slot="gh-search-hits"]')).toBeNull()
    expect(numbers()).toEqual([])
    expect(document.querySelector('[data-slot="gh-filter-gate"]')).not.toBeNull()
  })

  it('unknown identity + typed text behaves the same for Mine', async () => {
    const queries: string[] = []
    stub({ gh: { ...GITHUB, viewerLogin: undefined }, search: (q) => { queries.push(q); return { available: true, items: [pr(88)] } } })
    renderAt('/github/prs?filter=mine')
    await waitFor(() => expect(document.querySelector('[data-slot="gh-filter-gate"]')).not.toBeNull())
    vi.useFakeTimers()
    type('Search prs', 'anything')
    await act(async () => { await vi.advanceTimersByTimeAsync(900) })
    vi.useRealTimers()
    // The two qualifier searches behind the filter counts, and nothing for the typed text.
    expect(new Set(queries)).toEqual(COUNT_QUERIES)
    expect(numbers()).toEqual([])
  })

  it('normal cross-state search still works under an applicable filter', async () => {
    stub({ search: () => ({ available: true, items: [issue(1234, { title: 'Closed zebra', assignees: ['alice'] })] }) })
    renderAt('/github?filter=assigned')
    await waitFor(() => expect(numbers()).toEqual([1]))
    type('Search issues', 'zebra')
    await waitFor(() => expect(numbers()).toEqual([1234]))
  })
})

describe('a qualifier-selected PR stays open after it leaves the results', () => {
  const beyond = pr(9999, { title: 'Far beyond the cap' })
  const openBeyond = async (search: Stub['search']) => {
    stub({ search })
    renderAt('/github/prs?filter=review')
    await waitFor(() => expect(numbers()).toEqual([9999]))
    await openRowDetail(9999)
    expect(await screen.findByRole('heading', { name: /#9999 Far beyond the cap/ })).not.toBeNull()
  }

  it('survives a refresh that no longer returns it', async () => {
    let hits: GithubItem[] = [beyond]
    let searches = 0
    await openBeyond(() => {
      searches += 1
      return { available: true, items: hits }
    })
    const before = searches
    hits = []
    fireEvent.click(document.querySelector<HTMLButtonElement>('[data-slot="gh-refresh"]')!)
    // The refresh asks the qualifier search again, and its empty answer lands.
    await waitFor(() => expect(searches).toBeGreaterThan(before))
    await waitFor(() => expect(document.querySelector<HTMLButtonElement>('[data-slot="gh-refresh"]')?.disabled).toBe(false))
    expect(screen.getByRole('heading', { name: /#9999 Far beyond the cap/ })).not.toBeNull()
    expect(document.querySelector('[data-slot="gh-detail"] [data-action="gh-header-start"]')).not.toBeNull()
  })
})

describe('filter list (#622)', () => {
  it('desktop: named navigation with all four chips of each list', async () => {
    stub()
    renderAt('/github?filter=all')
    const ids = async (name: string) => {
      const group = await screen.findByRole('navigation', { name })
      return [...group.querySelectorAll('[data-gh-filter]')].map(row => row.getAttribute('data-gh-filter'))
    }
    expect(await ids('Issue filters')).toEqual(['all', 'assigned', 'no-task', 'has-task'])
    showPrs()
    expect(await ids('Pull request filters')).toEqual(['all-prs', 'review', 'mine', 'failing'])
  })

  it('phone: the title row refresh button reloads the list from GitHub', async () => {
    setDesktop(false)
    const sent = stub()
    renderAt('/github')
    await waitFor(() => expect(numbers()).toEqual([1, 2, 3, 4]))
    expect(sent.some((path) => path.includes('refresh=1'))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Refresh from GitHub' }))
    await waitFor(() => expect(sent.some((path) => path.includes('/github?') && path.includes('refresh=1'))).toBe(true))
  })
})

describe('the phone filter pills and entry rules (hearsay-tools/squawk#5169)', () => {
  it('Clear filters removes the narrows and keeps the sidebar filter and unrelated query keys', async () => {
    stub()
    renderAt('/github?origin=direct&filter=assigned&q=issue')
    await waitFor(() => expect(numbers()).toEqual([1]))
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }))
    await waitFor(() => expect(where()).toBe('/github?origin=direct&filter=assigned'))
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Clear filters' }).disabled).toBe(true)
  })

  it('bare /github on a phone is the All open issues under the filter pills; a pill swaps the list in place', async () => {
    setDesktop(false)
    stub({ uiState: { githubView: 'prs' } })
    renderAt('/github')
    // The list is on the first screen: no redirect to the remembered tab, no menu to pass.
    await waitFor(() => expect(numbers()).toEqual([1, 2, 3, 4]))
    expect(where()).toBe('/github')
    const pills = () => [...document.querySelectorAll<HTMLElement>('[data-slot="gh-filter-pills"] [data-gh-filter]')]
    expect(pills().map((pill) => pill.dataset.ghFilter)).toEqual(['all', 'assigned', 'no-task', 'has-task'])
    expect(pills().filter((pill) => pill.getAttribute('aria-current') === 'page').map((pill) => pill.dataset.ghFilter)).toEqual(['all'])
    for (const pill of pills()) expect(pill.className.split(/\s+/)).toEqual(expect.arrayContaining(['min-h-tap', 'shrink-0']))
    expect(document.querySelector('[data-slot="gh-filter-pills"]')!.className.split(/\s+/)).toContain('overflow-x-auto')
    await waitFor(() => expect(document.querySelector('[data-slot="gh-filter-pills"] [data-gh-filter="assigned"] [data-slot="gh-filter-count"]')?.textContent).toBe('1'))
    fireEvent.click(document.querySelector('[data-slot="gh-filter-pills"] [data-gh-filter="assigned"]')!)
    await waitFor(() => expect(numbers()).toEqual([1]))
    expect(where()).toBe('/github?filter=assigned')
    expect(document.querySelector('[data-slot="gh-filter-pills"] [data-gh-filter="assigned"]')?.getAttribute('aria-current')).toBe('page')
    expect(screen.queryByText('Back to filters')).toBeNull()
  })

  it('the phone pull-request pills lead with All open and keep the list narrows', async () => {
    setDesktop(false)
    stub()
    renderAt('/github/prs?q=fix')
    await waitFor(() => expect(document.querySelector('[data-slot="gh-filter-pills"]')).not.toBeNull())
    const pills = [...document.querySelectorAll<HTMLElement>('[data-slot="gh-filter-pills"] [data-gh-filter]')]
    expect(pills.map((pill) => pill.dataset.ghFilter)).toEqual(['all-prs', 'review', 'mine', 'failing'])
    expect(document.querySelector('[data-slot="gh-filter-pills"] [data-gh-filter="mine"]')?.getAttribute('href')).toBe('/github/prs?filter=mine&q=fix')
  })

  // A desktop window can hold a narrow page: `section-page.css` hides the pills beside the list.
  it('desktop keeps the filter pills for a narrow page', async () => {
    setDesktop(true)
    stub()
    renderAt('/github?filter=all')
    await waitFor(() => expect(numbers()).toEqual([1, 2, 3, 4]))
    expect(document.querySelector('[data-slot="gh-filter-pills"]')?.className.split(/\s+/)).not.toContain('section-picker')
  })

  it('the phone list header names the list and holds an icon Refresh; the search box and Labels share one line', async () => {
    setDesktop(false)
    stub()
    renderAt('/github?filter=no-task')
    await waitFor(() => expect(document.querySelector('[data-slot="gh-header"]')).not.toBeNull())
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Issues and pull requests')
    // Issues | Pull requests, then the view's filter pills, above the search line.
    const header = document.querySelector('[data-slot="gh-header"]')!
    expect([...header.children].map((child) => child.getAttribute('data-slot'))).toEqual(['gh-tabs', 'gh-filter-pills', 'gh-filter-toolbar'])
    expect([...header.querySelectorAll('[data-slot="gh-tabs"] a')].every((tab) => tab.className.split(/\s+/).includes('max-md:h-tap'))).toBe(true)
    const refresh = screen.getByRole('button', { name: 'Refresh from GitHub' })
    expect(refresh.getAttribute('data-slot')).toBe('gh-refresh')
    expect(refresh.textContent).toBe('')
    expect(document.querySelector('[data-slot="gh-page-actions"]')).toBeNull()
    expect(document.querySelector('[data-slot="page-shell-header"] [data-slot="gh-refresh"]')).not.toBeNull()
    expect(document.querySelector('[data-slot="gh-repo"]')).not.toBeNull()
    const toolbar = document.querySelector('[data-slot="gh-filter-toolbar"]')!
    expect(toolbar.className).not.toContain('flex-wrap')
    expect([...toolbar.querySelectorAll('input, button')].map((control) => control.getAttribute('data-slot')))
      .toEqual(['gh-search', 'gh-label-filter', 'gh-clear-filters'])
  })

  it('the desktop opens issues with or without an explicit filter, even with a saved PR preference', async () => {
    setDesktop(true)
    stub({ uiState: { githubView: 'prs' } })
    const explicit = renderAt('/github?filter=all')
    await waitFor(() => expect(numbers()).toEqual([1, 2, 3, 4]))
    expect(where()).toBe('/github?filter=all')
    explicit.unmount()
    renderAt('/github')
    await waitFor(() => expect(numbers()).toEqual([1, 2, 3, 4]))
    expect(where()).toBe('/github')
  })

  it('Back from an unfiltered issue on a phone returns to the bare list', async () => {
    setDesktop(false)
    stub()
    renderAt('/github/issues/2')
    const back = await screen.findByText('Back to the list')
    expect(back.closest('a')?.getAttribute('href')).toBe('/github')
  })

  it('bare /github/prs stays a list on a phone (deep links keep working)', async () => {
    setDesktop(false)
    stub()
    renderAt('/github/prs')
    await waitFor(() => expect(numbers()).toEqual([10, 11, 12]))
  })
})

function showPrs() {
  fireEvent.click(document.querySelector('[data-slot="gh-tabs"] a[href="/github/prs"]')!)
}

describe('Filter chips', () => {
  const row = (id: string) => document.querySelector<HTMLElement>(`[data-gh-filter="${id}"]`)!
  const count = (id: string) => row(id).querySelector('[data-slot="gh-filter-count"]')?.textContent

  it('lists the eight filters with counts, exact and lower-bound, and never a fake zero', async () => {
    stub({
      runs: [run({ issueNumber: 3 })],
      search: (q) => (q.includes('review')
        ? { available: true, items: [pr(12)] }
        : { available: false, reason: 'nope', items: [] }),
    })
    renderAt('/github?filter=all')
    await waitFor(() => expect(count('no-task')).toBe('3'))
    expect(count('assigned')).toBe('1')
    expect(count('has-task')).toBe('1')
    expect(count('all')).toBe('4')
    expect(row('all').getAttribute('aria-current')).toBe('page')
    expect(row('assigned').getAttribute('href')).toBe('/github?filter=assigned')
    showPrs()
    await waitFor(() => expect(count('review')).toBe('1'))
    expect(count('mine')).toBe('1')
    // A failed search is unknown, not zero.
    expect(count('failing')).toBeUndefined()
    expect(row('review').getAttribute('href')).toBe('/github/prs?filter=review')
  })

  // hearsay-tools/squawk#5027: one rule across Issues and Pull requests — a known zero prints
  // 0, an unknown count is a muted dash, so a blank never stands for either.
  it('prints a known zero as 0 in every row and marks an unknown count with a dash', async () => {
    stub({
      runs: [],
      search: (q) => (q.includes('review')
        ? { available: true, items: [] }
        : { available: false, reason: 'nope', items: [] }),
    })
    renderAt('/github?filter=all')
    await waitFor(() => expect(count('has-task')).toBe('0'))
    showPrs()
    await waitFor(() => expect(count('review')).toBe('0'))
    const unknown = row('failing').querySelector('[data-slot="gh-filter-count-unknown"]')
    expect(count('failing')).toBeUndefined()
    expect(unknown?.getAttribute('title')).toContain('Count not known')
    expect(unknown?.textContent).toBe('–count not known')
    expect(row('review').querySelector('[data-slot="gh-filter-count-unknown"]')).toBeNull()
  })

  it('reads N+ with an explanation when the search hit its cap', async () => {
    const hits = Array.from({ length: 50 }, (_, i) => pr(100 + i))
    stub({ search: () => ({ available: true, items: hits, truncated: true }) })
    renderAt('/github/prs?filter=failing')
    await waitFor(() => expect(count('failing')).toBe('50+'))
    expect(row('failing').querySelector('[data-slot="gh-filter-count"]')?.getAttribute('title')).toContain('at most 50')
    expect(row('failing').getAttribute('aria-current')).toBe('page')
  })

  it('disables the identity rows without a login and the task rows without runs', async () => {
    stub({ gh: { ...GITHUB, viewerLogin: undefined }, runs: 'error' })
    renderAt('/github')
    await waitFor(() => expect(row('assigned').getAttribute('aria-disabled')).toBe('true'))
    await waitFor(() => expect(row('has-task').getAttribute('aria-disabled')).toBe('true'))
    showPrs()
    await waitFor(() => expect(row('mine').getAttribute('aria-disabled')).toBe('true'))
    expect(row('review').getAttribute('aria-disabled')).toBeNull()
  })

  it('disables only Assigned to me for a GitHub App login', async () => {
    stub({ gh: { ...GITHUB, viewerLogin: 'acme-bot[bot]' } })
    renderAt('/github')
    await waitFor(() => expect(row('assigned').getAttribute('aria-disabled')).toBe('true'))
    showPrs()
    await waitFor(() => expect(row('mine').getAttribute('aria-disabled')).toBeNull())
  })

  it('shares the list request with the routed view instead of asking again', async () => {
    const sent = stub()
    renderAt('/github')
    await waitFor(() => expect(count('all')).toBe('4'))
    expect(sent.filter((p) => p.startsWith('/api/v1/github?')).length).toBe(1)
    // No request per PR: only the list, the runs, and the two qualifier searches.
    expect(sent.filter((p) => p.includes('/github/checks'))).toEqual([])
  })
})
