import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { summaryOf } from '@/test/run-summary-fixture'

import { ListViewportResizeObserver } from './github-geometry.testkit'
import { currentUrl, GITHUB, health, ISSUE_139, ISSUE_142, jsonResponse, PR_137, renderAt, rowLink, rows, stubFetch } from './github.testkit'

const prs = Array.from({ length: 12 }, (_, index) => {
  const number = 205 - index
  return { ...PR_137, checks: null, number, url: `https://github.com/acme/demo/pull/${number}` }
})

let width = 1100
beforeEach(() => {
  width = 1100
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal('ResizeObserver', class extends ListViewportResizeObserver {
    constructor(private readonly resize: ResizeObserverCallback) { super(resize) }
    override observe(target: Element) {
      if (!target.matches('[data-slot="gh-page"]')) return super.observe(target)
      this.resize([{ target, contentRect: { width } } as ResizeObserverEntry], this)
    }
  })
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const previewRows = () => rows().filter(row => row.closest('[data-slot="gh-preview"]')).map(row => Number(row.dataset.number))

it('at 1100px shows the first ten of All open from the same read, independent of issue filters and late states', async () => {
  let reply!: (response: Response) => void
  const answer = new Promise<Response>(resolve => { reply = resolve })
  const ten = prs.slice(0, 10).map(pr => pr.number)
  const sent = stubFetch({
    'GET /api/v1/github?limit=50': () => jsonResponse({ ...GITHUB, prs, prsTotal: 74 }),
    [`GET /api/v1/github/ref-status?prs=${encodeURIComponent([...ten].reverse().join(','))}`]: () => answer,
  })
  const path = '/github?filter=all&q=142&label=bug'
  renderAt(path)
  await waitFor(() => expect(previewRows()).toEqual(ten))
  expect(rows()).toHaveLength(11)
  expect(screen.getByText('· 74')).toBeTruthy()
  expect(document.querySelector('[data-slot="gh-tabs"]')).toBeNull()
  expect(rowLink(205).querySelector('[data-slot="gh-row-labels"]')).toBeNull()
  reply(jsonResponse({ available: true, prs: { 199: 'checks-failing' }, issues: {}, recheckAfterMs: null }))
  await waitFor(() => expect(rowLink(199).querySelector('[data-slot="gh-row-status"]')?.textContent).toBe('Checks failing'))
  expect(previewRows()).toEqual(ten)
  expect(sent.filter(r => r.path.startsWith('/api/v1/github?'))).toHaveLength(1)
  expect(sent.filter(r => r.path.includes('/github/checks')).map(r => r.path)).toEqual([`/api/v1/github/checks?prs=${encodeURIComponent(ten.join(','))}`])
  fireEvent.click(rowLink(199))
  await waitFor(() => expect(currentUrl()).toBe('/github/prs/199'))
  fireEvent.click(await screen.findByText('Back to the list'))
  await waitFor(() => expect(currentUrl()).toBe(path))
  expect(rowLink(199).dataset.returning).toBe('true')
  press('j', rowLink(198))
  expect(screen.getByRole<HTMLInputElement>('searchbox').value).toBe('142')
})

it('uses live deferred checks for draft and requested changes, not the issue numbers or a guessed result', async () => {
  const live = prs.slice(0, 4).map(pr => ({ ...pr, comments: 0, isDraft: pr.number === 205 }))
  const page = { ...GITHUB, prs: live, commentsDeferred: true }
  const active = summaryOf({
    id: 'active', title: 'Review', task: 'Review', workflow: 'quick-task', status: RUN_STATUS.running,
    createdAt: PR_137.createdAt, tokensUsed: 0, archived: false, steps: [], prNumber: 202,
  })
  const numbers = live.map(pr => pr.number)
  const checks = `GET /api/v1/github/checks?prs=${encodeURIComponent(numbers.join(','))}`
  const status = `GET /api/v1/github/ref-status?prs=${encodeURIComponent([...numbers].reverse().join(','))}`
  const statuses = () => jsonResponse({ available: true, prs: { 205: 'draft', 204: 'changes-requested', 203: 'ready' }, issues: {}, conflicts: [203], recheckAfterMs: null })
  let finish!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { finish = resolve })
  const sent = stubFetch({
    'GET /api/v1/github?limit=50': () => jsonResponse(page),
    'GET /api/v1/github?limit=50&refresh=1': () => jsonResponse(page),
    'GET /api/v1/run-summaries': () => jsonResponse([active]),
    [status]: statuses,
    [checks]: () => pending,
    [`${checks}&refresh=1`]: () => jsonResponse({ available: true, checks: { 205: 'failing', 204: 'failing', 202: 'failing' } }),
  })
  const client = renderAt('/github')
  const action = (n: number) => rowLink(n)?.nextElementSibling?.textContent
  await waitFor(() => expect(action(203)).toBe('Start task'))
  expect(rowLink(203).textContent).toContain('Merge conflicts')
  expect(action(202)).toBe('Open task')
  const expectUnknownChecks = () => {
    expect(rowLink(205).textContent).toContain('Draft')
    expect(rowLink(204).textContent).toContain('Changes requested')
    for (const n of [205, 204]) {
      expect(rowLink(n).querySelector('[data-slot="gh-row-checks-slot"]')?.childElementCount).toBe(0)
      expect(action(n)).toBe('Review')
    }
  }
  expectUnknownChecks()
  finish(jsonResponse({ available: false, reason: 'offline' }))
  await waitFor(() => expect(client.isFetching({ queryKey: queryKeys.githubChecks(numbers) })).toBe(0))
  expectUnknownChecks()
  fireEvent.click(document.querySelector('[data-slot="gh-refresh"]')!)
  await waitFor(() => expect(action(205)).toBe('Start task'))
  expect(action(204)).toBe('Start task')
  expect(action(202)).toBe('Open task')
  expect(sent.some(r => r.path.includes('comment-counts?kind=pr'))).toBe(false)
})

it('reports a lower bound without a server total and links to the full PR tab with its labels and way back', async () => {
  stubFetch({ 'GET /api/v1/github?limit=50': () => jsonResponse({ ...GITHUB, prs, prsNextCursor: 'more' }) })
  renderAt('/github')
  expect((await screen.findByText('· 12+')).title).toContain('At least 12')
  const comments = () => rowLink(205).querySelector('[data-slot="gh-row-comments"]')?.textContent
  expect(comments()).toBe('')
  fireEvent.click(screen.getByText('All pull requests'))
  await waitFor(() => expect(rows()).toHaveLength(12))
  expect(currentUrl()).toBe('/github/prs')
  expect(comments()).toContain('1')
  expect(previewRows()).toEqual([])
  expect(rowLink(205).querySelector('[data-slot="gh-row-labels"]')).not.toBeNull()
  fireEvent.click(screen.getByRole('link', { name: 'Issues · 2' }))
  await waitFor(() => expect(previewRows()).toHaveLength(10))
})

it('at 1099px mounts only the active tab, one set of chips and one search', async () => {
  width = 1099
  const sent = stubFetch()
  renderAt('/github')
  await waitFor(() => expect(rows()).toHaveLength(2))
  expect(document.querySelector('[data-slot="gh-preview"]')).toBeNull()
  expect(document.querySelectorAll('[data-slot="gh-filter-pills"]')).toHaveLength(1)
  expect(screen.getAllByRole('searchbox')).toHaveLength(1)
  expect(sent.filter(r => r.path.includes('/github/checks'))).toHaveLength(0)
  fireEvent.click(screen.getByRole('link', { name: 'Pull requests · 1' }))
  await waitFor(() => expect(rows()).toHaveLength(1))
  expect(rowLink(137).dataset.kind).toBe('pr')
})

function press(key: 'j' | 'k', expected: HTMLElement) {
  fireEvent.keyDown(document.activeElement!, { key })
  expect(document.activeElement === expected).toBe(true)
}

const hit = { ...ISSUE_139, number: 1, url: 'https://github.com/acme/demo/issues/1' }

it('moves from the focused link or action through open rows, GitHub hits and the preview, once per press', async () => {
  stubFetch({ 'GET /api/v1/github/search?kind=issue&q=1': () => jsonResponse({ available: true, items: [hit] }) })
  renderAt('/github?q=1')
  await screen.findByText('Found on GitHub')
  expect(screen.getByText('J / K next or previous row · Enter open')).toBeTruthy()
  press('j', rowLink(142))
  fireEvent.keyDown(rowLink(142), { key: 'j', repeat: true })
  expect(document.activeElement).toBe(rowLink(142))
  press('j', rowLink(139))
  const start = rowLink(139).nextElementSibling!.querySelector('button')!
  start.focus()
  expect(document.activeElement).toBe(start)
  press('j', rowLink(1))
  press('j', rowLink(137))
  press('j', rowLink(137))
  press('k', rowLink(1))
  press('k', rowLink(139))
  screen.getByRole('searchbox').focus()
  press('j', screen.getByRole('searchbox'))
})

it('uses only the shown tab and resumes from a removed row’s old position in either direction', async () => {
  width = 900
  const first = { ...GITHUB, issues: [...GITHUB.issues, hit] }
  stubFetch({ 'GET /api/v1/github?limit=50': () => jsonResponse(first) })
  const client = renderAt('/github')
  await waitFor(() => expect(rows()).toHaveLength(3))
  press('k', rowLink(1))
  press('k', rowLink(139))
  act(() => { client.setQueryData(queryKeys.githubPages(50), { pages: [{ ...first, issues: [first.issues[0], hit] }], pageParams: [{}] }) })
  await waitFor(() => expect(rows()).toHaveLength(2))
  press('j', rowLink(1))
  press('k', rowLink(142))
  press('k', rowLink(142))
})

it('continues past a focused row that left the virtual viewport but still belongs to the order', async () => {
  stubFetch()
  renderAt('/github')
  await waitFor(() => expect(rows()).toHaveLength(3))
  const link = rowLink(139)
  const parent = link.parentElement!
  link.focus()
  link.remove()
  expect(document.activeElement).toBe(document.body)
  try {
    press('j', rowLink(137))
  } finally {
    parent.prepend(link)
  }
})

it('stops at Load more and continues at the first new row before moving to the preview', async () => {
  const page = { ...GITHUB, issuesNextCursor: 'c1', prsNextCursor: null }
  stubFetch({
    'GET /api/v1/github?limit=50': () => jsonResponse(page),
    'GET /api/v1/github?limit=50&issuesCursor=c1&prsDone=1': () => jsonResponse({ ...page, issues: [hit], prs: [], issuesNextCursor: null }),
  })
  renderAt('/github?q=1')
  const load = await screen.findByRole('button', { name: 'Load more' })
  rowLink(139).focus()
  press('j', load)
  press('j', load)
  press('k', rowLink(139))
  press('j', load)
  fireEvent.click(load)
  await waitFor(() => expect(rows()).toHaveLength(4))
  press('j', rowLink(1))
  press('j', rowLink(137))
})

it('takes the automatic paging stop only for the side with pages left', async () => {
  const page = { ...GITHUB, issuesNextCursor: 'more', prsNextCursor: 'other' }
  stubFetch({ 'GET /api/v1/github?limit=50': () => jsonResponse(page) })
  const client = renderAt('/github')
  await waitFor(() => expect(rows()).toHaveLength(3))
  rowLink(139).focus()
  const stop = document.querySelector<HTMLElement>('[data-slot="gh-load-more"]')!
  press('j', stop)
  press('j', stop)
  press('k', rowLink(139))
  const done = { ...page, issuesNextCursor: null, issues: [...page.issues, hit] }
  act(() => { client.setQueryData(queryKeys.githubPages(50), { pages: [done], pageParams: [{}] }) })
  await waitFor(() => expect(rows()).toHaveLength(4))
  press('j', rowLink(1))
  press('j', rowLink(137))
})

it('cancels a pending virtual focus when the user enters a field and ignores held keys while measuring', async () => {
  stubFetch()
  renderAt('/github')
  await waitFor(() => expect(rows()).toHaveLength(3))
  const link = rowLink(139)
  const visible = vi.fn(() => false)
  link.checkVisibility = visible
  rowLink(142).focus()
  press('j', rowLink(142))
  const search = screen.getByRole('searchbox')
  search.focus()
  visible.mockReturnValue(true)
  link.style.visibility = 'visible'
  await act(async () => {})
  expect(document.activeElement).toBe(search)
  rowLink(142).focus()
  visible.mockReturnValue(false)
  press('j', rowLink(142))
  fireEvent.keyDown(rowLink(142), { key: 'j', repeat: true })
  visible.mockReturnValue(true)
  link.style.visibility = ''
  await waitFor(() => expect(document.activeElement === link).toBe(true))
})

it('takes the forge host from the page, not another task with the same repository path', async () => {
  const atForge = (item: typeof PR_137) => ({ ...item, url: item.url.replace('github.com', 'git.example.com') })
  const page = { ...GITHUB, issues: GITHUB.issues.map(atForge), prs: [atForge(PR_137)] }
  const active = summaryOf({
    id: 'foreign', title: 'Review', task: 'Review', workflow: 'quick-task', status: RUN_STATUS.running,
    createdAt: PR_137.createdAt, tokensUsed: 0, archived: false, steps: [],
    referencedIssueUrl: ISSUE_139.url, pullRequestUrl: PR_137.url,
  })
  stubFetch({
    'GET /api/v1/github?limit=50': () => jsonResponse(page),
    'GET /api/v1/run-summaries': () => jsonResponse([active, { ...active, id: 'own', referencedIssueUrl: atForge(GITHUB.issues[0]!).url, pullRequestUrl: undefined }]),
  })
  const client = renderAt('/github?filter=has-task')
  client.setQueryData(workspaceQueryKeys.projects, { projects: [{ id: 'default', repoUrl: 'https://git.example.com/acme/demo' }] })
  await waitFor(() => expect(rowLink(142)?.nextElementSibling?.textContent).toBe('Open task'))
  expect(rows().map(row => row.dataset.number)).toEqual(['142', '137'])
  expect(rowLink(137).nextElementSibling?.textContent).toBe('Start task')
})

it.each([
  ['has-task', ['142', '139', '137', '205']],
  ['no-task', ['1', '137', '205']],
] as const)('after a rename, %s counts both repository paths only on the project host', async (filter, numbers) => {
  const current = summaryOf({
    id: 'current', title: 'Review', task: 'Review', workflow: 'quick-task', status: RUN_STATUS.running,
    createdAt: PR_137.createdAt, tokensUsed: 0, archived: false, steps: [],
    referencedIssueUrl: ISSUE_142.url, pullRequestUrl: prs[0]!.url,
  })
  const before = (url: string) => url.replace('/acme/demo/', '/acme/old/')
  const saved = { ...current, id: 'saved', referencedIssueUrl: before(ISSUE_139.url), pullRequestUrl: before(PR_137.url) }
  const foreign = { ...current, id: 'foreign', pullRequestUrl: undefined, referencedIssueUrl: hit.url.replace('github.com', 'git.example.com') }
  const foreignSaved = { ...foreign, id: 'foreign-saved', referencedIssueUrl: before(foreign.referencedIssueUrl) }
  stubFetch({
    'GET /api/v1/github?limit=50': () => jsonResponse({ ...GITHUB, issues: [...GITHUB.issues, hit], prs: [PR_137, prs[0]!] }),
    'GET /api/v1/run-summaries': () => jsonResponse([foreign, foreignSaved, saved, current]),
  })
  const client = renderAt(`/github?filter=${filter}`)
  client.setQueryData(workspaceQueryKeys.projects, { projects: [{ id: 'default', repoUrl: 'https://github.com/acme/old' }] })
  const count = (id: string) => document.querySelector(`[data-gh-filter="${id}"] [data-slot="gh-filter-count"]`)?.textContent
  await waitFor(() => expect(count('has-task')).toBeDefined())
  expect(rows().map(row => row.dataset.number)).toEqual(numbers)
  expect(count('has-task')).toBe('2')
  expect(count('no-task')).toBe('1')
  const action = (n: number) => rowLink(n).nextElementSibling!
  const expectOpen = (n: number, id: string) => {
    expect(action(n).textContent).toBe('Open task')
    expect(action(n).querySelector('a')?.getAttribute('href')).toBe(`/tasks/${id}`)
  }
  expectOpen(137, 'saved')
  expectOpen(205, 'current')
  if (filter === 'has-task') {
    expectOpen(142, 'current')
    expectOpen(139, 'saved')
  } else {
    expect(action(1).textContent).toBe('Start task')
    expect(action(1).querySelector('a')).toBeNull()
  }
})

it('waits for the project address before offering a start, but keeps links by number', async () => {
  const active = summaryOf({
    id: 'active', title: 'Review', task: 'Review', workflow: 'quick-task', status: RUN_STATUS.running,
    createdAt: PR_137.createdAt, tokensUsed: 0, archived: false, steps: [],
    referencedIssueUrl: ISSUE_142.url, issueNumber: 139,
  })
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  stubFetch({
    'GET /api/v1/health': async () => { await pending; return jsonResponse({ ...health(['claude']), repo: { root: '/repo', branch: 'main' } }) },
    'GET /api/v1/run-summaries': () => jsonResponse([active]),
  })
  const client = renderAt('/github')
  // The shell, not Intake, owns the registry read.
  const registry = client.fetchQuery({ queryKey: workspaceQueryKeys.projects, queryFn: async () => {
    await pending
    return { projects: [{ id: 'default', repoUrl: 'https://github.com/acme/demo' }] }
  } })
  const action = (n: number) => rowLink(n)?.nextElementSibling
  const start = (n: number) => action(n)!.querySelector<HTMLButtonElement>('[data-action="gh-row-start"]')!
  await waitFor(() => expect(action(139)?.textContent).toBe('Open task'))
  expect(start(142).disabled).toBe(true)
  expect(start(137).disabled).toBe(true)
  expect(screen.queryByText('Could not read the project address.')).toBeNull()
  expect(screen.queryByText('Retry reading tasks')).toBeNull()
  await act(async () => { release(); await registry })
  await waitFor(() => expect(action(142)?.querySelector('a')?.getAttribute('href')).toBe('/tasks/active'))
  expect(start(137).disabled).toBe(false)
})

it('offers one retry when the registry has no project entry and health has no address', async () => {
  const sent = stubFetch({
    'GET /api/v1/health': () => jsonResponse({ ...health(['claude']), repo: { root: '/repo', branch: 'main' } }),
    'GET /api/v1/projects': () => jsonResponse({ projects: [{ id: 'default', repoUrl: 'https://github.com/acme/demo' }] }),
  })
  const client = renderAt('/github')
  client.setQueryData(workspaceQueryKeys.projects, { projects: [] })
  await screen.findByText('Could not read the project address.')
  const start = () => rowLink(142).parentElement!.querySelector<HTMLButtonElement>('[data-action="gh-row-start"]')!
  expect(start().disabled).toBe(true)
  expect(sent.some(r => r.path.endsWith('/projects'))).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: 'Retry reading tasks' }))
  await waitFor(() => expect(start().disabled).toBe(false))
  expect(screen.queryByText('Could not read the project address.')).toBeNull()
  expect(sent.filter(r => r.path.endsWith('/projects'))).toHaveLength(1)
})

it('leaves a failed project list to the shell and waits for the address from health', async () => {
  let reply!: (response: Response) => void
  const pending = new Promise<Response>(resolve => { reply = resolve })
  stubFetch({ 'GET /api/v1/health': () => pending })
  const client = renderAt('/github')
  await client.prefetchQuery({
    queryKey: workspaceQueryKeys.projects,
    queryFn: async () => { throw new Error('Project list unavailable') },
    retry: false,
  })
  const notice = () => screen.queryByText('Could not read the project address.')
  const start = () => rowLink(142).parentElement!.querySelector<HTMLButtonElement>('[data-action="gh-row-start"]')!
  await waitFor(() => expect(rowLink(142)).toBeTruthy())
  expect(client.getQueryState(workspaceQueryKeys.projects)?.status).toBe('error')
  expect(notice()).toBeNull()
  expect(screen.queryByRole('button', { name: 'Retry reading tasks' })).toBeNull()
  expect(start().disabled).toBe(true)
  reply(jsonResponse(health(['claude'])))
  await waitFor(() => expect(start().disabled).toBe(false))
  expect(notice()).toBeNull()
})
