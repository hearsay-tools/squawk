import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { chooseOption } from '@/test/option-select.testkit'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProjectListEntry } from '@open-mercato/cezar-api-client'
import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import { SidebarOriginProvider } from '@/components/sidebar-origin-filter'
import { AppRoutes } from '@/routes'
import { BUNDLED_FEATURE_CAPABILITIES } from '@/test/capabilities.testkit'

/**
 * Project settings → General (project-general.tsx): the dashboard the settings index became.
 *
 * What it must answer about the project you are inside — where it is, what state its folder is
 * in, how many of its tasks may run at once — and the action that used to exist only as a row in
 * the GLOBAL registry table: Remove. The removal path is the one worth pinning hardest, because
 * it deregisters the project whose URL the page is rendered at.
 */

const load = vi.fn(async () => ({ Field: () => <input data-slot="review-plugin-field" aria-label="Review draft" /> }))
vi.mock('../plugin-screens/plugin-component-host', async original => {
  const { PluginComponentHost } = await original<typeof import('../plugin-screens/plugin-component-host')>()
  return { PluginComponentHost: (props: Parameters<typeof PluginComponentHost>[0]) => <PluginComponentHost {...props} load={load} /> }
})

const ROOT = '/Users/me/code/demo-project'
const BOOT_ROOT = '/Users/me/code/cezar'

let requests: Array<{ method: string; url: string; body?: unknown }> = []

function serve() {
  requests = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined
      requests.push({ method, url, body })
      const json = (payload: unknown) =>
        new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
      if (url.endsWith('/open-targets')) return json({ targets: [] })
      if (url.endsWith('/config')) return json({ archiveOnMerge: null, effectiveArchiveOnMerge: false, archiveOnMergeSource: 'default' })
      if (url.startsWith('/api/v1/projects/') && method === 'DELETE') {
        return json({ removed: true, id: url.split('/').pop() })
      }
      if (url.startsWith('/api/v1/projects/') && method === 'PATCH') {
        return json({ project: { ...project('demo'), maxParallel: 3 } })
      }
      return new Promise<never>(() => {})
    }),
  )
}

function project(id: 'boot' | 'demo') {
  return id === 'boot'
    ? {
        id: 'boot',
        name: 'cezar',
        root: BOOT_ROOT,
        addedAt: '2026-01-05T10:00:00.000Z',
        lastOpenedAt: '2026-07-31T10:00:00.000Z',
        source: 'local' as const,
        status: 'ok' as const,
        branch: 'main',
      }
    : {
        id: 'demo',
        name: 'demo-project',
        root: ROOT,
        addedAt: '2026-07-20T10:00:00.000Z',
        lastOpenedAt: '2026-08-01T10:00:00.000Z',
        source: 'checkout' as const,
        status: 'ok' as const,
        branch: 'feature/x',
      }
}

/** Seeds everything the page reads: the route gates, the registry, and the workspace cap the
 *  concurrency select names in its "Inherit workspace (N)" option.
 *
 *  `registry` overrides the seeded entries — a folder that has gone missing, or a workspace
 *  holding only the boot project. */
function seededClient({
  registry,
  bootProject = 'boot',
  healthReady = true,
}: {
  registry?: ProjectListEntry[]
  bootProject?: string | null
  healthReady?: boolean
} = {}) {
  const client = createQueryClient()
  if (healthReady) {
    const health = {
      bootProject,
      capabilities: {
        localHandoff: true,
        settingsAdmin: true,
        remoteSettingsAdmin: false,
        ...BUNDLED_FEATURE_CAPABILITIES,
      },
    }
    client.setQueryData(queryKeys.health, health)
  }
  client.setQueryData(workspaceQueryKeys.projects, {
    projects: registry ?? [project('boot'), project('demo')],
    bootProject,
    projectsDir: '~/cezar/projects',
  })
  client.setQueryData(workspaceQueryKeys.config, {
    browseRoot: '~/',
    projectsDir: '~/cezar/projects',
    composerDefaults: {
      autonomous: null,
      worktree: null,
      inheritedAutonomous: 'source-dependent',
      inheritedWorktree: true,
    },
    resources: {
      maxParallel: 4,
      maxMonitoringSessions: 2,
      monitoringWakeIntervalMinutes: null,
      memoryLimitMb: null,
      worktreeRetentionDefault: 10,
    },
  })
  return client
}

