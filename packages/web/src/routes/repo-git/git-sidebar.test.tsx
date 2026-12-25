import { worktreeInfoSchema } from '@open-mercato/cezar-api-client/contract/repo'
import { QueryClientProvider } from '@tanstack/react-query'
import { Suspense, lazy, type ComponentType } from 'react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { workspaceQueryKeys } from '@/api/queries'
import type { HealthResponse, RepoBranchesResponse, RepoResponse, WorktreesResponse } from '@open-mercato/cezar-api-client'
import { Toaster, resetToasts } from '@/components/ui/toaster'

import { GitSidebar } from './git-sidebar'
import { RepoGitRoute } from './repo-git'
import { RepoGitLoading } from './repo-git-loading'

/**
 * The Git view's sidebar and phone pill strip (issue 06 §3, #622): the checkout block (branch menu,
 * Pull, base-branch picker, the issue 08 freshness line, uncommitted warning) and the sections
 * Recently on main, Not landed, Cleanup and All branches. No task-worktree list.
 */

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  setDesktop(true)
})
afterEach(() => {
  act(() => resetToasts())
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function setDesktop(desktop: boolean) {
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: desktop && query === '(min-width: 48rem)', addEventListener() {}, removeEventListener() {} }))
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const REPO: RepoResponse = {
  info: { root: '/repo', branch: 'main', remote: 'git@github.com:acme/demo.git' },
  status: [],
  log: [{ hash: 'abc1234', subject: 'feat: add the thing', author: 'Ada', when: '5 minutes ago', at: new Date(Date.now() - 5 * 60_000).toISOString() }],
  branches: ['feature', 'main'],
  baseBranch: null,
  tracking: null,
}

const WORKTREES: WorktreesResponse = {
  worktrees: [{ runId: 'r1', title: 'A task', status: worktreeInfoSchema.shape.status.enum.done, branch: 'cez/r1', sizeBytes: 4.2 * 1024 ** 3, finishedAt: null, reclaimable: true, pastKeep: false, reclaimBlocker: null }],
  totalBytes: 4.2 * 1024 ** 3,
  keep: 20,
}

const BRANCHES: RepoBranchesResponse = {
  base: 'main',
  prStateKnown: true,
  branches: [],
  counts: { notLanded: 3, cleanup: 23 },
}

interface Sent { method: string; path: string; body: unknown }

function stub(overrides: Record<string, () => Response | Promise<Response>> = {}) {
  const sent: Sent[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = String(input)
    const method = init.method ?? 'GET'
    sent.push({ method, path, body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
    const override = overrides[`${method} ${path}`]
    if (override) return override()
    if (method !== 'GET') return json({})
    if (path.endsWith('/worktrees')) return json(WORKTREES)
    if (path.endsWith('/repo/branches/counts')) return json({ base: BRANCHES.base, prStateKnown: BRANCHES.prStateKnown, counts: BRANCHES.counts, allBranches: 2 })
    if (path.endsWith('/repo/branches')) return json(BRANCHES)
    if (path.endsWith('/repo')) return json(REPO)
    if (path.endsWith('/repo/changes')) return json({ files: [], stat: { adds: 0, dels: 0, files: 0 } })
    if (path.endsWith('/open-targets')) return json({ targets: [] })
    if (path.endsWith('/health')) return json({ version: 't', projects: [], bootProject: 'default', repoRoot: '/repo', repo: REPO.info, checks: [], defaultRunner: 'claude', forge: null, capabilities: {} })
    return json({})
  }))
  return sent
}

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{pathname}{search}</output>
}

function renderSidebar(entry = '/git', scope = 'default') {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[entry]}>
        <GitSidebar scope={scope} />
        <Where />
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

function renderRoute(entry: string) {
  return render(
    <QueryClientProvider client={createQueryClient()}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/git" element={<RepoGitRoute section="main" />} />
          <Route path="/git/commits" element={<RepoGitRoute section="main" />} />
          <Route path="/git/commits/:sha" element={<RepoGitRoute section="main" />} />
          <Route path="/git/not-landed" element={<RepoGitRoute section="not-landed" />} />
          <Route path="/git/cleanup" element={<RepoGitRoute section="cleanup" />} />
          <Route path="/git/branches" element={<RepoGitRoute section="branches" />} />
          <Route path="/git/changes" element={<RepoGitRoute section="changes" />} />
        </Routes>
        <Where />
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  )
}

