import { productCommand } from '@/lib/product-name'
import { QueryClientProvider } from '@tanstack/react-query'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { queryKeys } from '@/api/queries'
import { RUNNERS_WITH_UNFAMILIAR, seedRunners } from '@/test/runners.testkit'
import { createQueryClient } from '@/api/query-client'
import type { AgentConfigFile, AgentConfigListing } from '@open-mercato/cezar-api-client'
import { Toaster, resetToasts } from '@/components/ui/toaster'
import { hasUnsentInput, trackTyping } from '@/lib/version-reload'
import { AgentConfigSection } from './agent-config-section'
import { SettingsDraftScope } from './settings-save-bar'
import { WORKSPACE_CONFIG } from '@/test/workspace-config.testkit'
import { MemoryRouter } from 'react-router'

/**
 * Settings → Agent config (#404, per-agent regrouping per spec
 * 2026-07-17-agent-config-by-agent): the SURFACE honoring the API contract
 * (pinned server-side in src/server/agent-config-api.test.ts). Covers the agent
 * selector, per-agent grouping (incl. shared files under every reader and the
 * MCP subsection with Claude's read-only user scopes), the vendor precedence
 * string, the read-only hosted render, and a save round-trip.
 */

function fileOf(over: Partial<AgentConfigFile> & Pick<AgentConfigFile, 'id' | 'label'>): AgentConfigFile {
  return {
    runners: ['claude'],
    kind: 'settings',
    scope: 'project',
    format: 'json',
    tracked: 'tracked',
    seeded: false,
    holdsMcp: false,
    precedence: 'Overrides user settings key by key.',
    docsUrl: 'https://code.claude.com/docs/en/settings',
    path: `/repo/${over.label}`,
    exists: true,
    size: 10,
    version: 'v1',
    writable: true,
    ...over,
  }
}

const HEALTH = {
  version: '0.0.0',
  repoRoot: '/repo',
  repo: null,
  checks: [{ name: 'claude', available: true }],
  defaultRunner: 'claude',
  forge: null,
  projects: [],
  bootProject: 'default',
  capabilities: { localHandoff: true, settingsAdmin: true, remoteSettingsAdmin: false },
}

/** A remote cockpit whose host operator ran `cez remote-settings enable` (hearsay-tools/cezarion#2428). */
const REMOTE_ADMIN = { localHandoff: false, settingsAdmin: true, remoteSettingsAdmin: true }

function serve(listing: AgentConfigListing, fileContent = '{"a":1}', capabilities: object = HEALTH.capabilities) {
  let content = fileContent
  let version = 'v1'
  const json = (payload: unknown, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/v1/health')) return json({ ...HEALTH, capabilities })
      if (url.endsWith('/api/v1/workspace/config')) return json({ ...WORKSPACE_CONFIG, homeDir: SERVER_HOME })
      if (url.endsWith('/api/v1/agent-config')) return json(listing)
      if (url.includes('/api/v1/agent-config/') && method === 'GET') {
        return json({ id: 'x', path: '/repo/x', exists: true, content, version })
      }
      if (url.includes('/api/v1/agent-config/') && method === 'PUT') {
        const body = init?.body ? (JSON.parse(String(init.body)) as { content?: string }) : undefined
        content = body?.content ?? '{"a":2}'
        version = 'v2'
        return json({ id: 'x', path: '/repo/x', exists: true, content, version })
      }
      return json({ error: 'unexpected' }, 500)
    }),
  )
}

/** What the stubbed server answers right now; a case changes it to act as the host operator. */
interface LiveServer { capabilities: object; listing: AgentConfigListing; putStatus: number }

function serveLive(server: LiveServer) {
  const json = (payload: unknown, status = 200) =>
    new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      if (url.endsWith('/api/v1/health')) return json({ ...HEALTH, capabilities: server.capabilities })
      if (url.endsWith('/api/v1/workspace/config')) return json({ ...WORKSPACE_CONFIG, homeDir: SERVER_HOME })
      if (url.endsWith('/api/v1/agent-config')) return json(server.listing)
      if (url.includes('/api/v1/agent-config/') && method === 'GET') {
        return json({ id: 'x', path: '/repo/x', exists: true, content: '{"a":1}', version: 'v1' })
      }
      if (url.includes('/api/v1/agent-config/') && method === 'PUT') {
        if (server.putStatus === 409) {
          return json({ error: `editing agent config is disabled on this remote cockpit — run \`${productCommand()} remote-settings enable\` on the host to allow it` }, 409)
        }
        return json({ id: 'x', path: '/repo/x', exists: true, content: '{"a":2}', version: 'v2' })
      }
      return json({ error: 'unexpected' }, 500)
    }),
  )
}