function renderAt(entry: string, seed?: Parameters<typeof seededClient>[0]) {
  return render(
    <QueryClientProvider client={seededClient(seed)}>
      {/* The app shell normally provides it; the removal test navigates onto the tasks overview,
          which reads it. */}
      <SidebarOriginProvider>
        <MemoryRouter initialEntries={[entry]}>
          <AppRoutes />
        </MemoryRouter>
      </SidebarOriginProvider>
    </QueryClientProvider>,
  )
}

const general = () => document.querySelector('[data-slot="project-general"]')

beforeEach(() => serve())

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('the General page', () => {
  it('keeps task archiving available for an unregistered boot project', async () => {
    renderAt('/p/boot/settings', { registry: [] })
    await waitFor(() => expect(document.querySelector('[data-route="settings"]')).not.toBeNull())
    expect(await screen.findByLabelText('Archive tasks after PRs merge')).not.toBeNull()
    expect(document.querySelector('[data-action="project-general-remove"]')).toBeNull()
  })

  it('reads out the registry entry for the project you are inside', async () => {
    renderAt('/p/demo/settings')
    const facts = await waitFor(() => {
      const el = document.querySelector('[data-slot="project-facts"]')
      expect(el).not.toBeNull()
      return el!
    })
    const text = facts.textContent ?? ''
    expect(text).toContain('demo-project')
    expect(text).toContain('feature/x')
    // Source is stated in the reader's words, not the wire's enum.
    expect(text).toContain('cloned from GitHub')
    expect(facts.querySelector('[data-slot="project-general-status"]')?.textContent).toContain('Ready')
    // The folder itself, in full.
    expect(general()?.querySelector('[data-slot="project-location-path"]')?.textContent).toBe(ROOT)
  })

  it('carries the per-project concurrency ceiling, named against the workspace cap', async () => {
    renderAt('/p/demo/settings')
    const select = await screen.findByLabelText('Max parallel tasks for demo-project')
    expect(select.textContent).toContain('Inherit workspace (4)')

    await chooseOption(select, '3')

    await waitFor(() => {
      const patch = requests.find((r) => r.method === 'PATCH')
      expect(patch?.url).toBe('/api/v1/projects/demo')
      expect(patch?.body).toEqual({ maxParallel: 3 })
    })
  })

  it('waits for a field and matching component, retains a draft while refetching and drops it on removal', async () => {
    load.mockClear()
    const client = seededClient({ healthReady: false })
    const key = queryKeys.health
    const registration = { cockpitSettingsFields: [{ id: 'review', section: 'project-general', kind: 'component', order: 10, componentId: 'editor' }] }
    const editor = { id: 'editor', place: 'settings-field', title: 'Review', exportName: 'Field', entryUrl: '/api/v1/cockpit/components/editor/entry.mjs' }
    render(<QueryClientProvider client={client}><SidebarOriginProvider>
      <MemoryRouter initialEntries={['/p/demo/settings']}><AppRoutes /></MemoryRouter>
    </SidebarOriginProvider></QueryClientProvider>)
    await waitFor(() => expect(document.querySelector('[data-slot="project-facts"]')).not.toBeNull())
    expect(load).not.toHaveBeenCalled()
    expect(document.querySelector('[data-slot="review-plugin-field"]')).toBeNull()
    client.setQueryData(key, { ...registration, cockpitComponents: [editor] })
    const input = await screen.findByLabelText<HTMLInputElement>('Review draft')
    expect(document.querySelector('[data-slot="review-plugin-field"]')).toBe(input)
    fireEvent.change(input, { target: { value: 'editing' } })
    void client.invalidateQueries({ queryKey: key })
    await waitFor(() => expect(client.isFetching({ queryKey: key })).toBeGreaterThan(0))
    expect(screen.getByLabelText<HTMLInputElement>('Review draft').value).toBe('editing')
    expect(load).toHaveBeenCalledTimes(1)
    client.setQueryData(key, { cockpitComponents: [editor] })
    await waitFor(() => expect(document.querySelector('[data-slot="review-plugin-field"]')).toBeNull())
  })

  it('does not request the module if only the field is registered', async () => {
    load.mockClear()
    const client = seededClient()
    client.setQueryData(queryKeys.health, {
      cockpitSettingsFields: [{ id: 'review', section: 'project-general', kind: 'component', order: 10, componentId: 'editor' }],
    })
    render(<QueryClientProvider client={client}><SidebarOriginProvider>
      <MemoryRouter initialEntries={['/p/demo/settings']}><AppRoutes /></MemoryRouter>
    </SidebarOriginProvider></QueryClientProvider>)
    await waitFor(() => expect(document.querySelector('[data-slot="project-facts"]')).not.toBeNull())
    expect(load).not.toHaveBeenCalled()
    expect(document.querySelector('[data-slot="review-plugin-field"]')).toBeNull()
  })

  it('does not mount or load a component when only cockpitComponents is registered without a field', async () => {
    load.mockClear()
    const client = seededClient()
    client.setQueryData(queryKeys.health, {
      cockpitSettingsFields: [],
      cockpitComponents: [{ id: 'editor', place: 'settings-field', title: 'Review', exportName: 'Field', entryUrl: '/api/v1/cockpit/components/editor/entry.mjs' }],
    })
    render(<QueryClientProvider client={client}><SidebarOriginProvider>
      <MemoryRouter initialEntries={['/p/demo/settings']}><AppRoutes /></MemoryRouter>
    </SidebarOriginProvider></QueryClientProvider>)
    await waitFor(() => expect(document.querySelector('[data-slot="project-facts"]')).not.toBeNull())
    expect(load).not.toHaveBeenCalled()
    expect(document.querySelector('[data-slot="review-plugin-field"]')).toBeNull()
  })

  it('removes the project after a confirm, then leaves the URL that just stopped resolving', async () => {
    renderAt('/p/demo/settings')
    const remove = await screen.findByRole('button', { name: /^Remove demo-project from the workspace/ })

    fireEvent.click(remove)

    // The confirm insists on what Remove does NOT do, and names the folder it will not delete.
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('nothing on disk is deleted')
    expect(dialog.textContent).toContain(ROOT)

    fireEvent.click(screen.getByRole('button', { name: 'Remove from list' }))

    await waitFor(() => {
      expect(requests.some((r) => r.method === 'DELETE' && r.url === '/api/v1/projects/demo')).toBe(true)
    })
    // Straight to the boot project — staying would render a settings page for a project the
    // registry no longer has.
    await waitFor(() => {
      expect(document.querySelector('[data-route="settings"]')).toBeNull()
    })
  })

  it('leaves the startup project after removing it instead of navigating back to it', async () => {
    renderAt('/p/boot/settings')
    fireEvent.click(await screen.findByRole('button', { name: /^Remove cezar from the workspace/ }))
    expect((await screen.findByRole('alertdialog')).textContent).toContain(BOOT_ROOT)
    fireEvent.click(screen.getByRole('button', { name: 'Remove from list' }))
    await waitFor(() => expect(requests.some(r => r.method === 'DELETE' && r.url === '/api/v1/projects/boot')).toBe(true))
    await waitFor(() => expect(document.querySelector('[data-route="settings"]')).toBeNull())
  })

  it('is the project area only — global settings has no project to describe', async () => {
    renderAt('/settings/global/preferences')
    await screen.findByRole('heading', { level: 2, name: 'Preferences' })
    expect(general()).toBeNull()
  })

  it('names a folder that is gone, and says what to do about it', async () => {
    renderAt('/p/demo/settings', {
      registry: [project('boot'), { ...project('demo'), status: 'missing' }],
    })
    const status = await waitFor(() => {
      const el = document.querySelector('[data-slot="project-general-status"]')
      expect(el).not.toBeNull()
      return el!
    })
    expect(status.textContent).toContain('folder not found')
    // "folder not found" alone does not say what to do about it; the hint points at the Remove
    // field rendered directly below.
    expect(status.textContent).toContain('remove it below')
  })

  it.each([null, 'demo'])('leaves the last project before registry refetch with bootProject %s', async (bootProject) => {
    const client = seededClient({ registry: [project('demo')], bootProject })
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/p/demo/settings']}>
          <SidebarOriginProvider>
            <AppRoutes />
          </SidebarOriginProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    )
    const remove = await screen.findByRole('button', { name: /^Remove demo-project from the workspace/ })
    expect(remove.hasAttribute('disabled')).toBe(false)
    fireEvent.click(remove)
    await screen.findByRole('alertdialog')
    // `GET /api/v1/projects` stays pending in `serve()` to model a delayed invalidation refetch:
    // removing the last project must still land on no-projects immediately without bouncing back.
    fireEvent.click(screen.getByRole('button', { name: 'Remove from list' }))
    await waitFor(() => {
      expect(document.querySelector('[data-route="no-projects"]')).not.toBeNull()
    })
    expect(requests.some((req) => req.method === 'DELETE' && req.url === '/api/v1/projects/demo')).toBe(true)
  })
})
