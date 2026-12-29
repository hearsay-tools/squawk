import type { ComponentProps, ReactNode } from 'react'
import { githubItemSchema } from '@open-mercato/cezar-api-client/contract/github'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { queryKeys } from '@/api/query-keys'
import { createQueryClient } from '@/api/query-client'
import { AppShell } from '@/components/app-shell'
import { ThemeProvider } from '@/components/theme-provider'
import type { ApiRun } from '@open-mercato/cezar-api-client'

import { BUNDLED_FEATURE_CAPABILITIES, seedHealthCapabilities } from '@/test/capabilities.testkit'
import { makeHealthResponse } from '@/test/multi-host.testkit'

import { approvePath, pluginComponents, pluginItems, type PluginPlaceState } from './handoff-actions.testkit'
import { RunHeader, type RunTab } from './run-header'
import { SessionHeaderPortal } from './session-header'
import { SessionHeaderHarness } from './session-header.testkit'

/** The pushed task screen below md (#621): the shell's top bar carries back / title / state /
 *  run actions and RunHeader drops its own copy. jsdom has no media queries, so the viewport is a
 *  stub: `phone` decides what `(min-width: 768px)` answers. */
function stubViewport(phone: boolean) {
  vi.stubGlobal('matchMedia', () => ({ matches: !phone, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { headers: { 'content-type': 'application/json' } })))
}

beforeEach(() => stubViewport(true))
afterEach(() => {
  cleanup()
  clients.clear()
  vi.unstubAllGlobals()
  window.history.replaceState(null, '')
})

const record: ApiRun = {
  id: 'r1',
  title: 'do the thing plz',
  titleSummary: 'Reviewer agent presets',
  workflow: 'quick-task',
  task: 'Summarize what this project does.',
  status: RUN_STATUS.running,
  createdAt: '2026-07-14T12:00:00.000Z',
  tokensUsed: 0,
  inputTokens: 0,
  outputTokens: 0,
  archived: false,
  steps: [],
  prNumber: 451,
  diffStat: { adds: 10, dels: 2, files: 12 },
}

function Probe() {
  return <span data-testid="location">{useLocation().pathname}</span>
}

/** `mobileActivity` stands in for Session's phone Activity trigger: as in the task layout, the
 *  header renders the status slot and Session portals the trigger into it (hearsay-tools/squawk#4695). */
function renderScreen(entry = '/p/demo/tasks/r1', run: ApiRun = record, tab: RunTab = 'session', mobileActivity?: ReactNode, extra: Pick<ComponentProps<typeof RunHeader>, 'previewTab' | 'needsYouTab' | 'sidePane'> = {}) {
  return render(screenTree(entry, run, tab, mobileActivity, extra))
}

function screenTree(entry: string, run: ApiRun, tab: RunTab, mobileActivity: ReactNode | undefined, extra: Pick<ComponentProps<typeof RunHeader>, 'previewTab' | 'needsYouTab' | 'sidePane'>) {
  const header = mobileActivity === undefined
    ? <RunHeader run={run} tab={tab} {...extra} />
    : (
        <SessionHeaderHarness run={run} tab={tab} {...extra}>
          <SessionHeaderPortal desktop={null} mobile={mobileActivity} />
        </SessionHeaderHarness>
      )
  return (
    <QueryClientProvider client={queryClientFor(entry)}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[entry]}>
          <AppShell>
            <Routes>
              <Route path="/p/:projectId/tasks/:id" element={header} />
              <Route path="/" element={<p>tasks list</p>} />
            </Routes>
            <Probe />
          </AppShell>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>
  )
}

/** One query client per rendered screen, kept across a rerender of the same entry. */
const clients = new Map<string, ReturnType<typeof createQueryClient>>()
function queryClientFor(entry: string) {
  const client = clients.get(entry) ?? createQueryClient()
  clients.set(entry, client)
  return client
}

const topBar = () => document.querySelector('[data-slot="mobile-top-bar"]') as HTMLElement