/** The stubbed server's home folder — deliberately not under /home or /Users. */
const SERVER_HOME = '/tmp/run-1/server-home'

const READ_ONLY_REMOTE = { localHandoff: false, settingsAdmin: false, remoteSettingsAdmin: false }
const SETTINGS_FILE = fileOf({ id: 'claude.project.settings', label: '.claude/settings.json' })

function renderSection(client = seedRunners(createQueryClient())) {
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <SettingsDraftScope>
          <AgentConfigSection />
        </SettingsDraftScope>
      </MemoryRouter>
      <Toaster />
    </QueryClientProvider>,
  )
}

function agentTab(agent: string): HTMLElement {
  const el = document.querySelector(`[data-slot="agent-config-agent"][data-agent="${agent}"]`)
  expect(el).toBeTruthy()
  return el as HTMLElement
}

/** The file list. A selected file's name shows in the editor too, so file lookups stay inside the list. */
function nav() {
  const el = document.querySelector('[data-slot="agent-config-nav"]')
  expect(el).toBeTruthy()
  return within(el as HTMLElement)
}

function findInNav(label: string): Promise<HTMLElement> {
  return waitFor(() => nav().getByText(label))
}

const barState = () => document.querySelector('[data-slot="settings-save-bar"]')?.getAttribute('data-state') ?? null

afterEach(() => {
  act(() => resetToasts())
  cleanup()
  vi.unstubAllGlobals()
})

