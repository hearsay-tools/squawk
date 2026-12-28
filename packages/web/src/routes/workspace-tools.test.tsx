import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MemoryRouter } from 'react-router'
import { WorkspaceToolsRoute } from './workspace-tools'
import { SEMANTIC_TEXT_CLASS } from '@/lib/status-semantics'
import { isPainted, paintClasses } from '@/test/paint'
import { RUNNERS_RESPONSE } from '@/test/runners.testkit'

const mocks = vi.hoisted(() => ({
  refetch: vi.fn(),
  copy: vi.fn(),
  allAvailable: false,
  answer: 'checks' as 'checks' | 'none' | 'empty' | 'error',
  pending: false,
  hint: 'Install the Codex CLI',
  version: '0.9',
  forge: undefined as { kind: string; available: boolean; reason?: string } | null | undefined,
  extra: [] as Array<{ name: string; available: boolean; hint?: string }>,
  plugins: undefined as { loaded: Array<{ name: string; source: 'bundled' | 'installed' | 'host'; version?: string }>; failed: Array<{ name: string; source: 'bundled' | 'installed' | 'host'; version?: string; error: string }> } | undefined,
}))
vi.mock('@/api/queries', () => ({
  useHealth: () => ({ data: mocks.answer === 'none' || mocks.answer === 'error' ? undefined : { version: '1.2.3', repoRoot: '/local/repo', repo: { root: '/local/repo', remote: 'https://github.com/acme/widgets.git' }, checks: mocks.answer === 'empty' ? [] : [{ name: 'git', available: true, version: '2.50' }, mocks.allAvailable ? { name: 'codex', available: true, version: mocks.version } : { name: 'codex', available: false, hint: mocks.hint }, ...mocks.extra], capabilities: {}, ...(mocks.forge === undefined ? {} : { forge: mocks.forge }), ...(mocks.plugins ? { plugins: mocks.plugins } : {}) }, refetch: mocks.refetch, isFetching: false, isError: mocks.answer === 'error' }),
  useProjects: () => (mocks.pending ? { data: undefined, isPending: true } : { data: { projectsDir: '/local/home/squawk/projects' } }),
  useWorkspaceConfig: () => ({ data: { homeDir: '/local/home' } }),
}))
vi.mock('@/api/runners', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/runners')>()
  return { ...actual, useRunners: () => (mocks.pending ? { data: undefined, isPending: true } : { data: RUNNERS_RESPONSE, isPending: false }) }
})
vi.mock('@/components/add-project-dialog', () => ({ AddProjectDialog: () => <div role="dialog" aria-label="Choose local folder" /> }))
vi.mock('@/components/clone-project-dialog', () => ({ CloneProjectDialog: () => <div role="dialog" aria-label="Clone repository" /> }))
vi.mock('@/components/create-project-dialog', () => ({ CreateProjectDialog: () => <div role="dialog" aria-label="New project" /> }))
afterEach(() => { cleanup(); vi.resetAllMocks(); mocks.allAvailable = false; mocks.answer = 'checks'; mocks.pending = false; mocks.hint = 'Install the Codex CLI'; mocks.version = '0.9'; mocks.extra = []; mocks.forge = undefined; mocks.plugins = undefined; vi.unstubAllGlobals() })