describe('pushed task screen top bar', () => {
  it('keeps the copy button beside the title, outside the activity control', () => {
    renderScreen('/p/demo/tasks/r1', { ...record, squawkCode: '0814.2' })
    const bar = within(topBar())
    const copy = bar.getByRole('button', { name: 'Copy @0814.2' })
    expect(copy.textContent).toBe('0814.2')
    expect(copy.nextElementSibling?.contains(bar.getByRole('heading', { name: 'Reviewer agent presets' }))).toBe(true)
  })

  it('shows the login of the agent when it is not the host login', () => {
    renderScreen('/p/demo/tasks/r1', { ...record, agentsLogin: { login: 'acme-bot[bot]', id: 1234 } })
    expect(topBar().querySelector('[data-slot="agents-login-pill"]')?.textContent).toBe('acme-bot[bot]')
    cleanup()
    renderScreen()
    expect(document.querySelector('[data-slot="agents-login-pill"]')).toBeNull()
  })

  it('shows back, the title, its compact status pill and the run actions', () => {
    renderScreen()
    const bar = topBar()
    expect(bar.getAttribute('data-mode')).toBe('task')
    expect(within(bar).getByRole('button', { name: 'Back' })).toBeTruthy()
    expect(within(bar).getByText('Reviewer agent presets')).toBeTruthy()
    // Up to two lines, so tasks that share a prefix stay distinguishable.
    expect(within(bar).getByRole('heading', { name: 'Reviewer agent presets' }).className).toContain('line-clamp-2')
    // Two title lines and the pill grow the bar past 56px, with padding above and below them.
    const row = bar.querySelector('[data-slot="mobile-run-bar"]')?.parentElement as HTMLElement
    expect(row.className).toContain('min-h-[56px]')
    expect(row.className).toContain('py-2')
    expect(row.className).not.toMatch(/(^|\s)h-\[56px\]/)
    expect(bar.querySelector('[data-slot="mobile-run-title"]')?.className).toContain('gap-1')
    expect(within(bar).getByRole('button', { name: 'Run actions' })).toBeTruthy()
    // The compact pill states the status under the title; the raw status value never shows.
    expect(bar.querySelector('[data-slot="mobile-run-status"]')?.textContent).toBe('Running')
    expect(bar.textContent).not.toContain('running')
    // The project chrome is gone: this is a pushed screen, not a list.
    expect(within(bar).queryByRole('button', { name: 'Find a task or page' })).toBeNull()
    expect(bar.querySelector('[data-slot="project-switch"]')).toBeNull()
  })

  /** On a phone the run actions are a bottom sheet (hearsay-tools/squawk#4962): a click opens it. */
  const openMenu = () => {
    fireEvent.click(within(topBar()).getByRole('button', { name: 'Run actions' }))
    return within(document.querySelector('[data-slot="run-actions-sheet"] [data-slot="run-actions-menu"]') as HTMLElement)
  }
  /** "Rename" in the run actions menu (hearsay-tools/squawk#4581): the editor opens once the menu
   *  has closed, in a popover under the title. */
  const startRename = async () => {
    fireEvent.click(openMenu().getByRole('menuitem', { name: 'Rename' }))
    return await screen.findByRole('textbox', { name: 'Task title' })
  }

  it('moves "Proposed by" from the header into the run actions menu, which opens the proposer', async () => {
    const proposer = { ...record, id: 'p1', title: 'Release coordinator', titleSummary: undefined }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const body = String(input).includes('/runs/p1') ? proposer : {}
      return new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
    }))
    renderScreen('/p/demo/tasks/r1', { ...record, proposedByRunId: 'p1' })
    expect(document.querySelector('[data-slot="proposed-by-provenance"]')).toBeNull()
    const row = await openMenu().findByRole('menuitem', { name: 'Proposed by task Release coordinator, approved by operator' })
    fireEvent.click(row)
    await waitFor(() => expect(screen.getByTestId('location').textContent).toBe('/p/demo/tasks/p1'))
  })

  it('keeps "Proposed by" in the header at desktop width, with no menu row', async () => {
    stubViewport(false)
    renderScreen('/p/demo/tasks/r1', { ...record, proposedByRunId: 'p1' })
    expect(document.querySelector('[data-slot="run-header"] [data-slot="proposed-by-link"]')?.getAttribute('href')).toBe('/p/demo/tasks/p1')
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Run actions' }))
    expect(await screen.findByRole('menuitem', { name: 'Pin task' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: /^Proposed by/ })).toBeNull()
  })

  it('has no "Proposed by" row for a task no card proposed', () => {
    renderScreen()
    expect(openMenu().queryByRole('menuitem', { name: /^Proposed by/ })).toBeNull()
  })

  it('renames from the run actions menu; the bar keeps no pencil', async () => {
    renderScreen()
    const bar = topBar()
    expect(document.querySelectorAll('[aria-label="Rename task"]')).toHaveLength(0)
    const input = await startRename()
    // The input opens in a popover under the bar, so the bar keeps showing the title.
    await waitFor(() => expect(document.activeElement).toBe(input))
    expect(bar.querySelector('h1')?.textContent).toBe('Reviewer agent presets')
  })

  const patches = () => (fetch as ReturnType<typeof vi.fn>).mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === 'PATCH')

  it('Escape abandons a changed draft: no PATCH, title unchanged, focus back on the run actions button', async () => {
    renderScreen()
    const input = await startRename()
    fireEvent.change(input, { target: { value: 'A different title' } })
    fireEvent.keyDown(input, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Task title' })).toBeNull())
    expect(patches()).toHaveLength(0)
    expect(topBar().querySelector('h1')?.textContent).toBe('Reviewer agent presets')
    await waitFor(() => expect(document.activeElement).toBe(within(topBar()).getByRole('button', { name: 'Run actions' })))
  })

  it('Enter commits a changed draft exactly once and returns focus to the run actions button', async () => {
    renderScreen()
    const input = await startRename()
    fireEvent.change(input, { target: { value: 'A different title' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await waitFor(() => expect(patches()).toHaveLength(1))
    await waitFor(() => expect(screen.queryByRole('textbox', { name: 'Task title' })).toBeNull())
    expect(JSON.parse((patches()[0]![1] as RequestInit).body as string)).toEqual({ title: 'A different title' })
    await waitFor(() => expect(document.activeElement).toBe(within(topBar()).getByRole('button', { name: 'Run actions' })))
  })

  it('opens the same run actions menu from the … button', () => {
    renderScreen()
    const kebab = within(topBar()).getByRole('button', { name: 'Run actions' })
    // One kebab in the whole document: the header did not keep a second copy.
    expect(document.querySelectorAll('[aria-label="Run actions"]')).toHaveLength(1)
    // A press alone opens nothing: the sheet opens on the click.
    fireEvent.pointerDown(kebab)
    expect(document.querySelector('[data-slot="run-actions-menu"]')).toBeNull()
    fireEvent.click(kebab)
    const sheet = document.querySelector('[data-slot="run-actions-sheet"]') as HTMLElement
    expect(sheet.getAttribute('role')).toBe('dialog')
    // The sheet names the task beside its title.
    expect(sheet.querySelector('[data-slot="task-menu-task"]')?.textContent).toBe('Reviewer agent presets')
    const menu = sheet.querySelector('[data-slot="run-actions-menu"]') as HTMLElement
    expect(menu.getAttribute('role')).toBe('menu')
    expect(within(menu).getByRole('menuitem', { name: 'Pin task' })).toBeTruthy()
    // The same actions as the desktop menu, in the same groups; Rename is a phone row. A running
    // task offers nothing that removes it, so that group leaves no divider.
    expect([...menu.querySelectorAll('[role="group"]')].map((group) => [...group.querySelectorAll('[role="menuitem"]')].map((row) => row.getAttribute('data-action')))).toEqual([
      ['rename-task', 'pin-run'],
      ['task-settings'],
    ])
    expect(menu.querySelectorAll('[role="separator"]')).toHaveLength(1)
    expect(menu.querySelectorAll('[data-variant="destructive"]')).toHaveLength(0)
  })

  it('swaps the sheet to the task settings and back (hearsay-tools/squawk#4962)', async () => {
    seedHealthCapabilities(queryClientFor('/p/demo/tasks/r1'), BUNDLED_FEATURE_CAPABILITIES)
    renderScreen()
    const menu = openMenu()
    const row = menu.getByRole('menuitem', { name: 'Task settings' })
    expect(row.querySelector('[data-slot="task-menu-meta"]')).toBeNull()
    fireEvent.click(row)
    const sheet = document.querySelector('[data-slot="run-actions-sheet"]') as HTMLElement
    expect(sheet.querySelector('[data-slot="run-actions-menu"]')).toBeNull()
    const settings = within(sheet.querySelector('[data-slot="task-settings"]') as HTMLElement)
    expect(settings.getAllByRole('switch').map((control) => control.getAttribute('aria-label') ?? control.textContent)).toHaveLength(4)
    for (const name of ['Archive when Done', 'Auto-merge PR', 'Allow Squawk workers', 'Allow task messaging']) {
      expect(settings.getByRole('switch', { name })).toBeTruthy()
    }
    expect(sheet.querySelector('[data-slot="task-access-session-note"]')).not.toBeNull()
    const back = within(sheet).getByRole('button', { name: 'Back to task actions' })
    await waitFor(() => expect(document.activeElement).toBe(back))

    fireEvent.click(settings.getByRole('switch', { name: 'Auto-merge PR' }))
    await waitFor(() => expect(patches()).toHaveLength(1))
    expect(JSON.parse((patches()[0]![1] as RequestInit).body as string)).toEqual({ autoMergePr: true })

    fireEvent.click(back)
    expect(sheet.querySelector('[data-slot="task-settings"]')).toBeNull()
    const again = within(sheet).getByRole('menuitem', { name: 'Task settings' })
    await waitFor(() => expect(document.activeElement).toBe(again))
  })

  it('goes back through history when the app has some', () => {
    window.history.replaceState({ idx: 2 }, '')
    render(
      <QueryClientProvider client={createQueryClient()}>
        <ThemeProvider>
          <MemoryRouter initialEntries={['/p/demo/git', '/p/demo/tasks/r1']} initialIndex={1}>
            <AppShell>
              <Probe />
            </AppShell>
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    )
    fireEvent.click(within(topBar()).getByRole('button', { name: 'Back' }))
    // Not '/' (the cold-open fallback): with history, Back goes where the user came from.
    expect(screen.getByTestId('location').textContent).toBe('/p/demo/git')
  })

  it('falls back to Needs you when the screen was opened cold', () => {
    // A cold deep link has no in-app history entry to return to; navigate(-1) would leave the app.
    window.history.replaceState({ idx: 0 }, '')
    render(
      <QueryClientProvider client={createQueryClient()}>
        <ThemeProvider>
          <MemoryRouter initialEntries={['/p/demo/git', '/p/demo/tasks/r1']} initialIndex={1}>
            <AppShell>
              <Probe />
            </AppShell>
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    )
    fireEvent.click(within(topBar()).getByRole('button', { name: 'Back' }))
    // Not '/p/demo/git' (which navigate(-1) would give): the default landing view, unconditionally.
    expect(screen.getByTestId('location').textContent).toBe('/p/demo/needs-you')
  })

  it('keeps the list route on the project top bar', () => {
    renderScreen('/')
    expect(topBar().getAttribute('data-mode')).toBeNull()
    expect(within(topBar()).getByRole('button', { name: 'Find a task or page' })).toBeTruthy()
  })
})

describe('RunHeader below md on a pushed task screen', () => {
  it('counts the changed files only on the phone run-tabs', () => {
    renderScreen()
    const tabs = document.querySelector('[data-slot="run-tabs"]') as HTMLElement
    const links = within(tabs).getAllByRole('link')
    // `prNumber: 451` is an own-repo reference, so it adds its tab after Files (#692).
    expect(links.map((a) => a.textContent)).toEqual(['Session', 'Overview', 'Changes12', 'Commits', 'Files', 'Pull request #451'])
    // Commits has no count on the record; none is invented.
    expect(links[3]!.querySelector('[data-slot="tab-count"]')).toBeNull()
  })

  it('places the Needs you tab directly after Session on the phone run-tabs while a question waits', () => {
    renderScreen('/p/demo/tasks/r1', record, 'session', undefined, { needsYouTab: { count: 1, blocking: true } })
    const tabs = document.querySelector('[data-slot="run-tabs"]') as HTMLElement
    const links = within(tabs).getAllByRole('link')
    expect(links.map((a) => a.getAttribute('aria-label') ?? a.textContent)).toEqual([
      'Session', 'Needs you, 1 item, blocking', 'Overview', 'Changes12', 'Commits', 'Files', 'Pull request #451',
    ])
    expect(links[1]!.querySelector('[data-slot="needs-you-tab-dot"]')?.getAttribute('data-tone')).toBe('pending')
  })


  it('scrolls an active item tab into view on mount (#692)', () => {
    const scrolled: Element[] = []
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this) }
    try {
      renderScreen('/p/demo/tasks/r1', { ...record, issueNumber: 692 }, { kind: 'issue', number: 692 })
      const tabs = document.querySelector('[data-slot="run-tabs"]') as HTMLElement
      const active = within(tabs).getByRole('link', { name: 'Issue #692' })
      expect(active.getAttribute('aria-current')).toBe('page')
      expect(scrolled).toContain(active)
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })

  it('scrolls an active Preview tab into view, also when it appears late (hearsay-tools/squawk#4695)', () => {
    const scrolled: Element[] = []
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this) }
    try {
      const view = renderScreen('/p/demo/tasks/r1', record, 'preview', undefined, { previewTab: false })
      const tabs = document.querySelector('[data-slot="run-tabs"]') as HTMLElement
      expect(within(tabs).queryByRole('link', { name: /^Preview/ })).toBeNull()
      // The host's preview capability arrives with health, after the header mounted.
      view.rerender(screenTree('/p/demo/tasks/r1', record, 'preview', undefined, { previewTab: true }))
      const active = within(tabs).getByRole('link', { name: /^Preview/ })
      expect(active.getAttribute('aria-current')).toBe('page')
      expect(scrolled).toContain(active)
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })

  it('scrolls Session back into view when the header goes from Preview to Session (hearsay-tools/squawk#4695)', () => {
    const scrolled: Element[] = []
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this) }
    try {
      const view = renderScreen('/p/demo/tasks/r1', record, 'preview', undefined, { previewTab: true })
      const tabs = document.querySelector('[data-slot="run-tabs"]') as HTMLElement
      expect(scrolled).toContain(within(tabs).getByRole('link', { name: /^Preview/ }))
      // Closing Preview goes to Session; the same header stays mounted with its row scrolled right.
      view.rerender(screenTree('/p/demo/tasks/r1', record, 'session', undefined, { previewTab: true }))
      const session = within(tabs).getByRole('link', { name: 'Session' })
      expect(session.getAttribute('aria-current')).toBe('page')
      expect(scrolled.at(-1)).toBe(session)
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })

  it('scrolls the active tab into view once a late repo base makes it renderable (#692)', async () => {
    // A URL-only reference is own only once the project's repository is known, so its tab does not
    // exist until health answers. The scroll has to follow the tab, not the mount.
    let releaseHealth: (() => void) | undefined
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
      if (String(input) === '/api/v1/health') {
        await new Promise<void>((resolve) => { releaseHealth = resolve })
        return json({ ...makeHealthResponse('acme'), repo: { root: '/work/acme', branch: 'main', remote: 'git@github.com:acme/demo.git' } })
      }
      return json({})
    }))
    const scrolled: Element[] = []
    const original = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: Element) { scrolled.push(this) }
    try {
      renderScreen(
        '/p/demo/tasks/r1',
        { ...record, prNumber: undefined, pullRequestUrl: 'https://github.com/acme/demo/pull/9' },
        { kind: githubItemSchema.shape.kind.enum.pr, number: 9 },
      )
      const tabs = document.querySelector('[data-slot="run-tabs"]') as HTMLElement
      expect(within(tabs).queryByRole('link', { name: 'Pull request #9' })).toBeNull()
      await waitFor(() => expect(releaseHealth).toBeDefined())
      releaseHealth!()
      const active = await within(tabs).findByRole('link', { name: 'Pull request #9' })
      expect(active.getAttribute('aria-current')).toBe('page')
      await waitFor(() => expect(scrolled).toContain(active))
    } finally {
      Element.prototype.scrollIntoView = original
    }
  })

  it('swaps facet tabs in place below md, so Back still returns to the list', () => {
    window.history.replaceState({ idx: 1 }, '')
    render(
      <QueryClientProvider client={createQueryClient()}>
        <ThemeProvider>
          <MemoryRouter initialEntries={['/p/demo/git', '/p/demo/tasks/r1']} initialIndex={1}>
            <AppShell>
              <Routes>
                <Route path="/p/:projectId/tasks/:id/*" element={<RunHeader run={record} />} />
              </Routes>
              <Probe />
            </AppShell>
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    )
    const tabs = document.querySelector('[data-slot="run-tabs"]') as HTMLElement
    fireEvent.click(within(tabs).getByRole('link', { name: /Changes/ }))
    expect(screen.getByTestId('location').textContent).toBe('/p/demo/tasks/r1/changes')
    fireEvent.click(within(topBar()).getByRole('button', { name: 'Back' }))
    expect(screen.getByTestId('location').textContent).toBe('/p/demo/git')
  })

  it('omits the Changes count when the run has no diff', () => {
    renderScreen('/p/demo/tasks/r1', { ...record, diffStat: undefined })
    expect(document.querySelector('[data-slot="run-tabs"] [data-slot="tab-count"]')).toBeNull()
  })

  it('keeps the whole header in place at desktop width', () => {
    stubViewport(false)
    renderScreen()
    const header = document.querySelector('[data-slot="run-header"]') as HTMLElement
    expect(within(header).getByText('Reviewer agent presets')).toBeTruthy()
    expect(within(header).getByRole('button', { name: 'Run actions' })).toBeTruthy()
    expect(document.querySelector('[data-slot="mobile-run-title"]')).toBeNull()
    // The changed-file tally replaces the header's diff stat at every width (#1333).
    expect(document.querySelector('[data-slot="run-tabs"] [data-slot="tab-count"]')?.textContent).toBe('12')
  })
})

