// @vitest-environment node
import { automationsScreen, bundledNavigation, reportsScreen } from '@/test/navigation.testkit'
import { runAddress } from '@/api/run-address'
import type { ProjectsResponse } from '@open-mercato/cezar-api-client'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  getRun: vi.fn(),
  getRepoCommit: vi.fn(),
  getRunCommit: vi.fn(),
  getGithubItem: vi.fn(),
  getWorkflows: vi.fn(),
  getCockpitScreenEntity: vi.fn(),
}))

import * as client from '@/api/client'
import { matchProjectRoute } from '@/routes'
import { visibleSettingsSections } from '@/routes/settings/registry'
import { projectSwitchTarget, reportSwitchHost, resolveProjectSwitch, resumeProjectSwitch, supersedeProjectSwitch, switchToProject } from './project-switch'

const registry = {
  bootProject: 'boot',
  projectsDir: '/work',
  projects: ['boot', 'other'].map((id) => ({
    id,
    name: id,
    root: `/work/${id}`,
    addedAt: '2026-07-29T10:00:00.000Z',
    lastOpenedAt: '2026-07-29T10:00:00.000Z',
    source: 'local',
    status: 'ok',
  })),
} as ProjectsResponse
const ctx = { screens: [automationsScreen], registry, matchRoute: matchProjectRoute, navigation: bundledNavigation() }
const saved = (pathname: string, extra: object = {}) => ({ projectId: 'other', pathname, ...extra })
const apiError = (status: number, message = `HTTP ${status}`) => new client.ApiError(status, message)

beforeEach(() => vi.resetAllMocks())

it('switches home once if health never answers and ignores a late answer', async () => {
  vi.useFakeTimers()
  try {
    const navigate = vi.fn()
    reportSwitchHost('boot', navigate)
    await switchToProject('other', saved('/p/other/reports'), { ...ctx, navigation: undefined })
    expect(navigate).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2_500)
    expect(navigate).toHaveBeenCalledWith('/p/other/needs-you', { state: { projectSwitchFallback: true } })
    resumeProjectSwitch(bundledNavigation())
    await vi.runAllTimersAsync()
    expect(navigate).toHaveBeenCalledTimes(1)
  } finally {
    supersedeProjectSwitch()
    vi.useRealTimers()
  }
})