describe('Workspace tools', () => {
  it('opens all three project flows from the shared workspace page', () => {
    render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'Open local folder' }))
    expect(screen.getByRole('dialog', { name: 'Choose local folder' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Clone from GitHub' }))
    expect(screen.getByRole('dialog', { name: 'Clone repository' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'New project' }))
    expect(screen.getByRole('dialog', { name: 'New project' })).toBeTruthy()
  })

  it('links to the plugins page', () => {
    render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    expect(screen.getByRole('link', { name: 'Browse plugins' }).getAttribute('href')).toBe('/settings/global/plugins?tab=marketplace')
  })

  // A server that just started answers `/health` with no checks until its probes end.
  it.each(['none', 'empty'] as const)('lists the tools it is probing before the first checks arrive (health answer: %s)', (answer) => {
    mocks.answer = answer
    const { container } = render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    expect([...container.querySelectorAll('[data-slot="tool-row-pending"]')].map((row) => row.getAttribute('data-tool')))
      .toEqual([...RUNNERS_RESPONSE.runners.map(({ id }) => id), 'gh', 'git'])
    expect(container.querySelector('[data-slot="tool-row"]')).toBeNull()
    expect(screen.getByText('Checking installed tools…').getAttribute('role')).toBe('status')
    expect(screen.getByRole('link', { name: 'Browse plugins' })).toBeTruthy()
  })

  it('stops checking after an empty recheck, keeps the rows in place, and drops the message when the tools arrive', async () => {
    mocks.answer = 'empty'
    mocks.refetch.mockResolvedValue({ isError: false, data: { checks: [] } })
    const { container, rerender } = render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'Recheck tools' }))
    await waitFor(() => expect(container.querySelector('[data-slot="recheck-status"]')?.textContent).toMatch(/ — the server has not reported any tools yet\.$/))
    expect(container.querySelectorAll('[data-slot="tool-row-pending"] .animate-pulse')).toHaveLength(0)
    expect(container.querySelector('[data-slot="tool-row-pending"]')).not.toBeNull()
    expect(screen.queryByText('Checking installed tools…')).toBeNull()

    mocks.answer = 'checks'
    rerender(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    expect(container.querySelector('[data-slot="tool-row"]')).not.toBeNull()
    expect(container.querySelector('[data-slot="recheck-status"]')).toBeNull()
  })

  it('shows that it is checking again when a server that restarted after a recheck has no tools yet', async () => {
    mocks.refetch.mockResolvedValue({ isError: false, data: { checks: [{ name: 'git', available: true }] } })
    const { container, rerender } = render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'Recheck tools' }))
    await waitFor(() => expect(container.querySelector('[data-slot="recheck-status"]')).not.toBeNull())

    mocks.answer = 'empty'
    rerender(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    expect(container.querySelector('[data-slot="recheck-status"]')).toBeNull()
    expect(screen.getByText('Checking installed tools…')).toBeTruthy()
    expect(container.querySelector('[data-slot="tool-row-pending"] .animate-pulse')).not.toBeNull()
  })

  it('shows the error, and no pending rows, when the checks could not be read', () => {
    mocks.answer = 'error'
    const { container } = render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    expect(screen.getByRole('alert').textContent).toContain('Could not refresh tool diagnostics')
    expect(container.querySelector('[data-slot="tool-row-pending"]')).toBeNull()
  })

  it('draws the sections below the tools only once the runners list says how many rows there are', () => {
    mocks.answer = 'none'
    mocks.pending = true
    render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    expect(screen.queryByRole('heading', { name: 'Projects' })).toBeNull()
    expect(screen.queryByRole('link', { name: 'Browse plugins' })).toBeNull()
  })

  it('rechecks the real tool inventory and copies only the reported diagnostics', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: mocks.copy.mockResolvedValue(undefined) } })
    mocks.refetch.mockResolvedValue({ isError: false, data: { checks: [] } })
    render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'Recheck tools' }))
    expect(mocks.refetch).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostics' }))
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledTimes(1))
    expect(JSON.parse(mocks.copy.mock.calls[0]![0])).toEqual({ version: '1.2.3', checks: [{ name: 'git', available: true, version: '2.50' }, { name: 'codex', available: false, hint: 'Install the Codex CLI' }] })
    expect(screen.getByText('Not installed')).toBeTruthy()
  })

  it('explains tool status and offers setup inside valid diagnostic rows only for missing tools', () => {
    const { container } = render(<MemoryRouter initialEntries={['/tools']}><WorkspaceToolsRoute /></MemoryRouter>)
    const git = container.querySelector('[data-slot="tool-row"][data-tool="git"]')!
    const codex = container.querySelector('[data-slot="tool-row"][data-tool="codex"]')!
    expect(git.textContent).toContain('Installed')
    expect(git.textContent).toContain('git')
    expect(codex.textContent).toContain('Codex')
    expect(codex.textContent).toContain('Not installed')
    expect(codex.querySelector('[data-slot="tool-hint"]')?.textContent).toBe('Install the Codex CLI')
    expect(git.querySelector('[data-slot="tool-hint"]')).toBeNull()
    for (const row of container.querySelectorAll('[data-slot="tool-row"]')) {
      expect([...row.children].every((el) => el.tagName === 'DT' || el.tagName === 'DD')).toBe(true)
    }
    expect(codex.querySelector('[data-slot="tool-setup"]')?.parentElement?.tagName).toBe('DD')
    const setups = screen.getAllByRole('link', { name: 'Set up' })
    expect(setups).toHaveLength(1)
    expect(codex.querySelector('[data-slot="tool-setup"]')).toBe(setups[0])
    expect(setups[0]!.getAttribute('href')).toBe('/settings/global/agents#agent-codex')
    expect(screen.getByRole('link', { name: 'Tool settings' }).getAttribute('href')).toBe('/settings/global/agents')
    // The chevrons are icons, as on Reports, not a text "›" in the link name.
    for (const link of [setups[0]!, screen.getByRole('link', { name: 'Tool settings' })]) {
      expect(link.textContent).not.toContain('›')
      expect(link.querySelector('svg[aria-hidden="true"]')).not.toBeNull()
    }
  })

  it.each([
    { forge: null, note: 'No GitHub remote detected — the GitHub page is hidden. Every plain-git feature still works.' },
    { forge: { kind: 'github', available: false, reason: 'gh not logged in' }, note: 'GitHub is unreachable — gh not logged in. The GitHub page has no data until it comes back.' },
    { forge: { kind: 'github', available: true }, note: undefined },
  ])('says why the GitHub page is absent or empty, and nothing while GitHub answers: $note', ({ forge, note }) => {
    mocks.forge = forge
    const { container } = render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    expect(container.querySelector('[data-slot="forge-note"]')?.textContent).toBe(note)
  })

  it('leads with tool diagnostics and keeps project onboarding compact below them', () => {
    const { container } = render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    const diagnostics = screen.getByRole('heading', { name: 'Tools diagnostics' })
    const projects = screen.getByRole('heading', { name: 'Projects' })
    expect(diagnostics.compareDocumentPosition(projects) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    // One project must not dominate a workspace page: the launch repo and its remote are gone.
    expect(screen.queryByRole('heading', { name: 'Active project' })).toBeNull()
    expect(container.textContent).not.toContain('/local/repo')
    expect(container.textContent).not.toContain('acme/widgets')
    // The checkout folder stays, through the shared path primitive, shortened against home.
    const checkout = container.querySelector('[data-slot="projects-checkout"] [data-slot="path"]')!
    expect(checkout.textContent).toBe('~/squawk/projects')
    expect(checkout.getAttribute('title')).toBe('/local/home/squawk/projects')
  })

  it('says when a recheck finished and how many tools are available', async () => {
    mocks.refetch.mockResolvedValue({ isError: false, data: { checks: [{ name: 'git', available: true }, { name: 'codex', available: false }] } })
    const { container } = render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    expect(container.querySelector('[data-slot="recheck-status"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Recheck tools' }))
    await waitFor(() => expect(container.querySelector('[data-slot="recheck-status"]')?.textContent).toMatch(/^Rechecked at .+ — 1 of 2 tools available\.$/))
    // The line fills a polite live region that was already mounted, so it is announced.
    const region = container.querySelector('[data-slot="recheck-status"]')!.closest('[role="status"]')
    expect(region?.getAttribute('aria-live')).toBe('polite')
  })

  it('shows no completion line when a recheck fails', async () => {
    mocks.refetch.mockResolvedValue({ isError: true, data: undefined })
    const { container } = render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    fireEvent.click(screen.getByRole('button', { name: 'Recheck tools' }))
    // Let the click handler's awaited refetch settle before asserting nothing appeared.
    await act(async () => { await mocks.refetch.mock.results[0]?.value })
    expect(container.querySelector('[data-slot="recheck-status"]')).toBeNull()
  })

  it('links a missing git or gh to its install guide instead of an Agents card it does not have', () => {
    mocks.extra = [{ name: 'gh', available: false, hint: 'install the GitHub CLI and run `gh auth login`' }]
    const { container } = render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    const gh = container.querySelector('[data-slot="tool-row"][data-tool="gh"]')!
    const link = gh.querySelector('[data-slot="tool-setup"]')!
    expect(link.textContent).toContain('Install guide')
    expect(link.getAttribute('href')).toBe('https://cli.github.com/')
    expect(link.getAttribute('target')).toBe('_blank')
    expect(link.getAttribute('rel')).toBe('noreferrer')
    expect(link.parentElement?.tagName).toBe('DD')
    expect(screen.getAllByRole('link', { name: /Set up/ })).toHaveLength(1)
  })

  it('has no "Set up" link when every tool is available', () => {
    mocks.allAvailable = true
    render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    expect(screen.queryByRole('link', { name: /Set up/ })).toBeNull()
    expect(screen.getByRole('link', { name: 'Tool settings' })).toBeTruthy()
  })

  it('shows a dry-run version as a neutral Simulated mode with a Dry run badge and raw tooltip', () => {
    mocks.allAvailable = true
    mocks.version = 'mock (HSQ_DRY_RUN=1)'
    const { container } = render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    const codex = container.querySelector('[data-slot="tool-row"][data-tool="codex"]')!
    const pill = codex.querySelector('[data-slot="tool-dry-run"]')
    expect(pill?.textContent).toBe('Dry run')
    expect(pill?.getAttribute('title')).toBe('mock (HSQ_DRY_RUN=1)')
    expect(codex.textContent).toContain('Simulated')
    expect(codex.textContent).not.toContain('Installed')
    expect(codex.textContent).not.toContain('HSQ_DRY_RUN')
    expect(codex.querySelector('[data-slot="status-dot"]')?.getAttribute('data-tone')).toBe('neutral')
    expect(codex.querySelector('[data-slot="status-dot"]')?.getAttribute('data-shape')).toBe('ring')
    expect(paintClasses(pill!, 'ink')).toEqual([SEMANTIC_TEXT_CLASS.neutral])
    expect(isPainted(paintClasses(pill!, 'fill'))).toBe(true)
    // A real version still reads inline.
    expect(container.querySelector('[data-slot="tool-row"][data-tool="git"]')?.textContent).toContain('Installed· 2.50')
  })

  it('renders backticked CLI commands as code chips and capitalizes leading Install', () => {
    mocks.hint = 'install gh and run `gh auth login`'
    const { container } = render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    const hint = container.querySelector('[data-slot="tool-hint"]')!
    expect(hint.textContent).toBe('Install gh and run gh auth login')
    expect(hint.querySelector('code')?.textContent).toBe('gh auth login')
  })

  it('shows skipped plugins with their reason when health reports them, hides the section when empty, and includes them in Copy diagnostics', async () => {
    vi.stubGlobal('navigator', { clipboard: { writeText: mocks.copy.mockResolvedValue(undefined) } })
    const empty = render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    expect(empty.container.querySelector('[data-slot="skipped-plugins-section"]')).toBeNull()
    cleanup()

    mocks.plugins = {
      loaded: [{ name: 'claude', source: 'bundled' }],
      failed: [
        { name: 'reports', source: 'installed', version: '0.19.0', error: 'incompatible Squawk version; run `hsq plugins` on the host for details' },
        { name: 'broken', source: 'host', error: 'missing index.mjs or index.js' },
      ],
    }
    const { container } = render(<MemoryRouter><WorkspaceToolsRoute /></MemoryRouter>)
    expect(screen.getByRole('heading', { name: 'Skipped plugins' })).toBeTruthy()
    const rows = [...container.querySelectorAll('[data-slot="skipped-plugin-row"]')]
    expect(rows).toHaveLength(2)
    expect(rows[0]!.getAttribute('data-plugin')).toBe('reports')
    expect(rows[0]!.textContent).toContain('installed')
    expect(rows[0]!.textContent).toContain('v0.19.0')
    expect(rows[0]!.querySelector('[data-slot="skipped-plugin-error"] code')?.textContent).toBe('hsq plugins')
    expect(rows[1]!.getAttribute('data-plugin')).toBe('broken')
    expect(rows[1]!.querySelector('[data-slot="skipped-plugin-error"]')?.textContent).toBe('missing index.mjs or index.js')

    fireEvent.click(screen.getByRole('button', { name: 'Copy diagnostics' }))
    await waitFor(() => expect(mocks.copy).toHaveBeenCalledTimes(1))
    expect(JSON.parse(mocks.copy.mock.calls[0]![0]).plugins).toEqual(mocks.plugins)
  })
})
