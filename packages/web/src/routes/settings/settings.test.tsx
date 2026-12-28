import { QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { queryKeys, workspaceQueryKeys } from '@/api/queries'
import { createQueryClient } from '@/api/query-client'
import { AppearanceProvider } from '@/components/appearance-provider'
import { ThemeProvider } from '@/components/theme-provider'
import { AppRoutes } from '@/routes'
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { runnerRow } from '@/test/settings-agent-picker.testkit'

/**
 * The Settings shell + Appearance section (R6 Step 1.3): registry rendering,
 * the project/global scope split (step 3.5), the appearance round-trip against a stubbed
 * ui-state API, and boot application of persisted values. The URL map itself (including
 * unknown sections 404ing) lives in routes.test.tsx.
 *
 * The scope split is what most of this file now pins, and it is pinned where it is observable:
 * WHICH STORE a section writes. Appearance and Notifications must reach
 * `/api/v1/workspace/ui-state` (global), Agents must reach `/api/v1/config` (project) — the stub
 * below answers both and records every request, so a section writing the wrong one shows up as
 * a wrong URL rather than as a passing test.
 */

let requests: Array<{ method: string; url: string; body?: unknown }> = []
const originalElementScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo')

/** Both ui-state stores plus the project config answer; everything else the routes fetch stays
 *  honestly pending. Both stores are served on purpose — a section writing to the wrong one
 *  would otherwise hang instead of failing loudly. */
function serve(uiState: Record<string, unknown> = {}) {
  requests = []
  const json = (payload: unknown) =>
    new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
  const projectUiState: Record<string, unknown> = {}
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined
      requests.push({ method, url, body })
      if (url === '/api/v1/workspace/ui-state' && method === 'GET') return json(uiState)
      if (url === '/api/v1/workspace/ui-state' && method === 'PUT')
        return json({ ...uiState, ...(body as Record<string, unknown>) })
      if (url === '/api/v1/p/boot/ui-state' && method === 'GET') return json(projectUiState)
      if (url === '/api/v1/p/boot/ui-state' && method === 'PUT')
        return json({ ...projectUiState, ...(body as Record<string, unknown>) })
      if (url === '/api/v1/p/boot/config') return json(AGENTS_CONFIG)
      if (url === RUNNERS_PATH) return json(RUNNERS_RESPONSE)
      if (url === '/api/v1/providers/status')
        return json({
          providers: [
            { provider: 'claude', status: 'connected', enabled: true },
            { provider: 'codex', status: 'connected', enabled: true },
            { provider: 'opencode', status: 'connected', enabled: true },
          ],
        })
      if (url === '/api/v1/models?runner=claude') return json({ runner: 'claude', models: [], source: 'unavailable', stale: false })
      if (url === '/api/v1/models?runner=codex') return json({ runner: 'codex', models: [], source: 'unavailable', stale: false })
      return new Promise<never>(() => {})
    }),
  )
}

/** Enough of `GET /api/v1/config` for the Agents section to render its form. */
const AGENTS_CONFIG = {
  baseBranch: null,
  defaultRunner: 'claude',
  systemPrompt: null,
  defaultModels: {},
  maxParallel: 2,
  memoryLimitMb: null,
  worktreeRetention: 10,
  liveTitleUpdates: null,
  reviewGate: null,
  worktreeSetup: null,
  worktreeSetupIssue: null,
  worktreeTeardown: null,
  worktreeTeardownIssue: null,
  configPath: '/acme-api/.ai/squawk/config.json',
}

/** Seeds the route gates — boot id (legacy redirect) + registry (known-check) — so an entry
 *  URL lands scoped immediately under `/p/boot`. */
function gateSeededClient() {
  const client = createQueryClient()
  client.setQueryData(queryKeys.health, {
    bootProject: 'boot',
    capabilities: { localHandoff: true, settingsAdmin: true, remoteSettingsAdmin: false },
  })
  client.setQueryData(workspaceQueryKeys.projects, {
    projects: [],
    bootProject: 'boot',
    projectsDir: '~/cezar/projects',
  })
  return client
}