describe('AgentConfigSection', () => {
  it('lists each agent tab’s files and opens a selected file in the editor', async () => {
    serve({ editable: true, userMcp: null, files: [
      fileOf({ id: 'claude.memory', label: 'CLAUDE.md', kind: 'memory', format: 'markdown' }),
      fileOf({ id: 'claude.settings', label: '.claude/settings.json' }),
      fileOf({ id: 'claude.mcp', label: '.mcp.json', kind: 'mcp', holdsMcp: true }),
      fileOf({ id: 'claude.user', label: '~/.claude/settings.json', scope: 'user' }),
      fileOf({ id: 'codex.memory', label: 'AGENTS.md', runners: ['codex'], kind: 'memory' }),
    ] })
    renderSection()
    await waitFor(() => expect(agentTab('claude').getAttribute('role')).toBe('tab'))
    expect(nav().getByText('~/.claude/settings.json')).toBeTruthy()
    fireEvent.click(nav().getByText('.mcp.json'))
    await waitFor(() => expect(screen.getByLabelText('.mcp.json contents')).toBeTruthy())
    fireEvent.click(agentTab('codex'))
    await waitFor(() => expect(nav().getByText('AGENTS.md')).toBeTruthy())
    expect(nav().queryByText('.claude/settings.json')).toBeNull()
  })

  it('shows the full filename on its own line, with status on a subline below it', async () => {
    serve({ editable: true, userMcp: null, files: [
      fileOf({ id: 'claude.settings', label: '.claude/settings.local.json', exists: false }),
    ] })
    renderSection()
    const name = await findInNav('.claude/settings.local.json')
    expect(name.getAttribute('data-slot')).toBe('agent-config-file-name')
    expect(name.className).not.toContain('truncate')
    const button = name.closest('[data-slot="agent-config-file"]')!
    expect(button.querySelector('[data-slot="agent-config-file-meta"]')?.textContent).toContain('Not created')
  })

  it('renders the agent selector with a not-installed badge from health', async () => {
    serve({
      editable: true,
      files: [fileOf({ id: 'claude.project.settings', label: '.claude/settings.json' })],
      userMcp: null,
    })
    renderSection()
    await waitFor(() => expect(agentTab('claude')).toBeTruthy())
    expect(agentTab('claude').getAttribute('data-selected')).toBe('true')
    // health only reports claude available — the other three carry the badge
    await waitFor(() => expect(agentTab('codex').textContent).toContain('Not installed'))
    expect(agentTab('opencode').textContent).toContain('Not installed')
    expect(agentTab('pi').textContent).toContain('Not installed')
    expect(agentTab('claude').textContent).not.toContain('Not installed')
  })

  it('Pi’s pane lists its files and states why the MCP group is empty and what to try', async () => {
    serve({
      editable: true,
      files: [
        fileOf({ id: 'pi.user.settings', label: '~/.pi/agent/settings.json', runners: ['pi'], scope: 'user', tracked: 'outside-repo' }),
        fileOf({ id: 'pi.project.settings', label: '.pi/settings.json', runners: ['pi'] }),
        fileOf({ id: 'project.agents', label: 'AGENTS.md', runners: ['codex', 'opencode', 'pi'], kind: 'memory', format: 'markdown' }),
      ],
      userMcp: null,
    })
    renderSection()
    await waitFor(() => expect(agentTab('pi')).toBeTruthy())
    fireEvent.click(agentTab('pi'))
    await waitFor(() => expect(nav().getByText('.pi/settings.json')).toBeTruthy())
    expect(nav().getByText('~/.pi/agent/settings.json')).toBeTruthy()
    expect(nav().getByText('AGENTS.md')).toBeTruthy()
    const mcpGroup = document.querySelector('[data-slot="agent-config-group"][data-group="mcp"][data-agent="pi"]')!
    expect(mcpGroup).toBeTruthy()
    expect(mcpGroup.querySelector('[data-slot="agent-config-group-empty"]')).not.toBeNull()
    expect(mcpGroup.querySelectorAll('[data-slot="agent-config-file"]').length).toBe(0)
  })

  it('a plugin runner’s pane lists its YAML settings and MCP files, labelled yaml, with no empty-state copy', async () => {
    serve(
      {
        editable: true,
        files: [
          fileOf({ id: 'zed-agent.user.settings', label: '~/.zed/config.yml', runners: ['zed-agent'], scope: 'user', format: 'yaml', tracked: 'outside-repo' }),
          fileOf({ id: 'zed-agent.project.mcp', label: '.zed/mcp.json', runners: ['zed-agent'], kind: 'mcp', holdsMcp: true }),
        ],
        userMcp: null,
      },
      'retry:\n  enabled: true\n',
    )
    renderSection(seedRunners(createQueryClient(), RUNNERS_WITH_UNFAMILIAR))
    await waitFor(() => expect(agentTab('zed-agent')).toBeTruthy())
    fireEvent.click(agentTab('zed-agent'))
    await waitFor(() => expect(nav().getByText('~/.zed/config.yml')).toBeTruthy())
    expect(nav().getAllByText('.zed/mcp.json').length).toBeGreaterThan(0)
    fireEvent.click(nav().getByText('~/.zed/config.yml'))
    await waitFor(() => expect(screen.getByLabelText('~/.zed/config.yml contents')).toBeTruthy())
    expect(screen.getByText('yaml')).toBeTruthy()
    expect(document.querySelector('[data-slot="agent-config-group-empty"]')).toBeNull()
  })

  it('an empty group without empty-state copy still renders nothing (Claude’s MCP stays as it was)', async () => {
    serve({
      editable: true,
      files: [fileOf({ id: 'claude.project.settings', label: '.claude/settings.json' })],
      userMcp: null,
    })
    renderSection()
    await waitFor(() => expect(nav().getByText('.claude/settings.json')).toBeTruthy())
    expect(document.querySelector('[data-slot="agent-config-group"][data-group="mcp"][data-agent="claude"]')).toBeNull()
  })

  it('shows only the selected agent’s files and lists Codex config.toml files once with a settings+MCP note', async () => {
    serve({
      editable: true,
      files: [
        fileOf({ id: 'claude.project.settings', label: '.claude/settings.json' }),
        fileOf({ id: 'codex.user.config', label: '~/.codex/config.toml', runners: ['codex'], scope: 'user', format: 'toml', tracked: 'outside-repo', holdsMcp: true }),
        fileOf({ id: 'codex.project.config', label: '.codex/config.toml', runners: ['codex'], format: 'toml', holdsMcp: true }),
      ],
      userMcp: null,
    })
    renderSection()
    await waitFor(() => expect(nav().getByText('.claude/settings.json')).toBeTruthy())
    expect(nav().queryByText('.codex/config.toml')).toBeNull()

    fireEvent.click(agentTab('codex'))
    await waitFor(() => expect(nav().getAllByText('.codex/config.toml')).toHaveLength(1))
    expect(nav().getAllByText('~/.codex/config.toml')).toHaveLength(1)
    expect(nav().queryByText('.claude/settings.json')).toBeNull()
    // Each config.toml appears once under Settings (not duplicated under MCP), with a clear settings+MCP note.
    const groups = [...document.querySelectorAll('[data-slot="agent-config-group"]')].map((el) =>
      el.getAttribute('data-group'),
    )
    expect(groups).toEqual(['settings'])
    expect(document.querySelector('[data-slot="agent-config-group"][data-group="settings"]')?.textContent).toContain('MCP')
    // Opening a holdsMcp config still keeps the MCP local-execution warning in the editor.
    expect(screen.getByText('Review server commands before saving. MCP servers execute locally.')).toBeTruthy()
  })

  it('a file read by several agents appears under every one of them (runners[], not runners[0])', async () => {
    serve({
      editable: true,
      files: [fileOf({ id: 'project.agents', label: 'AGENTS.md', runners: ['codex', 'opencode'], kind: 'memory', format: 'markdown' })],
      userMcp: null,
    })
    renderSection()
    await waitFor(() => expect(agentTab('codex')).toBeTruthy())
    fireEvent.click(agentTab('codex'))
    await waitFor(() => expect(nav().getAllByText('AGENTS.md')[0]).toBeTruthy())
    fireEvent.click(agentTab('opencode'))
    await waitFor(() => expect(nav().getAllByText('AGENTS.md')[0]).toBeTruthy())
  })

  it('Claude’s MCP group lists the user/local scopes read-only', async () => {
    serve({
      editable: true,
      files: [fileOf({ id: 'claude.project.mcp', label: '.mcp.json', kind: 'mcp', holdsMcp: true })],
      userMcp: { path: '~/.claude.json', servers: ['github', 'sentry'], readable: true },
    })
    renderSection()
    await waitFor(() => expect(nav().getByText('.mcp.json')).toBeTruthy())
    const block = document.querySelector('[data-slot="agent-config-user-mcp"]')!
    expect(block).toBeTruthy()
    expect(block.textContent).toContain('github')
    expect(block.textContent).toContain('sentry')
    // the block belongs to Claude's pane only
    fireEvent.click(agentTab('codex'))
    await waitFor(() => expect(document.querySelector('[data-slot="agent-config-user-mcp"]')).toBeNull())
  })

  it('a file selection never survives an agent switch', async () => {
    serve({
      editable: true,
      files: [
        fileOf({ id: 'claude.project.settings', label: '.claude/settings.json' }),
        fileOf({ id: 'opencode.project.config', label: 'opencode.json', runners: ['opencode'], holdsMcp: true }),
      ],
      userMcp: null,
    })
    renderSection()
    await waitFor(() => expect(nav().getByText('.claude/settings.json')).toBeTruthy())
    fireEvent.click(nav().getByText('.claude/settings.json'))
    await waitFor(() => expect(screen.getByLabelText('.claude/settings.json contents')).toBeTruthy())
    fireEvent.click(agentTab('opencode'))
    await waitFor(() => expect(screen.queryByLabelText('.claude/settings.json contents')).toBeNull())
  })

  it('opens the agent’s first project file on load, with its scope and vendor precedence, before any click', async () => {
    serve({
      editable: true,
      files: [
        fileOf({ id: 'claude.user.settings', label: '~/.claude/settings.json', scope: 'user', tracked: 'outside-repo' }),
        fileOf({ id: 'claude.project.settings', label: '.claude/settings.json' }),
        fileOf({ id: 'codex.user.config', label: '~/.codex/config.toml', runners: ['codex'], scope: 'user', format: 'toml', tracked: 'outside-repo' }),
      ],
      userMcp: { path: '~/.claude.json', servers: [], readable: true },
    })
    renderSection()
    // The project file opens, not the user-wide file listed above it.
    expect(await screen.findByLabelText('.claude/settings.json contents')).toBeTruthy()
    expect(document.querySelector('[data-slot="agent-config-precedence"]')?.textContent).toBe('Overrides user settings key by key.')
    expect(document.querySelector('[data-slot="agent-config-editor-empty"]')).toBeNull()
    const selected = [...document.querySelectorAll('[data-slot="agent-config-file"][data-selected="true"]')]
    expect(selected.map((el) => el.getAttribute('title'))).toEqual(['.claude/settings.json'])
    const scope = document.querySelector('[data-slot="agent-config-scope"]')
    expect(scope?.textContent).toBe('Project scope')
    expect(scope?.getAttribute('data-scope')).toBe('project')
    // A pick stays, and the scope tag follows it.
    fireEvent.click(nav().getByText('~/.claude/settings.json'))
    expect(await screen.findByLabelText('~/.claude/settings.json contents')).toBeTruthy()
    expect(document.querySelector('[data-slot="agent-config-scope"]')?.textContent).toBe('User scope')
    // An agent with no project file opens its first file.
    fireEvent.click(agentTab('codex'))
    expect(await screen.findByLabelText('~/.codex/config.toml contents')).toBeTruthy()
    expect(document.querySelector('[data-slot="agent-config-scope"]')?.textContent).toBe('User scope')
  })

  // hearsay-tools/squawk#5124: the page subtitle already says what the section edits.
  it('does not repeat the page subtitle inside the section', async () => {
    serve({ editable: true, files: [fileOf({ id: 'claude.project.settings', label: '.claude/settings.json' })], userMcp: null })
    renderSection()
    await screen.findByLabelText('.claude/settings.json contents')
    expect(screen.queryByText(/config files for each coding agent/)).toBeNull()
  })

  it('names Claude’s state file from the home folder, as ~/, with the whole command in one code span', async () => {
    serve({
      editable: true,
      files: [fileOf({ id: 'claude.user.settings', label: '~/.claude/settings.json', scope: 'user',
        path: '/tmp/run-1/server-home/.claude/settings.json', tracked: 'outside-repo' })],
      userMcp: { path: '/tmp/run-1/server-home/.claude.json', servers: [], readable: true },
    })
    renderSection()
    const path = await waitFor(() => {
      const el = document.querySelector('[data-slot="agent-config-user-mcp-path"]')
      expect(el).toBeTruthy()
      return el!
    })
    expect(path.textContent).toBe('~/.claude.json')
    expect(path.getAttribute('title')).toBe('/tmp/run-1/server-home/.claude.json')
    expect(document.querySelector('[data-slot="agent-config-user-mcp-command"]')?.textContent).toBe('claude mcp add')
  })

  it('names a user-scope file in the path line from the home folder, as ~/, with the full path on hover', async () => {
    serve({
      editable: true,
      files: [fileOf({ id: 'claude.user.settings', label: '~/.claude/settings.json', scope: 'user',
        path: '/tmp/run-1/server-home/.claude/settings.json', tracked: 'outside-repo' })],
      userMcp: null,
    })
    renderSection()
    const path = await waitFor(() => {
      const el = document.querySelector('[data-slot="agent-config-path"]')
      expect(el).toBeTruthy()
      return el!
    })
    expect(path.textContent).toBe('~/.claude/settings.json')
    expect(path.getAttribute('title')).toBe('/tmp/run-1/server-home/.claude/settings.json')
    expect(document.querySelector('[data-slot="agent-config-scope"]')?.textContent).toBe('User scope')
  })

  // hearsay-tools/squawk#3898: the panes come from the runners list, so its failure is shown, not a spinner.
  it('shows the runners query error instead of loading forever when the runners list fails', async () => {
    serve({ editable: true, userMcp: null, files: [fileOf({ id: 'claude.memory', label: 'CLAUDE.md', kind: 'memory', format: 'markdown' })] })
    const served = globalThis.fetch
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => (
      String(input).endsWith('/api/v1/runners')
        ? new Response(JSON.stringify({ error: 'no runners' }), { status: 404, headers: { 'content-type': 'application/json' } })
        : served(input, init)
    )))
    renderSection(createQueryClient())
    expect(await screen.findByText('Runners did not load')).toBeTruthy()
    expect(document.querySelector('[data-slot="agent-config-loading"]')).toBeNull()
  })

  it('renders read-only in hosted mode — no Save button', async () => {
    serve({
      editable: false,
      files: [fileOf({ id: 'claude.project.settings', label: '.claude/settings.json', writable: false })],
      userMcp: null,
    })
    renderSection()
    await waitFor(() => expect(screen.getByText(/Read-only/)).toBeTruthy())
    fireEvent.click(nav().getByText('.claude/settings.json'))
    await waitFor(() => expect(screen.getByLabelText('.claude/settings.json contents')).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(document.querySelector('[data-slot="agent-config-readonly"]')?.textContent).toContain(`${productCommand()} remote-settings enable`)
    expect(document.querySelector('[data-slot="remote-settings-notice"]')).toBeNull()
  })

  it('a remote cockpit with remote settings administration edits files and warns about host commands', async () => {
    serve(
      {
        editable: true,
        files: [fileOf({ id: 'claude.project.settings', label: '.claude/settings.json' })],
        userMcp: { path: '~/.claude.json', servers: [], readable: true },
      },
      '{"a":1}',
      REMOTE_ADMIN,
    )
    renderSection()
    await waitFor(() => expect(document.querySelector('[data-slot="remote-settings-notice"]')).toBeTruthy())
    expect(document.querySelector('[data-slot="agent-config-readonly"]')).toBeNull()
    fireEvent.click(nav().getByText('.claude/settings.json'))
    const editor = (await screen.findByLabelText('.claude/settings.json contents')) as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: '{"a":2}' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(barState()).toBe('saved'))
  })

  // hearsay-tools/cezarion#2428: the host grants and withdraws outside the cockpit, and a remote
  // cockpit gets no live health push, so the section must not trust a cached capability.
  it('opening the section re-reads a grant the host made after the cached read', async () => {
    const client = seedRunners(createQueryClient())
    client.setQueryData(queryKeys.health, { ...HEALTH, capabilities: READ_ONLY_REMOTE })
    client.setQueryData(queryKeys.agentConfig, { editable: false, files: [{ ...SETTINGS_FILE, writable: false }], userMcp: null })
    serveLive({ capabilities: REMOTE_ADMIN, listing: { editable: true, files: [SETTINGS_FILE], userMcp: null }, putStatus: 200 })
    renderSection(client)
    await waitFor(() => expect(document.querySelector('[data-slot="remote-settings-notice"]')).toBeTruthy())
    await waitFor(() => expect(document.querySelector('[data-slot="agent-config-readonly"]')).toBeNull())
  })

  it('a save refused after the host withdrew the grant shows the refusal and goes read-only, not a conflict', async () => {
    const server: LiveServer = { capabilities: REMOTE_ADMIN, listing: { editable: true, files: [SETTINGS_FILE], userMcp: null }, putStatus: 200 }
    serveLive(server)
    renderSection()
    await waitFor(() => expect(document.querySelector('[data-slot="remote-settings-notice"]')).toBeTruthy())
    fireEvent.click(nav().getByText('.claude/settings.json'))
    const editor = (await screen.findByLabelText('.claude/settings.json contents')) as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: '{"a":2}' } })
    // The host runs `cez remote-settings disable` while the editor is open.
    Object.assign(server, { capabilities: READ_ONLY_REMOTE, listing: { editable: false, files: [{ ...SETTINGS_FILE, writable: false }], userMcp: null }, putStatus: 409 })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.getByText(/disabled on this remote cockpit/)).toBeTruthy())
    await waitFor(() => expect(document.querySelector('[data-slot="agent-config-readonly"]')).toBeTruthy())
    expect(document.querySelector('[data-slot="agent-config-conflict"]')).toBeNull()
  })

  it('opening a file re-reads a grant the host made after the section loaded', async () => {
    const readOnly = { editable: false, files: [{ ...SETTINGS_FILE, writable: false }], userMcp: null }
    const server: LiveServer = { capabilities: READ_ONLY_REMOTE, listing: readOnly, putStatus: 200 }
    serveLive(server)
    renderSection()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-config-readonly"]')).toBeTruthy())
    // The host runs `cez remote-settings enable` before the user picks a file.
    Object.assign(server, { capabilities: REMOTE_ADMIN, listing: { editable: true, files: [SETTINGS_FILE], userMcp: null } })
    fireEvent.click(nav().getByText('.claude/settings.json'))
    const editor = (await screen.findByLabelText('.claude/settings.json contents')) as HTMLTextAreaElement
    await waitFor(() => expect(editor.readOnly).toBe(false))
    fireEvent.change(editor, { target: { value: '{"a":2}' } })
    expect(await screen.findByRole('button', { name: 'Save' })).toBeTruthy()
  })

  it('a version conflict keeps the rejected draft in the editor', async () => {
    const server: LiveServer = { capabilities: REMOTE_ADMIN, listing: { editable: true, files: [SETTINGS_FILE], userMcp: null }, putStatus: 409 }
    serveLive(server)
    renderSection()
    fireEvent.click(await findInNav('.claude/settings.json'))
    const editor = (await screen.findByLabelText('.claude/settings.json contents')) as HTMLTextAreaElement
    await waitFor(() => expect(editor.value).toBe('{"a":1}'))
    fireEvent.change(editor, { target: { value: '{"a":2}' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(document.querySelector('[data-slot="agent-config-conflict"]')).toBeTruthy())
    expect((screen.getByLabelText('.claude/settings.json contents') as HTMLTextAreaElement).value).toBe('{"a":2}')
  })

  it('a local cockpit shows no remote administration warning', async () => {
    serve({ editable: true, files: [], userMcp: null })
    renderSection()
    await waitFor(() => expect(document.querySelector('[data-slot="agent-config"]')).toBeTruthy())
    expect(document.querySelector('[data-slot="remote-settings-notice"]')).toBeNull()
  })

  it('saves an edited file', async () => {
    serve({
      editable: true,
      files: [fileOf({ id: 'claude.project.settings', label: '.claude/settings.json' })],
      userMcp: { path: '~/.claude.json', servers: [], readable: true },
    })
    renderSection()
    await waitFor(() => expect(nav().getByText('.claude/settings.json')).toBeTruthy())
    fireEvent.click(nav().getByText('.claude/settings.json'))
    const editor = (await screen.findByLabelText('.claude/settings.json contents')) as HTMLTextAreaElement
    fireEvent.change(editor, { target: { value: '{"a":2}' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(barState()).toBe('saved'))
  })

  it('reports dirty state to the reload guard across edit, Save, and typing the old content back', async () => {
    const stop = trackTyping()
    try {
      serve({
        editable: true,
        files: [fileOf({ id: 'claude.project.settings', label: '.claude/settings.json' })],
        userMcp: null,
      })
      renderSection()
      fireEvent.click(await findInNav('.claude/settings.json'))
      const editor = (await screen.findByLabelText('.claude/settings.json contents')) as HTMLTextAreaElement
      await waitFor(() => expect(editor.value).toBe('{"a":1}'))
      expect(hasUnsentInput()).toBe(false)

      editor.dispatchEvent(new FocusEvent('focusin', { bubbles: true }))
      fireEvent.change(editor, { target: { value: '{"a":2}' } })
      editor.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)

      fireEvent.click(screen.getByRole('button', { name: 'Save' }))
      await waitFor(() => {
        expect(screen.queryByText('Unsaved changes')).toBeNull()
        expect(editor.value).toBe('{"a":2}')
      })
      expect(hasUnsentInput()).toBe(false)

      // Typing the original text back after Save is an unsaved edit.
      fireEvent.change(editor, { target: { value: '{"a":1}' } })
      editor.dispatchEvent(new Event('input', { bubbles: true }))
      expect(hasUnsentInput()).toBe(true)

      fireEvent.click(screen.getByRole('button', { name: 'Discard' }))
      expect(hasUnsentInput()).toBe(false)
    } finally {
      stop()
    }
  })
})

describe('unsaved edits when another file or agent is picked (hearsay-tools/squawk#4381)', () => {
  const FILES: AgentConfigListing = {
    editable: true,
    userMcp: null,
    files: [
      fileOf({ id: 'claude.project.settings', label: '.claude/settings.json' }),
      fileOf({ id: 'claude.project.mcp', label: '.mcp.json', kind: 'mcp', holdsMcp: true }),
      fileOf({ id: 'codex.memory', label: 'AGENTS.md', runners: ['codex'], kind: 'memory' }),
    ],
  }

  async function editSettings(): Promise<HTMLTextAreaElement> {
    serve(FILES)
    renderSection()
    const editor = (await screen.findByLabelText('.claude/settings.json contents')) as HTMLTextAreaElement
    await waitFor(() => expect(editor.value).toBe('{"a":1}'))
    fireEvent.change(editor, { target: { value: '{"a":9}' } })
    return editor
  }

  const dialog = () => document.querySelector('[data-slot="discard-changes-dialog"]')

  it('asks before another file replaces the edits, and Keep editing keeps them', async () => {
    await editSettings()
    fireEvent.click(nav().getByText('.mcp.json'))
    await waitFor(() => expect(dialog()?.textContent).toContain('.claude/settings.json'))
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }))
    await waitFor(() => expect(dialog()).toBeNull())
    expect((screen.getByLabelText('.claude/settings.json contents') as HTMLTextAreaElement).value).toBe('{"a":9}')
    expect(screen.queryByLabelText('.mcp.json contents')).toBeNull()
  })

  it('Discard changes opens the picked file', async () => {
    await editSettings()
    fireEvent.click(nav().getByText('.mcp.json'))
    fireEvent.click(await screen.findByRole('button', { name: 'Discard changes' }))
    await waitFor(() => expect(screen.getByLabelText('.mcp.json contents')).toBeTruthy())
    expect(screen.queryByLabelText('.claude/settings.json contents')).toBeNull()
  })

  it('asks before another agent tab replaces the edits', async () => {
    await editSettings()
    fireEvent.click(agentTab('codex'))
    await waitFor(() => expect(dialog()).toBeTruthy())
    expect(agentTab('claude').getAttribute('aria-selected')).toBe('true')
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }))
    await waitFor(() => expect(nav().getByText('AGENTS.md')).toBeTruthy())
    expect(agentTab('codex').getAttribute('aria-selected')).toBe('true')
  })

  it('switches without asking when the open file has no edits', async () => {
    serve(FILES)
    renderSection()
    await screen.findByLabelText('.claude/settings.json contents')
    fireEvent.click(nav().getByText('.mcp.json'))
    await waitFor(() => expect(screen.getByLabelText('.mcp.json contents')).toBeTruthy())
    expect(dialog()).toBeNull()
  })
})