describe('projectSwitchTarget', () => {
  it('lands on the home with no memory', () => {
    expect(projectSwitchTarget('other', null, ctx)).toEqual({ href: '/p/other/needs-you', verify: false })
  })

  it.each([
    '/p/other/needs-you',
    '/p/other/working',
    '/p/other/finished',
    '/p/other/git/branches',
    '/p/other/git/',
    '/p/other/Git',
    '/p/other/new',
    '/p/other/skills',
    '/p/other/workflows',
    '/p/other/automations/new',
  ])('restores the routed list page %s with query and hash', (pathname) => {
    expect(projectSwitchTarget('other', saved(pathname, { search: '?q=x', hash: '#h' }), ctx)).toEqual({
      href: `${pathname}?q=x#h`,
      verify: false,
    })
  })

  it.each([
    '/p/other/tasks/run-1',
    '/p/other/tasks/run-1/',
    '/p/other/Tasks/run-1/changes',
    '/p/other/tasks/run-1/commits/abc',
    '/p/other/git/commits/abc',
    '/p/other/github/issues/4',
    '/p/other/github/prs/9/changes',
    '/p/other/workflows/deploy',
    '/p/other/automations/a1/log',
  ])('restores entity page %s but marks it for verification', (pathname) => {
    expect(projectSwitchTarget('other', saved(pathname, { search: '?x=1' }), ctx)).toEqual({
      href: `${pathname}?x=1`,
      verify: true,
    })
  })

  it('sends unrouted pages and unknown settings sections home', () => {
    for (const pathname of ['/p/other/no-such-page', '/p/other/tasks', '/p/other/activity', '/p/other/settings/nonexistent']) {
      expect(projectSwitchTarget('other', saved(pathname), ctx).href).toBe('/p/other/needs-you')
    }
  })

  it('follows the routed settings sections', () => {
    const section = visibleSettingsSections('project')[0]
    expect(projectSwitchTarget('other', saved(`/p/other/settings/${section?.id}`), ctx).href).toBe(
      `/p/other/settings/${section?.id}`,
    )
  })

  it('keeps the project path of a moved global section', () => {
    expect(projectSwitchTarget('other', saved('/p/other/settings/projects'), ctx).href).toBe('/p/other/settings/projects')
  })

  // hearsay-tools/squawk#5453: /activity is removed, so a remembered Activity page always falls back home;
  // /working and /finished are core routes and stay restorable even when Activity is absent.
  it.each(['/p/other/activity', '/p/other/activity/', '/p/other/Activity'])(
    'sends removed remembered %s home regardless of navigation',
    (pathname) => {
      const memory = saved(pathname, { search: '?x=1', hash: '#h' })
      expect(projectSwitchTarget('other', memory, ctx)).toEqual({ href: '/p/other/needs-you', verify: false })
      expect(projectSwitchTarget('other', memory, { ...ctx, navigation: [] })).toEqual({ href: '/p/other/needs-you', verify: false })
    },
  )

  it.each(['/p/other/reports', '/p/other/automations/a/log'])('restores %s only with its project contribution', pathname => {
    const memory = saved(pathname, { search: '?x=1' })
    expect(projectSwitchTarget('other', memory, { ...ctx, screens: [reportsScreen, automationsScreen] }).href).toBe(`${pathname}?x=1`)
    expect(projectSwitchTarget('other', memory, { ...ctx, navigation: [], screens: [] }).href).toBe('/p/other/needs-you')
  })

  it('keeps every other remembered page while Activity is absent', () => {
    const absent = { ...ctx, navigation: [] }
    expect(projectSwitchTarget('other', saved('/p/other/working', { search: '?q=x' }), absent).href).toBe('/p/other/working?q=x')
    expect(projectSwitchTarget('other', saved('/p/other/finished', { search: '?view=archived' }), absent).href).toBe('/p/other/finished?view=archived')
    expect(projectSwitchTarget('other', saved('/p/other/git', { search: '?q=x' }), absent).href).toBe('/p/other/git?q=x')
    expect(projectSwitchTarget('other', saved('/p/other/tasks/run-1'), absent)).toEqual({ href: '/p/other/tasks/run-1', verify: true })
  })

  it('never throws on a malformed percent escape', () => {
    for (const bad of ['/p/other/tasks/%', '/p/other/tasks/%E0%A4%A', '/p/other/git/commits/%zz']) {
      expect(() => projectSwitchTarget('other', saved(bad), ctx)).not.toThrow()
      expect(projectSwitchTarget('other', saved(bad), ctx)).toEqual({ href: '/p/other/needs-you', verify: false })
    }
  })
})