async function renderAt(entry: string, client = gateSeededClient()) {
  render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <AppearanceProvider>
          <MemoryRouter initialEntries={[entry]}>
            <AppRoutes />
          </MemoryRouter>
        </AppearanceProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  )
  await screen.findByRole('navigation', { name: 'Settings sections' })
}

beforeEach(() => serve())

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  if (originalElementScrollTo) Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalElementScrollTo)
  else Reflect.deleteProperty(HTMLElement.prototype, 'scrollTo')
  localStorage.clear()
  delete document.documentElement.dataset.accent
  delete document.documentElement.dataset.density
  delete document.documentElement.dataset.width
  document.documentElement.classList.remove('light')
})

// Settings -> Sidebar limits was removed in hearsay-tools/squawk#5454 (Needs you is uncapped and
// Working/Finished show only pinned tasks).
const PROJECT_SECTIONS = ['github-login', 'agent-defaults', 'agent-config', 'session-context', 'worktrees', 'prompt-templates']
const GLOBAL_SECTIONS = [
  'appearance',
  'preferences',
  'resources',
  // Agents (install, version, accounts; hearsay-tools/squawk#4094), Plugins and Projects
  // describe the machine and the person at it, not any one repo.
  'agents',
  'plugins',
  'projects',
]

describe('the settings shell', () => {
  it('renders the mobile PROJECT nav from the registry — project sections only', async () => {
    await renderAt('/p/boot/settings/agent-defaults')
    const nav = document.querySelector('[data-slot="settings-nav-mobile"]')!
    const ids = [...nav.querySelectorAll('[data-section]')].map((el) => el.getAttribute('data-section'))
    expect(ids).toEqual(PROJECT_SECTIONS)
    // The active section is marked for assistive tech, not just by color.
    expect(nav.querySelector('[aria-current="page"]')?.getAttribute('data-section')).toBe('agent-defaults')
    // The page's own list is its first column, never a second list inside the section.
    const content = nav.closest('[data-slot="section-page-content"]')
    expect(content).not.toBeNull()
    expect(content!.querySelector('[data-slot="settings-nav"]')).toBeNull()
  })

  it('names the directly linked section in the mobile disclosure', async () => {
    await renderAt('/settings/global/projects')
    const disclosure = document.querySelector<HTMLDetailsElement>('.settings-section-picker')!
    expect(disclosure.open).toBe(false)
    expect(disclosure.querySelector('summary')?.textContent).toBe('Projects')
    expect(disclosure.querySelector('[aria-current="page"]')?.getAttribute('data-section')).toBe('projects')
  })

  it('titles the mobile header with the area in the shared "Title · scope" grammar, so the picker alone names the section (hearsay-tools/squawk#4948)', async () => {
    await renderAt('/settings/global/appearance')
    const header = document.querySelector('[data-slot="settings-main-header"]')!
    const heading = header.querySelector('h1')!
    expect(heading.querySelector('.md\\:hidden')?.textContent).toBe('Settings')
    expect(heading.querySelector('.max-md\\:hidden')?.textContent).toBe('Appearance')
    // One suffix rendering on both viewports: PageShell's, never hidden on mobile.
    const suffix = heading.querySelector('[data-page-header-scope]')!
    expect(suffix.textContent).toBe('· every project')
    expect(suffix.className).not.toContain('sr-only')
    expect(heading.querySelectorAll('[data-page-header-scope]')).toHaveLength(1)
    // The old second scope line under the mobile title is gone: the suffix says it.
    expect(header.querySelector('[data-slot="settings-mobile-scope"]')).toBeNull()
    expect(header.querySelector('[data-slot="settings-scope-chip"]')?.textContent).toBe('Global settings')
    expect(document.querySelector('.settings-section-picker summary')?.textContent).toBe('Appearance')
    expect(header.textContent).toContain('Theme, density and reading width.')
    // The section's subtitle stays visible on small screens, right under the picker.
    const mobileSection = document.querySelector('[data-slot="settings-mobile-section"]')!
    expect(mobileSection.querySelector('.settings-section-picker')).not.toBeNull()
    expect(mobileSection.querySelector('[data-slot="settings-mobile-section-subtitle"]')?.textContent).toBe(
      'Theme, density and reading width.',
    )
    // Screen readers meet the description once on phones: the header copy, visually hidden there.
    expect(header.querySelector('[data-slot="page-header-subtitle"]')?.className.split(' ')).toContain('max-md:sr-only')
    expect(mobileSection.querySelector('[data-slot="settings-mobile-section-subtitle"]')?.getAttribute('aria-hidden')).toBe('true')
    expect(screen.getAllByText('Theme, density and reading width.').filter((node) => !node.closest('[aria-hidden="true"]'))).toHaveLength(1)
  })

  it('names the project as the scope suffix of a project section', async () => {
    const client = gateSeededClient()
    client.setQueryData(workspaceQueryKeys.projects, {
      projects: [{ id: 'boot', name: 'acme-api', root: '/acme-api', addedAt: 'added', lastOpenedAt: 'opened', source: 'local', status: 'ok' }],
      bootProject: 'boot',
      projectsDir: '~/cezar/projects',
    })
    await renderAt('/p/boot/settings/agent-defaults', client)
    const heading = document.querySelector('[data-slot="settings-main-header"] h1')!
    expect(heading.querySelector('.max-md\\:hidden')?.textContent).toBe('Agent defaults')
    expect(heading.querySelector('[data-page-header-scope]')?.textContent).toBe('· acme-api')
    expect(document.querySelector('[data-slot="settings-scope-chip"]')).toBeNull()
  })

  it('navigates from the mobile disclosure and closes it on the new section', async () => {
    await renderAt('/settings/global/appearance')
    const disclosure = document.querySelector<HTMLDetailsElement>('.settings-section-picker')!
    disclosure.open = true
    fireEvent.click(disclosure.querySelector('[data-section="resources"]')!)
    await waitFor(() => expect(document.querySelector('.settings-section-picker summary')?.textContent).toBe('Resources'))
    expect(document.querySelector<HTMLDetailsElement>('.settings-section-picker')?.open).toBe(false)
  })

  it('every section keeps a way BACK to the index: the "General" nav entry', async () => {
    await renderAt('/p/boot/settings/worktrees')
    // Project scope: scoped like every other project link, and pointing at the area index.
    expect(
      document.querySelector('[data-slot="settings-nav-mobile"] [data-slot="settings-nav-index"]')?.getAttribute('href'),
    ).toBe('/p/boot/settings')
    // A section is open, so "General" is not the current page.
    expect(document.querySelector('[data-slot="settings-nav-index"][aria-current="page"]')).toBeNull()
  })

  it('"General" is the current page on the index itself, and absent from the global area', async () => {
    await renderAt('/p/boot/settings')
    expect(
      document.querySelector('[data-slot="settings-nav-mobile"] [data-slot="settings-nav-index"]')?.getAttribute('aria-current'),
    ).toBe('page')
    cleanup()

    // The global area has no index page to go back to.
    await renderAt('/settings/global/resources')
    expect(document.querySelector('[data-slot="settings-nav-mobile"]')).not.toBeNull()
    expect(document.querySelector('[data-slot="settings-nav-index"]')).toBeNull()
  })

  it('renders the mobile GLOBAL nav at /settings/global — global sections, unprefixed links', async () => {
    await renderAt('/settings/global/appearance')
    const nav = document.querySelector('[data-slot="settings-nav-mobile"]')!
    expect(nav.getAttribute('data-scope')).toBe('global')
    const ids = [...nav.querySelectorAll('[data-section]')].map((el) => el.getAttribute('data-section'))
    expect(ids).toEqual(GLOBAL_SECTIONS)
    // The whole point of the plain (non-scoped) links: no `/p/<id>` prefix may appear, or the
    // target would not be a route at all.
    expect(nav.querySelector('[data-section="resources"]')?.getAttribute('href')).toBe(
      '/settings/global/resources',
    )
    // Settings has no Skills section (hearsay-tools/cezarion#1494).
    expect(nav.querySelector('[data-section="skills"]')).toBeNull()
  })

  it('/settings groups the mobile project sections inside one "Other project settings" card', async () => {
    await renderAt('/p/boot/settings')
    const card = document.querySelector('[data-slot="settings-other-card"]')!
    expect(card).not.toBeNull()
    expect(card.querySelector('h2')?.textContent).toBe('Other project settings')
    const index = card.querySelector('[data-slot="settings-index"]')!
    expect(index).not.toBeNull()
    const ids = [...index.querySelectorAll('[data-section]')].map((el) => el.getAttribute('data-section'))
    expect(ids).toEqual(PROJECT_SECTIONS)
    // Scope-aware links (step 3.2): the flat `to` picks up the active project's prefix.
    expect(index.querySelector('[data-section="worktrees"]')?.getAttribute('href')).toBe(
      '/p/boot/settings/worktrees',
    )
    // …and the cross-link out of the project area is NOT prefixed.
    expect(document.querySelector('[data-slot="settings-global-link"]')?.getAttribute('href')).toBe(
      '/settings/global/appearance',
    )
  })

  it('/settings/global has no index: it lands on Appearance', async () => {
    await renderAt('/settings/global')
    expect(document.querySelector('[data-route="settings-global-appearance"]')).not.toBeNull()
    expect(document.querySelector('[data-slot="settings-index"]')).toBeNull()
  })

  it('a moved section keeps its old URL working: /settings/appearance → the global twin', async () => {
    await renderAt('/p/boot/settings/appearance')
    await waitFor(() => {
      expect(document.querySelector('[data-route="settings-global-appearance"]')).not.toBeNull()
    })
  })
})