describe('a config file that does not exist yet', () => {
  it('shows a faint example in its own format and says how to create the file', async () => {
    serve(
      { editable: true, files: [fileOf({ id: 'claude.settings', label: '.claude/settings.local.json', exists: false })], userMcp: null },
      '',
    )
    renderSection()
    const editor = (await screen.findByLabelText('.claude/settings.local.json contents')) as HTMLTextAreaElement
    const placeholder = await waitFor(() => {
      const found = document.querySelector('[data-slot="agent-config-placeholder"]')
      expect(found).not.toBeNull()
      return found!
    })
    expect(placeholder.textContent).toBe('// File not created yet — example:\n{\n  "permissions": {}\n}')
    expect(placeholder.getAttribute('aria-hidden')).toBe('true')
    // hearsay-tools/squawk#4886: the example wraps, so a 390px phone never cuts it mid-character.
    expect(placeholder.className).toEqual(expect.stringContaining('whitespace-pre-wrap'))
    expect(placeholder.className).toEqual(expect.stringContaining('[overflow-wrap:anywhere]'))
    expect(placeholder.className).not.toMatch(/(^|\s)whitespace-pre(\s|$)/)
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull()
    expect(document.querySelector('[data-slot="agent-config-save-cue"]')?.textContent).toBe('Enter content above to create this file.')

    // The first keystroke removes the example and the page's save bar takes over.
    fireEvent.change(editor, { target: { value: '{}' } })
    expect(document.querySelector('[data-slot="agent-config-placeholder"]')).toBeNull()
    expect(document.querySelector('[data-slot="agent-config-save-cue"]')).toBeNull()
    expect(document.querySelector('[data-slot="settings-save-bar"]')?.textContent).toContain('Unsaved changes')
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('says the instructions file is not created yet', async () => {
    serve(
      { editable: true, files: [fileOf({ id: 'claude.memory', label: 'CLAUDE.local.md', kind: 'memory', format: 'markdown', exists: false })], userMcp: null },
      '',
    )
    renderSection()
    await waitFor(() =>
      expect(document.querySelector('[data-slot="agent-config-placeholder"]')?.textContent).toBe('<!-- File not created yet — write instructions here -->'),
    )
  })

  it('says nothing changed, with no example, on a file that exists', async () => {
    serve({ editable: true, files: [SETTINGS_FILE], userMcp: null })
    renderSection()
    const editor = (await screen.findByLabelText('.claude/settings.json contents')) as HTMLTextAreaElement
    await waitFor(() => expect(editor.value).toBe('{"a":1}'))
    expect(document.querySelector('[data-slot="agent-config-placeholder"]')).toBeNull()
    expect(document.querySelector('[data-slot="agent-config-save-cue"]')).toBeNull()
    expect(document.querySelector('[data-slot="settings-save-bar"]')).toBeNull()
  })
})

describe('the config file list on a phone (hearsay-tools/squawk#4852)', () => {
  /** The disclosure bar and whether the file list it folds shows below md. */
  function disclosure() {
    const bar = document.querySelector<HTMLButtonElement>('[data-slot="agent-config-nav-toggle"]')!
    const body = document.getElementById(bar.getAttribute('aria-controls')!)!
    return { bar, open: bar.getAttribute('aria-expanded') === 'true' && body.dataset.state === 'open' }
  }
  const paths = () => [...document.querySelectorAll('[data-slot="agent-config-path"]')].map((el) => el.getAttribute('title'))

  // hearsay-tools/squawk#5008: the bar does not repeat the open file; the editor's path line names it once.
  it('folds the list into a closed bar, opens on tap and closes on a pick, and names the open file once', async () => {
    serve({ editable: true, userMcp: null, files: [
      fileOf({ id: 'claude.settings', label: '.claude/settings.json' }),
      fileOf({ id: 'claude.mcp', label: '.mcp.json', kind: 'mcp', holdsMcp: true }),
    ] })
    renderSection()
    await waitFor(() => expect(screen.getByLabelText('.claude/settings.json contents')).toBeTruthy())
    expect(disclosure().open).toBe(false)
    expect(disclosure().bar.textContent).toBe('Config files (2)')
    expect(document.querySelector('[data-slot="agent-config-nav-toggle-detail"]')).toBeNull()
    expect(paths()).toEqual(['/repo/.claude/settings.json'])
    expect(document.querySelector('[data-slot="settings-config-editor"]')?.textContent?.split('.claude/settings.json')).toHaveLength(2)

    fireEvent.click(disclosure().bar)
    expect(disclosure().open).toBe(true)
    fireEvent.click(nav().getByText('.mcp.json'))
    await waitFor(() => expect(screen.getByLabelText('.mcp.json contents')).toBeTruthy())
    expect(disclosure().open).toBe(false)
    expect(paths()).toEqual(['/repo/.mcp.json'])
  })

  it('keeps the list open for an agent with no file to open', async () => {
    serve({ editable: true, userMcp: null, files: [fileOf({ id: 'claude.settings', label: '.claude/settings.json' })] })
    renderSection()
    await waitFor(() => expect(agentTab('pi')).toBeTruthy())
    expect(disclosure().open).toBe(false)
    fireEvent.click(agentTab('pi'))
    await waitFor(() => expect(document.querySelector('[data-slot="agent-config-editor-empty"]')).not.toBeNull())
    expect(disclosure().open).toBe(true)
    expect(disclosure().bar.textContent).toContain('Config files (0)')
  })
})