const q = (selector: string) => document.querySelector<HTMLElement>(selector)
const qa = (selector: string) => [...document.querySelectorAll<HTMLElement>(selector)]
const sectionRows = (root = '[data-slot="git-sections"]') => qa(`${root} a[data-git-section]`).map((row) => ({
  section: row.dataset.gitSection,
  text: row.querySelector('[data-slot="git-section-label"]')?.textContent,
  count: row.querySelector('[data-slot="git-section-count"]')?.textContent ?? null,
  href: row.getAttribute('href'),
  current: row.getAttribute('aria-current'),
}))

/** Radix opens its menus on pointerdown, not click. */
function openMenu(trigger: HTMLElement) {
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' })
}

describe('GitSidebar', () => {
  it('shows the checkout block, then Recently on main, Not landed, Cleanup and All branches with their counts', async () => {
    stub()
    renderSidebar()
    await waitFor(() => expect(q('[data-slot="git-checkout"]')).not.toBeNull())
    expect(q('[data-slot="git-checkout-branch"]')?.textContent).toBe('main')
    expect(q('[data-action="repo-pull"]')?.textContent).toBe('Pull')
    expect(q('[data-slot="base-branch-picker"]')?.textContent).toBe('New tasks start frommain')
    await waitFor(() => expect(sectionRows()[2]?.count).toBe('4.2 GB'))
    await waitFor(() => expect(sectionRows()[1]?.count).toBe('3'))
    expect(sectionRows()).toEqual([
      { section: 'main', text: 'Recently on main', count: null, href: '/git', current: 'page' },
      { section: 'not-landed', text: 'Not landed', count: '3', href: '/git/not-landed', current: null },
      { section: 'cleanup', text: 'Cleanup', count: '4.2 GB', href: '/git/cleanup', current: null },
      { section: 'branches', text: 'All branches', count: '2', href: '/git/branches', current: null },
    ])
  })

  it('reads only the branch counts, never the full classification (hearsay-tools/cezarion#2029)', async () => {
    const sent = stub()
    renderSidebar()
    await waitFor(() => expect(sectionRows()[1]?.count).toBe('3'))
    expect(sent.some((request) => request.path === '/api/v1/repo/branches/counts')).toBe(true)
    expect(sent.some((request) => request.path === '/api/v1/repo/branches')).toBe(false)
  })

  it.each([
    ['/git', 'main'],
    ['/git/commits', 'main'],
    ['/git/commits/abc1234', 'main'],
    ['/git/not-landed', 'not-landed'],
    ['/git/cleanup', 'cleanup'],
    ['/git/branches', 'branches'],
    ['/p/beta/git/branches', 'branches'],
  ])('lights the open section on %s', async (entry, section) => {
    stub()
    renderSidebar(entry)
    await waitFor(() => expect(q('[data-slot="git-sections"]')).not.toBeNull())
    expect(qa('[data-slot="git-sections"] a[aria-current="page"]').map((row) => row.dataset.gitSection)).toEqual([section])
  })

  it('the uncommitted files each link into /git/changes, and light no section there', async () => {
    stub({ 'GET /api/v1/repo': () => json({ ...REPO, status: [{ status: 'M', path: 'a' }, { status: '??', path: 'b' }, { status: 'M', path: 'c' }] }) })
    renderSidebar('/git/changes')
    await waitFor(() => expect(q('[data-slot="git-uncommitted"]')).not.toBeNull())
    const link = q('[data-slot="git-uncommitted"]')!
    expect(link.textContent).toBe('3 uncommitted files')
    expect(link.getAttribute('href')).toBe('/git/changes')
    expect(qa('[data-slot="git-sections"] a[aria-current="page"]')).toHaveLength(0)
  })

  it('the uncommitted entry is the current page on /git/changes only', async () => {
    const dirty = { 'GET /api/v1/repo': () => json({ ...REPO, status: [{ status: 'M', path: 'a' }] }) }
    stub(dirty)
    renderSidebar('/git/changes')
    await waitFor(() => expect(q('[data-slot="git-uncommitted"]')).not.toBeNull())
    const link = q('[data-slot="git-uncommitted"]')!
    expect(link.getAttribute('aria-current')).toBe('page')
    expect(link.className).toContain('bg-sidebar-row-selected')
    cleanup()
    stub(dirty)
    renderSidebar('/git')
    await waitFor(() => expect(q('[data-slot="git-uncommitted"]')).not.toBeNull())
    expect(q('[data-slot="git-uncommitted"]')!.getAttribute('aria-current')).toBeNull()
  })

  it('a clean checkout shows no uncommitted line', async () => {
    stub()
    renderSidebar()
    await waitFor(() => expect(q('[data-slot="git-checkout"]')).not.toBeNull())
    expect(q('[data-slot="git-uncommitted"]')).toBeNull()
  })

  it('outside a git repository the sections still render, so the sidebar is never empty', async () => {
    stub({ 'GET /api/v1/repo': () => json({ info: null, status: [], log: [], branches: [], baseBranch: null, tracking: null }) })
    renderSidebar()
    await waitFor(() => expect(sectionRows()[2]?.count).toBe('4.2 GB'))
    expect(q('[data-slot="git-checkout"]')).toBeNull()
    expect(sectionRows().map((row) => row.text)).toEqual(['Recent commits', 'Not landed', 'Cleanup', 'All branches'])
    expect(sectionRows()[3]?.count).toBeNull()
  })

  it('Cleanup counts the safe-to-delete branches when the worktree sizes degrade', async () => {
    stub({ 'GET /api/v1/worktrees': () => json({ ...WORKTREES, totalBytes: null }) })
    renderSidebar()
    await waitFor(() => expect(sectionRows()[2]?.count).toBe('23'))
  })

  it('draws no Not landed count for a known zero', async () => {
    stub({ 'GET /api/v1/repo/branches/counts': () => json({ base: 'main', prStateKnown: true, counts: { notLanded: 0, cleanup: 0 }, allBranches: 2 }) })
    renderSidebar()
    await waitFor(() => expect(sectionRows()[2]?.count).toBe('4.2 GB'))
    expect(sectionRows()[1]?.count).toBeNull()
  })

  it('holds the checkout block\'s place and draws no section until /repo first answers', async () => {
    let answer: (response: Response) => void = () => {}
    stub({ 'GET /api/v1/repo': () => new Promise<Response>((resolve) => { answer = resolve }) })
    renderSidebar()
    await waitFor(() => expect(q('[data-slot="git-checkout-placeholder"]')).not.toBeNull())
    // Drawing the sections now would slide them down when the block mounts above them.
    expect(q('[data-slot="git-sections"]')).toBeNull()
    await act(async () => answer(json(REPO)))
    await waitFor(() => expect(q('[data-slot="git-checkout"]')).not.toBeNull())
    expect(q('[data-slot="git-checkout-placeholder"]')).toBeNull()
    expect(q('[data-slot="git-sections"]')).not.toBeNull()
  })

  it('a pending Pull confirmation does not follow the sidebar into another project', async () => {
    stub({
      'POST /api/v1/repo/pull': () => json({ error: 'Confirmation required', branch: 'main', risks: ['dirty_tree'] }, 409),
    })
    const client = createQueryClient()
    const tree = (scope: string) => (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/git']}>
          <GitSidebar scope={scope} />
        </MemoryRouter>
      </QueryClientProvider>
    )
    const { rerender } = render(tree('default'))
    await waitFor(() => expect(q('[data-action="repo-pull"]')).not.toBeNull())
    // Warm the second project's cache so its checkout renders at once on the switch.
    await client.prefetchQuery({ queryKey: ['beta', 'repo'], queryFn: () => REPO })
    fireEvent.click(q('[data-action="repo-pull"]')!)
    await screen.findByRole('alertdialog')
    rerender(tree('beta'))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
  })

  it('reads and writes through the explicit scope, never the routed one', async () => {
    const sent = stub({
      'POST /api/v1/p/beta/repo/pull': () => json({ branch: 'main', pulled: true, summary: 'Already up to date.' }),
    })
    renderSidebar('/p/beta/git', 'beta')
    await waitFor(() => expect(q('[data-slot="git-checkout"]')).not.toBeNull())
    expect(sent.some((request) => request.path === '/api/v1/p/beta/repo')).toBe(true)
    expect(sent.some((request) => request.path === '/api/v1/p/beta/worktrees')).toBe(true)
    await waitFor(() => expect(sent.some((request) => request.path === '/api/v1/p/beta/repo/branches/counts')).toBe(true))
    expect(sent.some((request) => request.path.startsWith('/api/v1/repo/branches'))).toBe(false)
    fireEvent.click(q('[data-action="repo-pull"]')!)
    await waitFor(() => expect(document.body.textContent).toContain('Already up to date.'))
    expect(sent.filter((request) => request.method === 'POST').map((request) => [request.path, request.body])).toEqual([
      ['/api/v1/p/beta/repo/pull', { branch: 'main' }],
    ])
  })
})