describe('resolveProjectSwitch', () => {
  const resolve = (pathname: string, extra: object = {}) =>
    resolveProjectSwitch('other', saved(pathname, extra), ctx)

  it('restores a task page that exists, with its query and hash', async () => {
    vi.mocked(client.getRun).mockResolvedValue({} as never)
    await expect(resolve('/p/other/tasks/run-1/changes', { search: '?file=a', hash: '#L2' })).resolves.toBe(
      '/p/other/tasks/run-1/changes?file=a#L2',
    )
    expect(client.getRun).toHaveBeenCalledWith(runAddress('run-1', { projectId: 'other' }), expect.anything())
  })

  it('treats the commit route\'s 409 as gone only when git says the object is absent', async () => {
    vi.mocked(client.getRepoCommit).mockRejectedValue(
      apiError(409, "fatal: ambiguous argument 'abc^{commit}': unknown revision or path not in the working tree."),
    )
    await expect(resolve('/p/other/git/commits/abc')).resolves.toBe('/p/other/needs-you')
    vi.mocked(client.getRepoCommit).mockRejectedValue(apiError(409, 'not a commit hash: zz'))
    await expect(resolve('/p/other/git/commits/zz')).resolves.toBe('/p/other/needs-you')
    vi.mocked(client.getRepoCommit).mockRejectedValue(apiError(409, 'not a git repository'))
    await expect(resolve('/p/other/git/commits/abc')).resolves.toBe('/p/other/git/commits/abc')
    vi.mocked(client.getRepoCommit).mockRejectedValue(apiError(0, 'offline'))
    await expect(resolve('/p/other/git/commits/abc')).resolves.toBe('/p/other/git/commits/abc')
    // A 409 on any other route is not evidence of absence.
    vi.mocked(client.getRun).mockRejectedValue(apiError(409, 'unknown revision'))
    await expect(resolve('/p/other/tasks/run-1')).resolves.toBe('/p/other/tasks/run-1')
  })

  it('checks a task\'s child commit, including git 409 diagnostics', async () => {
    vi.mocked(client.getRun).mockResolvedValue({ prNumber: 7, issueNumber: 7 } as never)
    vi.mocked(client.getRunCommit).mockRejectedValue(apiError(409, 'fatal: bad object deadbeef'))
    await expect(resolve('/p/other/tasks/run-1/commits/deadbeef')).resolves.toBe('/p/other/needs-you')
    expect(client.getRunCommit).toHaveBeenCalledWith('run-1', 'deadbeef', expect.objectContaining({ projectId: 'other' }))
    vi.mocked(client.getRunCommit).mockRejectedValue(apiError(409, 'task has no worktree'))
    await expect(resolve('/p/other/tasks/run-1/commits/abcd')).resolves.toBe('/p/other/tasks/run-1/commits/abcd')
    vi.mocked(client.getRunCommit).mockResolvedValue({} as never)
    await expect(resolve('/p/other/tasks/run-1/commits/abcd')).resolves.toBe('/p/other/tasks/run-1/commits/abcd')

  })

  it('keeps a workflow page when the catalog reported unreadable files', async () => {
    vi.mocked(client.getWorkflows).mockResolvedValue({
      workflows: [],
      issues: [{ path: '.ai/cezar/workflows/deploy.yaml', message: 'EACCES' }],
    } as never)
    await expect(resolve('/p/other/workflows/deploy')).resolves.toBe('/p/other/workflows/deploy')
  })

  it('keeps a listed workflow and goes home for an absent workflow in a readable catalog', async () => {
    vi.mocked(client.getWorkflows).mockResolvedValue({ workflows: [{ name: 'deploy' }], issues: [] } as never)
    await expect(resolve('/p/other/workflows/deploy')).resolves.toBe('/p/other/workflows/deploy')
    await expect(resolve('/p/other/workflows/old')).resolves.toBe('/p/other/needs-you')
  })

  it('does no network work for list pages or the home', async () => {
    await expect(resolve('/p/other/git')).resolves.toBe('/p/other/git')
    await expect(resolveProjectSwitch('other', null, ctx)).resolves.toBe('/p/other/needs-you')
    expect(client.getRun).not.toHaveBeenCalled()
  })
})

/** The existence answer per entity kind, as a table (hearsay-tools/cezarion#1775). The exported
 *  API shows only `false` (the project home) against everything else (the saved page), so a row
 *  says which of the two a click lands on and which requests were made. */