describe('RunHeader phone layout under the top bar (#621)', () => {
  const finished: ApiRun = { ...record, status: RUN_STATUS.done }

  it('renders no title row, so the facet tabs are the first thing under the top bar', () => {
    renderScreen('/p/demo/tasks/r1', finished, 'changes')
    const header = document.querySelector('[data-slot="run-header"]') as HTMLElement
    expect(header.querySelector('[data-slot="run-title-row"]')).toBeNull()
    expect(header.querySelector('[data-slot="run-mobile-actions"]')).toBeNull()
    expect(header.querySelector('[data-slot="run-tabs"]')).not.toBeNull()
  })

  it('renders no actions row when nothing applies', () => {
    renderScreen()
    const header = document.querySelector('[data-slot="run-header"]') as HTMLElement
    expect(header.querySelector('[data-slot="run-mobile-actions"]')).toBeNull()
  })

  it('shows the restore icon on the Unarchive row', async () => {
    renderScreen('/p/demo/tasks/r1', { ...finished, archived: true }, 'changes')
    fireEvent.click(within(topBar()).getByRole('button', { name: 'Run actions' }))
    const row = await screen.findByRole('menuitem', { name: 'Unarchive' })
    expect(row.querySelector('svg')?.classList.contains('lucide-archive-restore')).toBe(true)
  })

  it('puts Archive in the overflow menu on git tabs without a standalone actions row', async () => {
    renderScreen('/p/demo/tasks/r1', finished, 'changes')
    const header = document.querySelector('[data-slot="run-header"]') as HTMLElement
    expect(within(header).queryByRole('button', { name: /archive/i })).toBeNull()
    expect(header.querySelector('[data-slot="run-mobile-actions"]')).toBeNull()
    fireEvent.click(within(topBar()).getByRole('button', { name: 'Run actions' }))
    const archive = await screen.findByRole('menuitem', { name: 'Archive task' })
    expect(archive.getAttribute('data-action')).toBe('archive-task')
    // Archive opens the last group, above Delete.
    const last = [...document.querySelectorAll('[data-slot="run-actions-menu"] [role="group"]')].at(-1)!
    expect([...last.querySelectorAll('[role="menuitem"]')].map((row) => row.getAttribute('data-action'))).toEqual(['archive-task', 'delete-task'])
    // Only the action that deletes is red.
    expect([...document.querySelectorAll('[data-slot="run-actions-menu"] [data-variant="destructive"]')].map((row) => row.getAttribute('data-action'))).toEqual(['delete-task'])
    expect(within(topBar()).queryByRole('button', { name: /archive/i })).toBeNull()
  })

  it('puts the Activity trigger in the status line under the title, with no row below the tabs', async () => {
    renderScreen(
      '/p/demo/tasks/r1',
      record,
      'session',
      <button type="button" data-slot="run-activity-trigger-mobile">Activity</button>,
    )
    const header = document.querySelector('[data-slot="run-header"]') as HTMLElement
    const title = topBar().querySelector('[data-slot="mobile-run-title"]') as HTMLElement
    const room = title.querySelector('[data-slot="mobile-status-room"]') as HTMLElement
    // Session's trigger arrives by portal, once the header's slot has registered.
    const trigger = await within(room).findByRole('button', { name: 'Activity' })
    expect(trigger.closest('[data-slot="mobile-activity-slot"]')).not.toBeNull()
    expect(header.querySelector('[data-slot="run-activity-trigger-mobile"]')).toBeNull()
    expect(header.querySelector('[data-mobile-session-bar]')).toBeNull()
    expect(header.querySelector('[data-slot="run-mobile-actions"]')).toBeNull()
    // The trigger carries the status: no second static pill.
    expect(title.querySelector('[data-slot="mobile-run-status"]')).toBeNull()
  })

  it('has no Preview icon in the top bar: Preview is a tab in the tab row (hearsay-tools/squawk#4695)', () => {
    renderScreen('/p/demo/tasks/r1', { ...record, worktreePath: '/tmp/wt', previewServers: [] }, 'session', undefined, { previewTab: true })
    expect(document.querySelector('[data-slot="preview-toggle"]')).toBeNull()
    expect(within(topBar()).queryByRole('button', { name: /^Preview/ })).toBeNull()
    expect(within(topBar()).queryByRole('link', { name: /^Preview/ })).toBeNull()
    const tabs = document.querySelector('[data-slot="run-tabs"]') as HTMLElement
    expect(within(tabs).getByRole('link', { name: 'Preview' }).getAttribute('href')).toBe('/p/demo/tasks/r1/preview')
  })

  it('has no side-pane switch on the phone tab row, even where the layout offers one', () => {
    renderScreen('/p/demo/tasks/r1', record, 'session', undefined, { sidePane: { on: false, onChange: () => {} } })
    expect(screen.queryByRole('button', { name: 'Side pane' })).toBeNull()
    expect(document.querySelector('[data-slot="run-tab-actions"]')).toBeNull()
  })

  it('falls back to the static status pill on Changes without an Activity slot', () => {
    renderScreen('/p/demo/tasks/r1', finished, 'changes')
    const room = topBar().querySelector('[data-slot="mobile-status-room"]') as HTMLElement
    expect(room.querySelector('[data-slot="mobile-run-status"]')?.textContent).toBe('Done')
    expect(room.querySelector('[data-slot="run-activity-trigger-mobile"]')).toBeNull()
  })
})