describe('the checkout block', () => {
  it.each([
    ['active_runs', 'active session'],
    ['dirty_tree', 'dirty files'],
  ] as const)('Pull asks for confirmation when the server reports %s, then pulls with confirm', async (risk, copy) => {
    let attempts = 0
    const sent = stub({
      'POST /api/v1/repo/pull': () => {
        attempts += 1
        return attempts === 1
          ? json({ error: 'Confirmation required', branch: 'main', risks: [risk] }, 409)
          : json({ branch: 'main', pulled: true, summary: 'Already up to date.' })
      },
    })
    renderSidebar()
    await waitFor(() => expect(q('[data-action="repo-pull"]')).not.toBeNull())
    fireEvent.click(q('[data-action="repo-pull"]')!)
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain(copy)
    fireEvent.click(screen.getByRole('button', { name: 'Pull anyway' }))
    await waitFor(() => expect(attempts).toBe(2))
    expect(sent.filter((request) => request.path === '/api/v1/repo/pull').map((request) => request.body)).toEqual([
      { branch: 'main' },
      { branch: 'main', confirm: true },
    ])
  })

  it('Cancel on the confirmation leaves the repository untouched and returns focus to Pull', async () => {
    let attempts = 0
    stub({
      'POST /api/v1/repo/pull': () => {
        attempts += 1
        return json({ error: 'Confirmation required', branch: 'main', risks: ['active_runs', 'dirty_tree'] }, 409)
      },
    })
    renderSidebar()
    await waitFor(() => expect(q('[data-action="repo-pull"]')).not.toBeNull())
    const pull = q('[data-action="repo-pull"]') as HTMLButtonElement
    pull.focus()
    fireEvent.click(pull)
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('active session')
    expect(dialog.textContent).toContain('dirty files')
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull())
    expect(attempts).toBe(1)
    await waitFor(() => expect(document.activeElement).toBe(pull))
  })

  it('a clean pull toasts the summary and refreshes the repository', async () => {
    const sent = stub({ 'POST /api/v1/repo/pull': () => json({ branch: 'main', pulled: true, summary: 'Fast-forwarded by 2 commits.' }) })
    renderSidebar()
    await waitFor(() => expect(q('[data-action="repo-pull"]')).not.toBeNull())
    const reads = sent.filter((request) => request.path === '/api/v1/repo').length
    fireEvent.click(q('[data-action="repo-pull"]')!)
    await waitFor(() => expect(document.body.textContent).toContain('Fast-forwarded by 2 commits.'))
    expect(screen.queryByRole('alertdialog')).toBeNull()
    await waitFor(() => expect(sent.filter((request) => request.path === '/api/v1/repo').length).toBeGreaterThan(reads))
  })

  it('an ordinary pull error is a danger toast', async () => {
    stub({ 'POST /api/v1/repo/pull': () => json({ error: 'No upstream configured for main' }, 409) })
    renderSidebar()
    await waitFor(() => expect(q('[data-action="repo-pull"]')).not.toBeNull())
    fireEvent.click(q('[data-action="repo-pull"]')!)
    await waitFor(() => expect(document.body.textContent).toContain('No upstream configured for main'))
  })

  it('Pull is disabled with an actionable reason when no remote is configured', async () => {
    const sent = stub({ 'GET /api/v1/repo': () => json({ ...REPO, info: { ...REPO.info!, remote: null } }) })
    renderSidebar()
    await waitFor(() => expect(q('[data-action="repo-pull"]')).not.toBeNull())
    const pull = q('[data-action="repo-pull"]') as HTMLButtonElement
    expect(pull.disabled).toBe(true)
    expect(pull.title).toContain('No remote configured')
    expect(sent.some((request) => request.path.endsWith('/repo/pull'))).toBe(false)
  })

  it('the branch menu switches through POST /repo/branch and shows the new checkout', async () => {
    const sent = stub({ 'POST /api/v1/repo/branch': () => json({ branch: 'feature', created: false }) })
    renderSidebar()
    await waitFor(() => expect(q('[data-slot="git-branch-menu"]')).not.toBeNull())
    openMenu(q('[data-slot="git-branch-menu"]')!)
    const item = await screen.findByRole('menuitemradio', { name: 'feature' })
    expect(screen.getByRole('menuitemradio', { name: 'main' }).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(item)
    await waitFor(() => expect(sent.find((request) => request.method === 'POST')?.body).toEqual({ name: 'feature' }))
    expect(sent.find((request) => request.method === 'POST')?.path).toBe('/api/v1/repo/branch')
    await waitFor(() => expect(document.body.textContent).toContain('Switched to feature'))
    await waitFor(() => expect(q('[data-slot="git-checkout-branch"]')?.textContent).toBe('feature'))
  })

  it('a branch switch also refreshes the project registry the sidebar header reads', async () => {
    stub({ 'POST /api/v1/p/beta/repo/branch': () => json({ branch: 'feature', created: false }) })
    const client = createQueryClient()
    client.setQueryData(workspaceQueryKeys.projects, { projects: [] })
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/p/beta/git']}>
          <GitSidebar scope="beta" />
          <Toaster />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(q('[data-slot="git-branch-menu"]')).not.toBeNull())
    expect(client.getQueryState(workspaceQueryKeys.projects)?.isInvalidated).toBe(false)
    openMenu(q('[data-slot="git-branch-menu"]')!)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'feature' }))
    await waitFor(() => expect(document.body.textContent).toContain('Switched to feature'))
    expect(client.getQueryState(workspaceQueryKeys.projects)?.isInvalidated).toBe(true)
  })

  it('hosted mode: checkout switch patches boot health when health.repo.root is a basename, and skips non-boot scopes (hearsay-tools/squawk#4229)', async () => {
    const hostedHealth = {
      version: 't',
      projects: [],
      bootProject: 'boot',
      plugins: { loaded: [], failed: [] },
      repoRoot: 'demo',
      repo: { root: 'demo', branch: 'main', remote: 'git@github.com:acme/demo.git' },
      checks: [],
      defaultRunner: 'claude',
      forge: null,
      capabilities: { localHandoff: false, settingsAdmin: false, remoteSettingsAdmin: false, automations: true, preview: false, tokenMetrics: true, tokenUsageMetrics: true, costMetrics: true },
    } satisfies HealthResponse

    // Boot scope ('default') patches cached health even though repo.info.root is an absolute path.
    stub({
      'GET /api/v1/repo': () => json({ ...REPO, info: { ...REPO.info!, root: '/home/alice/demo' } }),
      'POST /api/v1/repo/branch': () => json({ branch: 'feature', created: false }),
    })
    const bootClient = createQueryClient()
    bootClient.setQueryData(workspaceQueryKeys.health, hostedHealth)
    const { unmount } = render(
      <QueryClientProvider client={bootClient}>
        <MemoryRouter initialEntries={['/git']}>
          <GitSidebar scope="default" />
          <Toaster />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(q('[data-slot="git-branch-menu"]')).not.toBeNull())
    openMenu(q('[data-slot="git-branch-menu"]')!)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'feature' }))
    await waitFor(() => expect(document.body.textContent).toContain('Switched to feature'))
    expect(bootClient.getQueryData<HealthResponse>(workspaceQueryKeys.health)?.repo?.branch).toBe('feature')
    unmount()

    // Explicit bootProject slug scope ('boot') also patches cached health.
    stub({
      'GET /api/v1/p/boot/repo': () => json({ ...REPO, info: { ...REPO.info!, root: '/home/alice/demo' } }),
      'POST /api/v1/p/boot/repo/branch': () => json({ branch: 'feature', created: false }),
    })
    const slugClient = createQueryClient()
    slugClient.setQueryData(workspaceQueryKeys.health, hostedHealth)
    const slugView = render(
      <QueryClientProvider client={slugClient}>
        <MemoryRouter initialEntries={['/p/boot/git']}>
          <GitSidebar scope="boot" />
          <Toaster />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(q('[data-slot="git-branch-menu"]')).not.toBeNull())
    openMenu(q('[data-slot="git-branch-menu"]')!)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'feature' }))
    await waitFor(() => expect(document.body.textContent).toContain('Switched to feature'))
    expect(slugClient.getQueryData<HealthResponse>(workspaceQueryKeys.health)?.repo?.branch).toBe('feature')
    slugView.unmount()

    // Non-boot scope ('beta') leaves cached boot health untouched even when folder basenames match.
    stub({
      'GET /api/v1/p/beta/repo': () => json({ ...REPO, info: { ...REPO.info!, root: '/home/alice/other/demo' } }),
      'POST /api/v1/p/beta/repo/branch': () => json({ branch: 'feature', created: false }),
    })
    const betaClient = createQueryClient()
    betaClient.setQueryData(workspaceQueryKeys.health, hostedHealth)
    render(
      <QueryClientProvider client={betaClient}>
        <MemoryRouter initialEntries={['/p/beta/git']}>
          <GitSidebar scope="beta" />
          <Toaster />
        </MemoryRouter>
      </QueryClientProvider>,
    )
    await waitFor(() => expect(q('[data-slot="git-branch-menu"]')).not.toBeNull())
    openMenu(q('[data-slot="git-branch-menu"]')!)
    fireEvent.click(await screen.findByRole('menuitemradio', { name: 'feature' }))
    await waitFor(() => expect(document.body.textContent).toContain('Switched to feature'))
    expect(betaClient.getQueryData<RepoResponse>(['beta', 'repo'])?.info?.branch).toBe('feature')
    expect(betaClient.getQueryData<HealthResponse>(workspaceQueryKeys.health)?.repo?.branch).toBe('main')
  })

  it('the branch menu links to All branches to create one', async () => {
    stub()
    renderSidebar()
    await waitFor(() => expect(q('[data-slot="git-branch-menu"]')).not.toBeNull())
    openMenu(q('[data-slot="git-branch-menu"]')!)
    const all = await screen.findByRole('menuitem', { name: 'Create or find a branch…' })
    expect(all.getAttribute('href')).toBe('/git/branches')
  })

  it('the base-branch picker PUTs /config with the chosen branch, and null for the checked-out default', async () => {
    const sent = stub({
      'PUT /api/v1/config': () => json({ baseBranch: 'feature', defaultRunner: 'claude' }),
    })
    renderSidebar()
    await waitFor(() => expect(q('[data-slot="base-branch-picker"]')).not.toBeNull())
    openMenu(q('[data-slot="base-branch-picker"]')!)
    expect((await screen.findByRole('menuitemradio', { name: 'The checked-out branch (default)' })).getAttribute('aria-checked')).toBe('true')
    fireEvent.click(screen.getByRole('menuitemradio', { name: 'feature' }))
    await waitFor(() => expect(sent.find((request) => request.method === 'PUT')?.body).toEqual({ baseBranch: 'feature' }))
    await waitFor(() => expect(document.body.textContent).toContain('New tasks now start from feature'))
  })

  it('says how far behind its upstream the base is, as of the last fetch', async () => {
    const fetchedAt = new Date(Date.now() - 6 * 60_000 - 5_000).toISOString()
    stub({ 'GET /api/v1/repo': () => json({ ...REPO, tracking: { ref: 'origin/main', ahead: 0, behind: 2, fetchedAt } }) })
    renderSidebar()
    await waitFor(() => expect(q('[data-slot="git-freshness"]')).not.toBeNull())
    expect(q('[data-slot="git-freshness"]')?.textContent).toBe('2 behind origin· fetched 6m ago')
  })

  it('says up to date when nothing is behind, and never fetched without a FETCH_HEAD', async () => {
    stub({ 'GET /api/v1/repo': () => json({ ...REPO, tracking: { ref: 'origin/main', ahead: 1, behind: 0, fetchedAt: null } }) })
    renderSidebar()
    await waitFor(() => expect(q('[data-slot="git-freshness"]')).not.toBeNull())
    expect(q('[data-slot="git-freshness"]')?.textContent).toBe('up to date · never fetched')
    expect(q('[data-slot="git-behind"]')).toBeNull()
  })

  it('hides the freshness line when the configured base is not the checked-out branch', async () => {
    // The line sits beside Pull, which acts on `main`; `develop`'s count would describe another branch.
    stub({
      'GET /api/v1/repo': () =>
        json({ ...REPO, baseBranch: 'develop', tracking: { ref: 'origin/develop', ahead: 0, behind: 2, fetchedAt: null } }),
    })
    renderSidebar()
    await waitFor(() => expect(q('[data-slot="git-checkout"]')).not.toBeNull())
    expect(q('[data-slot="git-freshness"]')).toBeNull()
  })

  it('hides the freshness line when the base has no upstream', async () => {
    stub()
    renderSidebar()
    await waitFor(() => expect(q('[data-slot="git-checkout"]')).not.toBeNull())
    expect(q('[data-slot="git-freshness"]')).toBeNull()
  })

  it('names the configured base branch', async () => {
    stub({ 'GET /api/v1/repo': () => json({ ...REPO, baseBranch: 'feature' }) })
    renderSidebar()
    await waitFor(() => expect(q('[data-slot="base-branch"]')?.textContent).toBe('feature'))
  })
})

