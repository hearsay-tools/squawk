import { QueryClientProvider } from '@tanstack/react-query'
import { render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { vi } from 'vitest'
import type {
  HostProjectsEntry,
  HostsRunsSearchResponse,
  ProjectListEntry,
  RunIndexEntry,
  RunSummary,
} from '@open-mercato/cezar-api-client'

import { createQueryClient } from '@/api/query-client'
import { CommandPalette } from '@/components/command-palette'
import { ThemeProvider } from '@/components/theme-provider'
import { initHostContext } from '@/lib/host-context'
import { ProjectRouteMatcherContext } from '@/lib/project-route-matcher'
import { matchProjectRoute } from '@/routes'
import {
  jsonResponse,
  makeHealthResponse,
  makeHostsProjectsResponse,
  makeProject,
  makeProjectsResponse,
} from '@/test/multi-host.testkit'

export interface PaletteHostsFixture {
  hostPrefix?: string | null
  localProjects?: ProjectListEntry[]
  localRuns?: RunSummary[]
  localSearch?: Record<string, { runs: RunIndexEntry[]; truncated: string[] }>
  hosts?: HostProjectsEntry[]
  /** Answers `GET /hosts/projects` instead of `hosts`: a held or failing directory read. */
  hostsDirectory?: Promise<Response>
  hostsSearch?: Record<string, HostsRunsSearchResponse | Promise<Response>>
  hostsSearchError?: boolean
  onNavigateHostHref?: (href: string) => void
}

function respondPaletteRequest(
  url: string,
  fixture: PaletteHostsFixture,
  localProjects: ProjectListEntry[],
): Response | Promise<Response> {
  if (url === '/api/v1/hosts/projects') {
    if (fixture.hostsDirectory) return fixture.hostsDirectory
    return jsonResponse(makeHostsProjectsResponse({ localProjects, hosts: fixture.hosts ?? [] }))
  }
  if (url.startsWith('/api/v1/hosts/runs-search?')) {
    if (fixture.hostsSearchError) return jsonResponse({ error: 'failed' }, 503)
    const q = new URL(url, 'http://localhost').searchParams.get('q') ?? ''
    const match = fixture.hostsSearch?.[q]
    return match instanceof Promise ? match : jsonResponse(match ?? { runs: [], truncated: [], unanswered: [] })
  }
  if (url.includes('/workspace/runs-search?')) {
    const q = new URL(url, 'http://localhost').searchParams.get('q') ?? ''
    return jsonResponse(fixture.localSearch?.[q] ?? { runs: [], truncated: [] })
  }
  const routes: Array<[boolean, unknown]> = [
    [url.endsWith('/projects'), makeProjectsResponse(localProjects)],
    [url.endsWith('/health'), makeHealthResponse(localProjects[0]?.id ?? null)],
    [url.includes('/run-summaries'), fixture.localRuns ?? []],
    [url.includes('/runner-skills'), { runner: 'claude', skills: [], problems: [], source: 'live' }],
  ]
  const found = routes.find(([matches]) => matches)
  return jsonResponse(found ? found[1] : {})
}

export function mountPaletteWithHosts(fixture: PaletteHostsFixture) {
  const requests: string[] = []
  const searchSignals: Array<{ q: string; signal: AbortSignal | null | undefined }> = []
  const localProjects = fixture.localProjects ?? [makeProject('local-app', 'Local App')]
  if (fixture.hostPrefix) initHostContext({ pathname: `/h/${fixture.hostPrefix}/p/${localProjects[0]!.id}/` })

  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }))
  vi.stubGlobal('ResizeObserver', class { observe() {}; unobserve() {}; disconnect() {} })
  Element.prototype.scrollIntoView = vi.fn()

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    requests.push(url)
    if (url.startsWith('/api/v1/hosts/runs-search?')) {
      const q = new URL(url, 'http://localhost').searchParams.get('q') ?? ''
      searchSignals.push({ q, signal: init?.signal })
    }
    return respondPaletteRequest(url, fixture, localProjects)
  }))

  const client = createQueryClient()
  const onNavigateHostHref = fixture.onNavigateHostHref ?? vi.fn()
  const initialEntry = fixture.hostPrefix ? `/h/${fixture.hostPrefix}/p/${localProjects[0]!.id}/` : `/p/${localProjects[0]!.id}/`

  render(
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <ProjectRouteMatcherContext.Provider value={matchProjectRoute}>
          <MemoryRouter {...(fixture.hostPrefix ? { basename: `/h/${fixture.hostPrefix}` } : {})} initialEntries={[initialEntry]}>
            <CommandPalette onNavigateHostHref={onNavigateHostHref} />
          </MemoryRouter>
        </ProjectRouteMatcherContext.Provider>
      </ThemeProvider>
    </QueryClientProvider>,
  )
  return { client, requests, searchSignals, onNavigateHostHref }
}