describe('resolveProjectSwitch: the answer for each entity kind', () => {
  const HOME = '/p/other/needs-you'
  const REPO = 'https://github.com/acme/widgets'
  const withRepo = (pathname: string) =>
    resolveProjectSwitch('other', saved(pathname), { ...ctx, repoBaseOf: () => REPO })
  const landing = async (pathname: string, resolver: (pathname: string) => Promise<string> = (to) => resolveProjectSwitch('other', saved(to), ctx)) => {
    const to = await resolver(pathname)
    return to === HOME ? 'home' : to === pathname ? 'kept' : to
  }
  const signalOf = expect.objectContaining({ signal: expect.any(AbortSignal) })
  const targetOf = expect.objectContaining({ projectId: 'other', signal: expect.any(AbortSignal) })

  /** Failures that every existence request maps the same way: only a 404 proves absence. */
  const FAILURES: [label: string, error: Error, landing: 'home' | 'kept'][] = [
    ['404', apiError(404), 'home'],
    ['500', apiError(500), 'kept'],
    ['403', apiError(403), 'kept'],
    ['a dead connection', apiError(0, 'offline'), 'kept'],
    ['a 409 off the commit routes', apiError(409, 'fatal: bad object deadbeef'), 'kept'],
  ]
  /** Segments the item routes refuse before any item request: not a positive safe integer. */
  const BAD_NUMBERS = ['0', '-1', '1.5', 'x', '99999999999999999999']

  describe.each([
    '/p/other/tasks/run-1',
    '/p/other/tasks/run-1/changes',
    '/p/other/tasks/run-1/files',
    '/p/other/tasks/run-1/commits',
  ])('task page %s', (pathname) => {
    it('is kept while the run exists, and asks for nothing else', async () => {
      vi.mocked(client.getRun).mockResolvedValue({} as never)
      expect(await landing(pathname)).toBe('kept')
      expect(client.getRun).toHaveBeenCalledWith(runAddress('run-1', { projectId: 'other' }), signalOf)
      expect(client.getRunCommit).not.toHaveBeenCalled()
      expect(client.getGithubItem).not.toHaveBeenCalled()
    })

    it.each(FAILURES)('answers a run lookup that fails with %s', async (_label, error, expected) => {
      vi.mocked(client.getRun).mockRejectedValue(error)
      expect(await landing(pathname)).toBe(expected)
    })
  })

  describe('task commit /tasks/:id/commits/:sha', () => {
    const pathname = '/p/other/tasks/run-1/commits/abc'

    it('asks for the run, then for the commit, in the target project', async () => {
      vi.mocked(client.getRun).mockResolvedValue({} as never)
      vi.mocked(client.getRunCommit).mockResolvedValue({} as never)
      expect(await landing(pathname)).toBe('kept')
      expect(client.getRunCommit).toHaveBeenCalledWith('run-1', 'abc', targetOf)
      expect(vi.mocked(client.getRun).mock.invocationCallOrder[0]).toBeLessThan(
        vi.mocked(client.getRunCommit).mock.invocationCallOrder[0] ?? 0,
      )
    })

    it.each([
      ['404', apiError(404), 'home'],
      ['500', apiError(500), 'kept'],
      ['a dead connection', apiError(0, 'offline'), 'kept'],
    ] as [string, Error, 'home' | 'kept'][])('never asks for the commit when the run lookup fails with %s', async (_label, error, expected) => {
      vi.mocked(client.getRun).mockRejectedValue(error)
      expect(await landing(pathname)).toBe(expected)
      expect(client.getRunCommit).not.toHaveBeenCalled()
    })

    it.each([
      ['404', apiError(404), 'home'],
      ['500', apiError(500), 'kept'],
      ['403', apiError(403), 'kept'],
      ['a dead connection', apiError(0, 'offline'), 'kept'],
    ] as [string, Error, 'home' | 'kept'][])('answers a commit lookup that fails with %s', async (_label, error, expected) => {
      vi.mocked(client.getRun).mockResolvedValue({} as never)
      vi.mocked(client.getRunCommit).mockRejectedValue(error)
      expect(await landing(pathname)).toBe(expected)
    })
  })

  describe.each(['issue', 'pr'] as const)('task %s page', (kind) => {
    const pathname = `/p/other/tasks/run-1/${kind}/7`
    const otherKind = kind === 'issue' ? { prNumber: 7 } : { issueNumber: 7 }

    beforeEach(() => {
      vi.mocked(client.getRun).mockResolvedValue((kind === 'issue' ? { issueNumber: 7 } : { prNumber: 7 }) as never)
    })

    it('keeps an item the task links and the forge has', async () => {
      vi.mocked(client.getGithubItem).mockResolvedValue({ available: true, item: { number: 7 } } as never)
      expect(await landing(pathname, withRepo)).toBe('kept')
      expect(client.getGithubItem).toHaveBeenCalledWith(kind, 7, {}, targetOf)
    })

    it('goes home when the forge has no such item', async () => {
      vi.mocked(client.getGithubItem).mockResolvedValue({ available: true, item: null } as never)
      expect(await landing(pathname, withRepo)).toBe('home')
    })

    it('keeps the page while the forge is unavailable', async () => {
      vi.mocked(client.getGithubItem).mockResolvedValue({ available: false, reason: 'no gh' } as never)
      expect(await landing(pathname, withRepo)).toBe('kept')
    })

    it.each(FAILURES)('answers an item request that fails with %s', async (_label, error, expected) => {
      vi.mocked(client.getGithubItem).mockRejectedValue(error)
      expect(await landing(pathname, withRepo)).toBe(expected)
    })

    it.each([
      ['404', apiError(404), 'home'],
      ['500', apiError(500), 'kept'],
    ] as [string, Error, 'home' | 'kept'][])('never asks for the item when the run lookup fails with %s', async (_label, error, expected) => {
      vi.mocked(client.getRun).mockRejectedValue(error)
      expect(await landing(pathname, withRepo)).toBe(expected)
      expect(client.getGithubItem).not.toHaveBeenCalled()
    })

    it.each(BAD_NUMBERS)('goes home for the number %s, after the run lookup and with no item request', async (bad) => {
      expect(await landing(`/p/other/tasks/run-1/${kind}/${bad}`, withRepo)).toBe('home')
      expect(client.getRun).toHaveBeenCalledTimes(1)
      expect(client.getGithubItem).not.toHaveBeenCalled()
    })

    it('goes home for a number the task does not link, when the repository is known', async () => {
      expect(await landing(`/p/other/tasks/run-1/${kind}/8`, withRepo)).toBe('home')
      expect(client.getGithubItem).not.toHaveBeenCalled()
    })

    it('keeps an item that another repository name on the same host links, and goes home for another host', async () => {
      const link = (host: string) => `https://${host}/acme/renamed/${kind === 'issue' ? 'issues' : 'pull'}/7`
      const linked = (host: string) => (kind === 'issue' ? { referencedIssueUrl: link(host) } : { pullRequestUrl: link(host) }) as never
      vi.mocked(client.getRun).mockResolvedValue(linked('github.com'))
      expect(await landing(pathname, withRepo)).toBe('kept')
      vi.mocked(client.getRun).mockResolvedValue(linked('git.example.com'))
      expect(await landing(pathname, withRepo)).toBe('home')
      expect(client.getGithubItem).not.toHaveBeenCalled()
    })

    it('goes home for a number the task links as the other kind', async () => {
      vi.mocked(client.getRun).mockResolvedValue(otherKind as never)
      expect(await landing(pathname, withRepo)).toBe('home')
      expect(client.getGithubItem).not.toHaveBeenCalled()
    })

    it('keeps an unlinked number when the repository is unknown', async () => {
      expect(await landing(`/p/other/tasks/run-1/${kind}/8`)).toBe('kept')
      expect(client.getGithubItem).not.toHaveBeenCalled()
    })
  })

  describe('repository commit /git/commits/:sha', () => {
    const pathname = '/p/other/git/commits/abc'

    it('keeps a commit the repository has', async () => {
      vi.mocked(client.getRepoCommit).mockResolvedValue({} as never)
      expect(await landing(pathname)).toBe('kept')
      expect(client.getRepoCommit).toHaveBeenCalledWith('abc', targetOf)
    })

    it.each([
      ['404', apiError(404), 'home'],
      ['500', apiError(500), 'kept'],
      ['403', apiError(403), 'kept'],
      ['a dead connection', apiError(0, 'offline'), 'kept'],
    ] as [string, Error, 'home' | 'kept'][])('answers a lookup that fails with %s', async (_label, error, expected) => {
      vi.mocked(client.getRepoCommit).mockRejectedValue(error)
      expect(await landing(pathname)).toBe(expected)
    })
  })

  describe.each([
    ['/p/other/github/issues/4', 'issue', 4],
    ['/p/other/github/prs/9', 'pr', 9],
    ['/p/other/github/prs/9/changes', 'pr', 9],
  ] as [string, 'issue' | 'pr', number][])('GitHub item %s', (pathname, kind, number) => {
    it('keeps an item the forge has', async () => {
      vi.mocked(client.getGithubItem).mockResolvedValue({ available: true, item: { number } } as never)
      expect(await landing(pathname)).toBe('kept')
      expect(client.getGithubItem).toHaveBeenCalledWith(kind, number, {}, targetOf)
    })

    it('goes home when the forge has no such item', async () => {
      vi.mocked(client.getGithubItem).mockResolvedValue({ available: true, item: null } as never)
      expect(await landing(pathname)).toBe('home')
    })

    it('keeps the page while the forge is unavailable', async () => {
      vi.mocked(client.getGithubItem).mockResolvedValue({ available: false, reason: 'no gh' } as never)
      expect(await landing(pathname)).toBe('kept')
    })

    it.each(FAILURES)('answers an item request that fails with %s', async (_label, error, expected) => {
      vi.mocked(client.getGithubItem).mockRejectedValue(error)
      expect(await landing(pathname)).toBe(expected)
    })

    it.each(BAD_NUMBERS)('goes home for the number %s with no request', async (bad) => {
      expect(await landing(pathname.replace(`/${number}`, `/${bad}`))).toBe('home')
      expect(client.getGithubItem).not.toHaveBeenCalled()
    })
  })

  describe('workflow /workflows/:name', () => {
    const pathname = '/p/other/workflows/deploy'

    it('keeps a listed workflow even when the catalog reports unreadable files', async () => {
      vi.mocked(client.getWorkflows).mockResolvedValue({
        workflows: [{ name: 'deploy' }],
        issues: [{ path: '.ai/cezar/workflows/other.yaml', message: 'EACCES' }],
      } as never)
      expect(await landing(pathname)).toBe('kept')
      expect(client.getWorkflows).toHaveBeenCalledWith(targetOf)
    })

    it.each(FAILURES)('answers a catalog request that fails with %s', async (_label, error, expected) => {
      vi.mocked(client.getWorkflows).mockRejectedValue(error)
      expect(await landing(pathname)).toBe(expected)
    })
  })

  describe.each([
    ['/p/other/automations/a1', ':automationId'],
    ['/p/other/automations/a1/log', ':automationId/log'],
  ])('screen entity %s', (pathname, subRoutePath) => {
    it('keeps a confirmed screen entity', async () => {
      vi.mocked(client.getCockpitScreenEntity).mockResolvedValue({ exists: true })
      expect(await landing(pathname)).toBe('kept')
      expect(client.getCockpitScreenEntity).toHaveBeenCalledWith('automations', subRoutePath, { automationId: 'a1' }, targetOf)
    })

    it('goes home when the screen entity does not exist', async () => {
      vi.mocked(client.getCockpitScreenEntity).mockResolvedValue({ exists: false })
      expect(await landing(pathname)).toBe('home')
    })

    it('keeps the page when the screen entity check is indeterminate (null)', async () => {
      vi.mocked(client.getCockpitScreenEntity).mockResolvedValue({ exists: null })
      expect(await landing(pathname)).toBe('kept')
    })

    it.each(FAILURES)('answers a screen entity request that fails with %s', async (_label, error, expected) => {
      vi.mocked(client.getCockpitScreenEntity).mockRejectedValue(error)
      expect(await landing(pathname)).toBe(expected)
    })
  })

  it('verifies only sub-routes declaring checkEntity: true on arbitrary plugin screens', async () => {
    const notesScreen = {
      id: 'notes',
      title: 'Notes',
      scope: 'project' as const,
      route: '/notes',
      entryUrl: '/api/v1/cockpit/screens/notes/entry.mjs',
      subRoutes: [
        { path: 'new', title: 'New note' },
        { path: ':noteId', title: 'Edit note', checkEntity: true },
        { path: 'preview/:noteId' },
      ],
    }
    const notesCtx = { ...ctx, screens: [notesScreen] }
    expect(projectSwitchTarget('other', saved('/p/other/notes/new'), notesCtx)).toEqual({ href: '/p/other/notes/new', verify: false })
    expect(projectSwitchTarget('other', saved('/p/other/notes/preview/n1'), notesCtx)).toEqual({ href: '/p/other/notes/preview/n1', verify: false })
    expect(projectSwitchTarget('other', saved('/p/other/notes/n1'), notesCtx)).toEqual({ href: '/p/other/notes/n1', verify: true })
    vi.mocked(client.getCockpitScreenEntity).mockResolvedValue({ exists: false })
    await expect(resolveProjectSwitch('other', saved('/p/other/notes/n1'), notesCtx)).resolves.toBe('/p/other/needs-you')
    expect(client.getCockpitScreenEntity).toHaveBeenCalledWith('notes', ':noteId', { noteId: 'n1' }, targetOf)
  })

  describe('the abort signal', () => {
    const requestSignals = () => [
      ...vi.mocked(client.getRun).mock.calls.map(([, opts]) => opts?.signal),
      ...vi.mocked(client.getRunCommit).mock.calls.map(([, , opts]) => opts?.signal),
      ...vi.mocked(client.getRepoCommit).mock.calls.map(([, opts]) => opts?.signal),
      ...vi.mocked(client.getGithubItem).mock.calls.map(([, , , opts]) => opts?.signal),
      ...vi.mocked(client.getWorkflows).mock.calls.map(([opts]) => opts?.signal),
      ...vi.mocked(client.getCockpitScreenEntity).mock.calls.map(([, , , opts]) => opts?.signal),
    ]

    it.each([
      ['/p/other/tasks/run-1', 1],
      ['/p/other/tasks/run-1/commits/abc', 2],
      ['/p/other/tasks/run-1/issue/7', 2],
      ['/p/other/tasks/run-1/pr/7', 2],
      ['/p/other/git/commits/abc', 1],
      ['/p/other/github/issues/4', 1],
      ['/p/other/github/prs/9', 1],
      ['/p/other/workflows/deploy', 1],
      ['/p/other/automations/a1', 1],
    ] as [string, number][])('reaches every request for %s', async (pathname, requests) => {
      vi.mocked(client.getRun).mockResolvedValue({ prNumber: 7, issueNumber: 7 } as never)
      vi.mocked(client.getRunCommit).mockResolvedValue({} as never)
      vi.mocked(client.getRepoCommit).mockResolvedValue({} as never)
      vi.mocked(client.getGithubItem).mockResolvedValue({ available: true, item: { number: 1 } } as never)
      vi.mocked(client.getWorkflows).mockResolvedValue({ workflows: [{ name: 'deploy' }], issues: [] } as never)
      vi.mocked(client.getCockpitScreenEntity).mockResolvedValue({ exists: true })
      expect(await landing(pathname, withRepo)).toBe('kept')
      const signals = requestSignals()
      expect(signals).toHaveLength(requests)
      expect(signals[0]).toBeInstanceOf(AbortSignal)
      for (const signal of signals) expect(signal).toBe(signals[0])
    })

    it('aborts the pending request at the check timeout and keeps the page', async () => {
      // Fake timers: the 2 500 ms check timeout is moved past, never waited for.
      vi.useFakeTimers()
      try {
        vi.mocked(client.getRun).mockResolvedValue({} as never)
        vi.mocked(client.getRunCommit).mockImplementation(
          (_id, _sha, opts) =>
            new Promise((_resolve, reject) => {
              const abort = () => reject(new DOMException('aborted', 'AbortError'))
              if (opts?.signal?.aborted) abort()
              else opts?.signal?.addEventListener('abort', abort)
            }),
        )
        const pending = landing('/p/other/tasks/run-1/commits/abc')
        await vi.advanceTimersByTimeAsync(2_500)
        await expect(pending).resolves.toBe('kept')
      } finally {
        vi.useRealTimers()
      }
    })
  })
})

it('waits for the destination screen registry and restores only a registered screen', () => {
  const page = saved('/p/other/demo/42', { search: '?x=1' })
  const demo = { id: 'demo', title: 'Demo', scope: 'project', route: '/demo', entryUrl: '/demo.mjs' } as const
  expect(projectSwitchTarget('other', page, { ...ctx, navigation: undefined }).pendingNavigation).toBe(true)
  expect(projectSwitchTarget('other', page, { ...ctx, screens: [] }).href).toBe('/p/other/needs-you')
  expect(projectSwitchTarget('other', page, { ...ctx, screens: [demo] })).toEqual({ href: '/p/other/demo/42?x=1', verify: false })
})