describe('plugin task actions and badges on a phone (hearsay-tools/squawk#4581)', () => {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
  function serve(state: PluginPlaceState | (() => Promise<Response>)) {
    const sent: Array<{ path: string; method: string; body: unknown }> = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const path = String(input).replace('?archived=recent', '')
      const method = init.method ?? 'GET'
      sent.push({ path, method, body: typeof init.body === 'string' ? JSON.parse(init.body) as unknown : undefined })
      if (path === '/api/v1/health') return json({ ...makeHealthResponse('demo'), capabilities: BUNDLED_FEATURE_CAPABILITIES, cockpitComponents: pluginComponents })
      if (path.endsWith('/cockpit-items')) return typeof state === 'function' ? state() : json(pluginItems(state))
      if (path.endsWith(approvePath) && method === 'POST') return json({ ok: true })
      if (path === '/api/v1/projects') {
        return json({
          projects: [{ id: 'demo', name: 'demo', root: '/repo', addedAt: '', lastOpenedAt: '', source: 'local', status: 'ok' }],
          bootProject: 'demo',
          projectsDir: '~/cezar/projects',
        })
      }
      if (path.endsWith('/review-submit') && method === 'POST') return json({ ok: true })
      return json({})
    }))
    return sent
  }
  const openMenu = async () => {
    fireEvent.click(within(topBar()).getByRole('button', { name: 'Run actions' }))
    return within(await screen.findByRole('menu'))
  }

  it('opens a plugin dialog action from the run actions menu with its meta row', async () => {
    const sent = serve('dialog')
    renderScreen()
    const header = document.querySelector('[data-slot="run-header"]') as HTMLElement
    await waitFor(() => expect(sent.some((r) => r.path === '/api/v1/projects')).toBe(true))
    expect(within(header).queryByRole('button', { name: 'Request review' })).toBeNull()
    const menu = await openMenu()
    const action = await menu.findByRole('menuitem', { name: /^Request review…/ })
    expect(action.getAttribute('data-action')).toBe('review-request')
    const names = action.querySelector('[data-slot="task-menu-meta"]')
    expect(names?.textContent).toBe('Alice')
    expect(names?.getAttribute('title')).toBe('Alice: review.example/a')
    fireEvent.click(action)
    const dialog = within(await screen.findByRole('dialog'))
    await dialog.findByLabelText('Note')
    expect(dialog.getByText('Request review')).toBeTruthy()
    fireEvent.click(dialog.getByRole('button', { name: 'Submit review' }))
    await waitFor(() => expect(sent.some((r) => r.path.endsWith('/review-submit') && (r.body as { mode: string }).mode === 'review')).toBe(true))
  })

  it('renders dialog and request actions with a badge in mobile-status-room', async () => {
    const sent = serve('active')
    renderScreen('/p/demo/tasks/r1', record)
    const mark = await within(topBar()).findByRole('img', { name: 'In review: Alice' })
    expect(mark.textContent).toBe('')
    expect(mark.closest('[data-slot="mobile-status-room"]')).not.toBeNull()
    const menu = await openMenu()
    fireEvent.click(await menu.findByRole('menuitem', { name: /^Add review note…/ }))
    expect(within(await screen.findByRole('dialog')).getByText('Add review note')).toBeTruthy()
    await screen.findByLabelText('Note')
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click((await openMenu()).getByRole('menuitem', { name: 'Approve review' }))
    await waitFor(() => expect(sent.find((r) => r.method === 'POST' && r.path.endsWith(approvePath))?.body).toEqual({ providerId: 'reviews' }))
  })

  it('renders a request-only action and badge without meta', async () => {
    serve('request-only')
    renderScreen('/p/demo/tasks/r1', record)
    expect(await within(topBar()).findByRole('img', { name: 'In review' })).toBeTruthy()
    const menu = await openMenu()
    expect(await menu.findByRole('menuitem', { name: 'Approve review' })).toBeTruthy()
    expect(menu.queryByRole('menuitem', { name: /^Add review note…/ })).toBeNull()
    expect(document.querySelector('[data-slot="run-actions-menu"] [data-action^="review-"] [data-slot="task-menu-meta"]')).toBeNull()
  })

  it('drops plugin items and badge when cockpit-items fails after loading', async () => {
    let response: () => Promise<Response> = async () => json(pluginItems('active'))
    serve(() => response())
    const entry = '/p/demo/tasks/r1'
    renderScreen(entry, record)
    expect(await within(topBar()).findByRole('img', { name: 'In review: Alice' })).toBeTruthy()
    response = async () => json({ error: 'Unavailable' }, 500)
    await queryClientFor(entry).invalidateQueries({ queryKey: queryKeys.runs.cockpitItems('r1') })
    await waitFor(() => expect(within(topBar()).queryByRole('img', { name: /In review/ })).toBeNull())
    const menu = await openMenu()
    expect(menu.queryByRole('menuitem', { name: /Approve review|Request review|Add review note/ })).toBeNull()
  })

  it('shows no badge when cockpit-items returns actions without badges', async () => {
    serve('dialog')
    renderScreen()
    const menu = await openMenu()
    await menu.findByRole('menuitem', { name: /^Request review…/ })
    expect(topBar().querySelector('[data-slot="review-status"]')).toBeNull()
  })
})

it.each([360, 390])('shows the overflow cue only while tabs remain beyond the end at %spx', (width) => {
  renderScreen()
  const row = document.querySelector('[data-slot="run-tabs"]')!
  Object.defineProperties(row, {
    scrollWidth: { configurable: true, value: 600 },
    clientWidth: { configurable: true, value: width },
    scrollLeft: { configurable: true, value: 0 },
  })
  fireEvent.scroll(row)
  expect(row.getAttribute('data-overflow-end')).toBe('true')
  Object.defineProperty(row, 'scrollLeft', { configurable: true, value: 600 - width })
  fireEvent.scroll(row)
  expect(row.hasAttribute('data-overflow-end')).toBe(false)
})