describe('the appearance section (global scope)', () => {
  it('normalizes a persisted legacy accent while applying density at boot', async () => {
    serve({ appearance: { accent: 'violet', density: 'compact' } })
    await renderAt('/settings/global/appearance')

    await waitFor(() => {
      expect(localStorage.getItem('cez-accent')).toBe('cezarion')
    })
    expect(document.documentElement.dataset.density).toBe('compact')
    expect(screen.getByRole('radio', { name: 'Compact' }).getAttribute('aria-checked')).toBe('true')
    expect(localStorage.getItem('cez-density')).toBe('compact')
  })

  it('keeps the sole accent in the full appearance payload', async () => {
    serve({ appearance: { density: 'compact' } })
    await renderAt('/settings/global/appearance')
    await waitFor(() => {
      expect(screen.getByRole('radio', { name: 'Compact' }).getAttribute('aria-checked')).toBe('true')
    })

    fireEvent.click(screen.getByRole('radio', { name: 'Wide' }))

    await waitFor(() => {
      expect(requests.find((r) => r.method === 'PUT' && r.url === '/api/v1/workspace/ui-state')?.body).toEqual({
        appearance: { accent: 'cezarion', density: 'compact', width: 'wide' },
      })
    })
    expect(localStorage.getItem('cez-accent')).toBe('cezarion')
  })

  it('density flips back to the default and the attribute comes OFF the root', async () => {
    serve({ appearance: { density: 'compact' } })
    await renderAt('/settings/global/appearance')
    await waitFor(() => {
      expect(document.documentElement.dataset.density).toBe('compact')
    })

    fireEvent.click(screen.getByRole('radio', { name: 'Comfortable' }))
    expect(document.documentElement.hasAttribute('data-density')).toBe(false)
    await waitFor(() => {
      expect(requests.find((r) => r.method === 'PUT' && r.url === '/api/v1/workspace/ui-state')?.body).toEqual({
        appearance: { accent: 'cezarion', density: 'comfortable', width: 'narrow' },
      })
    })
  })

  it('reading width round-trip: Wide stamps the root and PUTs the full object; back to Narrow clears it', async () => {
    serve({ appearance: { accent: 'violet' } })
    await renderAt('/settings/global/appearance')
    // Wait for the server value to normalize so the pending load cannot clobber the width write.
    await waitFor(() => {
      expect(localStorage.getItem('cez-accent')).toBe('cezarion')
    })
    expect(screen.getByRole('radio', { name: 'Narrow' }).getAttribute('aria-checked')).toBe('true')

    fireEvent.click(screen.getByRole('radio', { name: 'Wide' }))
    expect(document.documentElement.dataset.width).toBe('wide')
    await waitFor(() => {
      expect(requests.find((r) => r.method === 'PUT' && r.url === '/api/v1/workspace/ui-state')?.body).toEqual({
        appearance: { accent: 'cezarion', density: 'comfortable', width: 'wide' },
      })
    })

    expect(requests.filter((r) => r.method === 'PUT' && r.url === '/api/v1/p/boot/ui-state')).toHaveLength(0)

    // Narrow is the default — the attribute must come OFF the root, not be written as data-width="narrow".
    fireEvent.click(screen.getByRole('radio', { name: 'Narrow' }))
    await waitFor(() => {
      expect(document.documentElement.hasAttribute('data-width')).toBe(false)
    })
  })

  it('theme rides the existing theme system: class + localStorage, no ui-state write', async () => {
    await renderAt('/settings/global/appearance')

    fireEvent.click(screen.getByRole('radio', { name: 'Light' }))
    expect(document.documentElement.classList.contains('light')).toBe(true)
    expect(localStorage.getItem('cez-theme')).toBe('light')
    expect(screen.getByRole('radio', { name: 'Light' }).getAttribute('aria-checked')).toBe('true')

    fireEvent.click(screen.getByRole('radio', { name: 'Dark' }))
    expect(document.documentElement.classList.contains('light')).toBe(false)
    expect(localStorage.getItem('cez-theme')).toBe('dark')

    // Theme is per-browser by design (pre-paint) — it must never leak into ui-state.json.
    await waitFor(() => {
      expect(requests.some((r) => r.url === '/api/v1/workspace/ui-state' && r.method === 'GET')).toBe(true)
    })
    expect(requests.some((r) => r.method === 'PUT' && r.url.endsWith('ui-state'))).toBe(false)
  })
})