describe('the phone Git view (hearsay-tools/squawk#5169)', () => {
  beforeEach(() => setDesktop(false))

  it.each(['2026-10-03T00:01:00', '2026-10-03T12:00:00'])(
    'bare /git is the checkout block, the section pills and Recently on main at %s', async (now) => {
      // Pin the local day, including just after midnight: five minutes ago can be yesterday.
      vi.spyOn(Date, 'now').mockReturnValue(new Date(now).getTime())
      stub({ 'GET /api/v1/repo': () => json({ ...REPO,
        log: [{ ...REPO.log[0]!, at: new Date(Date.now()).toISOString() }],
      }) })
      renderRoute('/git')
      await waitFor(() => expect(q('[data-slot="git-phone-sections"] [data-slot="git-checkout"]')).not.toBeNull())
      // Repo, branches and worktrees settle independently; wait for all exact pill states.
      await waitFor(() => expect(sectionRows('[data-slot="git-phone-sections"] [data-slot="git-sections"]')).toEqual([
        { section: 'main', text: 'Recently on main', count: '1 today', href: '/git', current: 'page' },
        { section: 'not-landed', text: 'Not landed', count: '3', href: '/git/not-landed', current: null },
        { section: 'cleanup', text: 'Cleanup', count: '4.2 GB', href: '/git/cleanup', current: null },
        { section: 'branches', text: 'All branches', count: '2', href: '/git/branches', current: null },
      ]))
      expect(q('[data-slot="git-sections"]')?.dataset.variant).toBe('pills')
      // The commits are on the first screen, under the pills; the bare /git never links to itself.
      expect(q('[data-slot="repo-commits"]')).not.toBeNull()
      expect(q('[data-slot="repo-header"]')?.textContent).toContain('Recently on main')
      expect(q('[data-slot="git-back"]')).toBeNull()
      expect(q('[data-slot="git-refresh"]')).not.toBeNull()
    },
  )

  it('every pill is a 44px tap target in one row that scrolls sideways', async () => {
    stub()
    renderRoute('/git')
    await waitFor(() => expect(qa('[data-slot="git-sections"] a[data-git-section]')).toHaveLength(4))
    expect(q('[data-slot="git-sections"]')!.className.split(/\s+/)).toEqual(expect.arrayContaining(['flex', 'overflow-x-auto']))
    for (const pill of qa('[data-slot="git-sections"] a[data-git-section]')) {
      expect(pill.className.split(/\s+/)).toEqual(expect.arrayContaining(['min-h-tap', 'shrink-0']))
    }
  })

  it.each([
    ['/git/not-landed', 'not-landed'],
    ['/git/cleanup', 'cleanup'],
    ['/git/branches', 'branches'],
    ['/git/commits', 'main'],
  ])('%s keeps the pills, with its own section lit, and no Back to Git', async (entry, section) => {
    stub()
    renderRoute(entry)
    await waitFor(() => expect(q('[data-slot="git-phone-sections"]')).not.toBeNull())
    expect(qa('[data-slot="git-sections"] a[aria-current="page"]').map((pill) => pill.dataset.gitSection)).toEqual([section])
    expect(q('[data-slot="git-back"]')).toBeNull()
  })

  it('a pill opens its section under the same pills', async () => {
    stub()
    renderRoute('/git')
    await waitFor(() => expect(q('a[data-git-section="branches"]')).not.toBeNull())
    fireEvent.click(q('a[data-git-section="branches"]')!)
    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/git/branches'))
    await waitFor(() => expect(q('a[data-git-section="branches"]')?.getAttribute('aria-current')).toBe('page'))
    expect(q('a[data-git-section="main"]')?.getAttribute('aria-current')).toBeNull()
  })

  it.each(['/git/commits/abc1234', '/git/changes'])('%s is a page of its own, with Back to Git and no pills', async (entry) => {
    stub()
    renderRoute(entry)
    await waitFor(() => expect(q('[data-slot="repo-header"]')).not.toBeNull())
    expect(q('[data-slot="git-phone-sections"]')).toBeNull()
    expect(q('[data-slot="git-back"]')?.getAttribute('href')).toBe('/git')
    expect(q('[data-slot="git-back"]')?.textContent).toBe('Back to Git')
    // Back to Git opens the page on the shell's own top padding and lines up with the title: the
    // row takes back the tap box's slack and adds no padding of its own (hearsay-tools/squawk#4915).
    const row = q('[data-slot="git-back-row"]')!
    expect(row.parentElement?.getAttribute('data-slot')).toBe('page-shell-frame')
    expect(row.parentElement?.firstElementChild).toBe(row)
    expect(row.className.split(/\s+/)).toEqual(expect.arrayContaining(['-mt-3', 'section-picker']))
    expect(row.className).not.toMatch(/(^|\s)(p[xt]-|pt-|px-)/)
  })

  it('the commits page counts branches without the full classification (hearsay-tools/cezarion#2029)', async () => {
    const sent = stub()
    renderRoute('/git')
    await waitFor(() => expect(q('[data-git-section="not-landed"] [data-slot="git-section-count"]')?.textContent).toBe('3'))
    await waitFor(() => expect(q('[data-slot="repo-commits"]')).not.toBeNull())
    expect(sent.some((request) => request.path.endsWith('/repo/branches'))).toBe(false)
  })

  it('a failed load offers Try again, and it reloads the repository', async () => {
    let fail = true
    stub({ 'GET /api/v1/repo': () => (fail ? json({ error: 'boom' }, 409) : json(REPO)) })
    renderRoute('/git')
    const retry = await screen.findByRole('button', { name: 'Try again' })
    fail = false
    fireEvent.click(retry)
    await waitFor(() => expect(q('[data-slot="repo-commits"]')).not.toBeNull())
  })

  // A desktop window can hold a narrow page: `section-page.css` hides the pills beside the list.
  it('desktop /git keeps the section pills for a narrow page, without the phone Refresh', async () => {
    setDesktop(true)
    stub()
    renderRoute('/git')
    await waitFor(() => expect(q('[data-slot="repo-commits"]')).not.toBeNull())
    expect(q('[data-slot="git-phone-sections"]')?.className.split(/\s+/)).toContain('section-picker')
    expect(q('[data-slot="git-refresh"]')).toBeNull()
  })

  it('outside a git repository the bare /git says so, without a Back to Git to itself', async () => {
    stub({ 'GET /api/v1/repo': () => json({ info: null, status: [], log: [], branches: [], baseBranch: null, tracking: null }) })
    renderRoute('/git')
    await waitFor(() => expect(screen.getByText('Not a git repository')).toBeTruthy())
    expect(q('[data-slot="git-back"]')).toBeNull()
  })
})

