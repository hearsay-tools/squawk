import { QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { expect, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import type {
  HostProjectsEntry,
  HostsProjectsResponse,
  ProjectListEntry,
  ProjectsResponse,
  ProviderStatusResponse,
} from '@open-mercato/cezar-api-client'
import { Toaster } from '@/components/ui/toaster'
import { answerFixture, answerFromRoutes, jsonResponse, type FetchRoute } from '@/test/fetch-routes'
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { WORKSPACE_CONFIG } from '@/test/workspace-config.testkit'

import { NewTaskRoute } from './new-task'
import {
  CONFIG,
  HEALTH,
  PROVIDERS_CONNECTED,
  REPO,
  SKILLS,
  WORKFLOWS,
  type Recorded,
} from './new-task.testkit'

export const SHARED_IDENTITY = 'gitlab.example.com/acme/squawk'

export function makeProject(
  id: string,
  name: string,
  overrides: Partial<ProjectListEntry> = {},
): ProjectListEntry {
  return {
    id,
    name,
    root: `/repos/${id}`,
    addedAt: '2026-11-30T10:00:00.000Z',
    lastOpenedAt: '2026-11-30T10:00:00.000Z',
    source: 'local',
    status: 'ok',
    branch: 'main',
    repoIdentity: SHARED_IDENTITY,
    ...overrides,
  }
}

export function makeHost(
  id: string,
  label: string,
  state: HostProjectsEntry['state'],
  projects: ProjectListEntry[] | null,
): HostProjectsEntry {
  return { id, label, state, projects }
}

export function serveRunOn(overrides: {
  localProjects?: ProjectListEntry[]
  bootProject?: string | null
  hosts?: HostProjectsEntry[]
  providerStatus?: ProviderStatusResponse
  hostPrefix?: string | null
} = {}): Recorded[] {
  const localProjects = overrides.localProjects ?? [makeProject('local-app', 'squawk')]
  const bootProject = overrides.bootProject === undefined ? localProjects[0]?.id ?? null : overrides.bootProject
  const hostsProjects: HostsProjectsResponse = {
    local: { projects: localProjects, bootProject },
    hosts: overrides.hosts ?? [],
  }
  const projectsResponse: ProjectsResponse = {
    projects: localProjects,
    bootProject,
    projectsDir: '/repos',
  }
  const apiPrefix = overrides.hostPrefix ? `/api/v1/hosts/${encodeURIComponent(overrides.hostPrefix)}` : ''
  const requests: Recorded[] = []

  const routes: FetchRoute<Recorded>[] = [
    { path: '/api/v1/hosts/projects', respond: () => jsonResponse(hostsProjects) },
    { path: `${apiPrefix}/api/v1/health`, respond: () => answerFixture({ ...HEALTH, bootProject }) },
    { path: `${apiPrefix}${RUNNERS_PATH}`, respond: () => answerFixture(RUNNERS_RESPONSE) },
    { path: `${apiPrefix}/api/v1/providers/status`, respond: () => answerFixture(overrides.providerStatus ?? PROVIDERS_CONNECTED) },
    { path: `${apiPrefix}/api/v1/models?runner=claude`, respond: () => jsonResponse({ runner: 'claude', models: [], source: 'unavailable', stale: false }) },
    { path: /\/api\/v1\/runner-skills\?runner=/, respond: () => jsonResponse({ runner: 'claude', skills: SKILLS, problems: [], source: 'live' }) },
    { method: 'GET', path: `${apiPrefix}/api/v1/workflows`, respond: () => jsonResponse(WORKFLOWS) },
    { path: `${apiPrefix}/api/v1/repo`, respond: () => answerFixture(REPO) },
    { method: 'GET', path: `${apiPrefix}/api/v1/ui-state`, respond: () => jsonResponse({}) },
    { method: 'PUT', path: `${apiPrefix}/api/v1/ui-state`, respond: ({ body }) => jsonResponse(body ?? {}) },
    { method: 'GET', path: `${apiPrefix}/api/v1/config`, respond: () => jsonResponse(CONFIG) },
    { method: 'GET', path: `${apiPrefix}/api/v1/workspace/config`, respond: () => jsonResponse(WORKSPACE_CONFIG) },
    { method: 'GET', path: `${apiPrefix}/api/v1/projects`, respond: () => jsonResponse(projectsResponse) },
  ]

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined
      const request: Recorded = { method, url, body }
      requests.push(request)
      return answerFromRoutes(routes, request, () => jsonResponse({ error: `unmocked ${method} ${url}` }, 404))
    }),
  )
  return requests
}

export function renderComposerAt(entry: string) {
  const client = createQueryClient()
  const rendered = render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/new" element={<NewTaskRoute />} />
          <Route path="/p/:projectId/new" element={<NewTaskRoute />} />
        </Routes>
        <Toaster />
      </MemoryRouter>
    </QueryClientProvider>,
  )
  return { ...rendered, client }
}

export async function waitForRunOnPill(): Promise<HTMLElement> {
  let pill: HTMLElement | null = null
  await waitFor(() => {
    pill = document.querySelector<HTMLElement>('[data-slot="run-on-pill"]')
    expect(pill).not.toBeNull()
  })
  return pill!
}

export async function openRunOnMenu(): Promise<HTMLElement> {
  const pill = await waitForRunOnPill()
  fireEvent.pointerDown(pill)
  return screen.findByTestId('run-on-pill-menu')
}