/**
 * The step-3.5 acceptance test, stated as bluntly as the spec states it: appearance and
 * notifications write the GLOBAL store, agents writes the PROJECT store. Each assertion checks
 * BOTH halves — the right URL was written AND the other store was left alone — because a
 * section wired to both would satisfy a one-sided check.
 */
describe('the settings split writes the right store', () => {
  const putsTo = (url: string) => requests.filter((r) => r.method === 'PUT' && r.url === url)

  it('notifications → /api/v1/workspace/ui-state, never the per-repo one', async () => {
    // `Notification` is absent in jsdom; the section only needs it to decide whether to ask for
    // permission, and "already granted" is the path that persists without any prompt.
    function FakeNotification() {}
    ;(FakeNotification as unknown as { permission: string }).permission = 'granted'
    vi.stubGlobal('Notification', FakeNotification)

    await renderAt('/settings/global/preferences')
    const toggle = await screen.findByRole('switch', { name: 'Notify when an agent needs you' })
    fireEvent.click(toggle)

    await waitFor(() => expect(putsTo('/api/v1/workspace/ui-state')).toHaveLength(1))
    expect(putsTo('/api/v1/workspace/ui-state')[0]?.body).toEqual({ notifications: { enabled: true } })
    expect(putsTo('/api/v1/p/boot/ui-state')).toHaveLength(0)
  })

  it('agent defaults → the project-scoped /api/v1/p/boot/config, never the workspace routes', async () => {
    await renderAt('/p/boot/settings/agent-defaults')
    const runner = await waitFor(() => {
      const el = runnerRow('[data-value="codex"]')
      expect(el).not.toBeNull()
      return el!
    })

    fireEvent.click(runner)

    await waitFor(() => expect(putsTo('/api/v1/p/boot/config')).toHaveLength(1))
    expect(putsTo('/api/v1/p/boot/config')[0]?.body).toEqual({ defaultRunner: 'codex' })
    expect(requests.some((r) => r.method === 'PUT' && r.url.startsWith('/api/v1/workspace/'))).toBe(false)
  })
})