describe('the suspended lazy Git routes (routes.tsx fallbacks)', () => {
  const Never = lazy(() => new Promise<{ default: ComponentType }>(() => {}))
  function renderFallback(entry: string) {
    return render(
      <MemoryRouter initialEntries={[entry]}>
        <Suspense fallback={<RepoGitLoading />}><Never /></Suspense>
      </MemoryRouter>,
    )
  }

  it.each(['/git/commits/abc1234', '/git/changes'])('%s offers Back to Git while its chunk loads', (entry) => {
    renderFallback(entry)
    expect(q('[data-slot="git-back"]')?.getAttribute('href')).toBe('/git')
  })

  it.each(['/git', '/git/commits', '/git/not-landed', '/git/cleanup', '/git/branches'])('%s draws no Back to Git while it loads: its pills follow', (entry) => {
    renderFallback(entry)
    expect(q('[data-slot="git-back"]')).toBeNull()
  })

  it('keeps the whole Back to Git tap box inside the flush loading surface (no pull-up margin)', () => {
    renderFallback('/git/changes')
    const row = q('[data-slot="git-back-row"]')!
    expect(row.className.split(/\s+/)).toEqual(expect.arrayContaining(['px-(--page-shell-gutter)', 'pt-2']))
    expect(row.className).not.toContain('-mt-')
  })
})
