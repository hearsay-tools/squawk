import { StrictMode } from 'react'
import { QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { expect, vi } from 'vitest'

import { createQueryClient } from '@/api/query-client'
import { ProjectScopeContext } from '@/api/project-scope-context'
import type {
  HostProjectsEntry,
  HostsProjectsResponse,
  ProjectListEntry,
  ProjectsResponse,
  ProviderStatusResponse,
} from '@open-mercato/cezar-api-client'
import { Toaster } from '@/components/ui/toaster'
import { hostScopedStorageKey, matchesHostStorageKey } from '@/lib/host-storage'
import { answerFixture, answerFromRoutes, jsonResponse, type FetchRoute } from '@/test/fetch-routes'
import { RUNNERS_PATH, RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { WORKSPACE_CONFIG } from '@/test/workspace-config.testkit'

import { NewTaskRoute } from './new-task'
import type { NewTaskDraft } from './new-task-draft'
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
  getHosts?: () => HostProjectsEntry[]
  providerStatus?: ProviderStatusResponse
  hostPrefix?: string | null
  onCreateRun?: () => Promise<Response>
  workflows?: () => Promise<Response>
  uiState?: Record<string, unknown>
} = {}): Recorded[] {
  const localProjects = overrides.localProjects ?? [makeProject('local-app', 'squawk')]
  const bootProject = overrides.bootProject === undefined ? localProjects[0]?.id ?? null : overrides.bootProject
  const readHosts = () => overrides.getHosts?.() ?? overrides.hosts ?? []
  const projectsResponse: ProjectsResponse = {
    projects: localProjects,
    bootProject,
    projectsDir: '/repos',
  }
  const apiPrefix = overrides.hostPrefix ? `/api/v1/hosts/${encodeURIComponent(overrides.hostPrefix)}` : ''
  const requests: Recorded[] = []

  const routes: FetchRoute<Recorded>[] = [
    {
      path: '/api/v1/hosts/projects',
      respond: () => {
        const hostsProjects: HostsProjectsResponse = {
          local: { projects: localProjects, bootProject },
          hosts: readHosts(),
        }
        return jsonResponse(hostsProjects)
      },
    },
    {
      path: '/api/v1/hosts',
      respond: () => jsonResponse({
        hosts: readHosts().map((host) => ({
          id: host.id,
          label: host.label,
          sshAlias: `${host.id}-ssh`,
          state: host.state,
          port: null,
        })),
      }),
    },
    { path: `${apiPrefix}/api/v1/health`, respond: () => answerFixture({ ...HEALTH, bootProject }) },
    { path: `${apiPrefix}${RUNNERS_PATH}`, respond: () => answerFixture(RUNNERS_RESPONSE) },
    { path: `${apiPrefix}/api/v1/providers/status`, respond: () => answerFixture(overrides.providerStatus ?? PROVIDERS_CONNECTED) },
    { path: `${apiPrefix}/api/v1/models?runner=claude`, respond: () => jsonResponse({ runner: 'claude', models: [], source: 'unavailable', stale: false }) },
    { path: /\/api\/v1\/runner-skills\?runner=/, respond: () => jsonResponse({ runner: 'claude', skills: SKILLS, problems: [], source: 'live' }) },
    { method: 'GET', path: `${apiPrefix}/api/v1/workflows`, respond: () => answerFixture(overrides.workflows ?? WORKFLOWS) },
    { path: `${apiPrefix}/api/v1/repo`, respond: () => answerFixture(REPO) },
    { method: 'GET', path: `${apiPrefix}/api/v1/ui-state`, respond: () => jsonResponse(overrides.uiState ?? {}) },
    { method: 'PUT', path: `${apiPrefix}/api/v1/ui-state`, respond: ({ body }) => jsonResponse(body ?? {}) },
    { method: 'GET', path: `${apiPrefix}/api/v1/config`, respond: () => jsonResponse(CONFIG) },
    { method: 'GET', path: `${apiPrefix}/api/v1/workspace/config`, respond: () => jsonResponse(WORKSPACE_CONFIG) },
    { method: 'GET', path: `${apiPrefix}/api/v1/projects`, respond: () => jsonResponse(projectsResponse) },
    ...(overrides.onCreateRun
      ? [{ method: 'POST', path: `${apiPrefix}/api/v1/runs`, respond: overrides.onCreateRun }]
      : []),
  ]

  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      const method = init?.method ?? 'GET'
      const body = init?.body ? (JSON.parse(String(init.body)) as unknown) : undefined
      const request: Recorded = { method, url, body }
      requests.push(request)
      const remote = !apiPrefix && url.startsWith('/api/v1/hosts/') && url.includes('/api/v1/', 1)
      if (remote && url.endsWith('/providers/status')) return answerFixture(PROVIDERS_CONNECTED)
      const route = remote ? url.slice(url.indexOf('/api/v1/', 1)).replace(/^\/api\/v1\/p\/[^/]+\//, '/api/v1/') : url
      return answerFromRoutes(routes, { ...request, url: route }, () => jsonResponse({ error: `unmocked ${method} ${url}` }, 404))
    }),
  )
  return requests
}

export function renderComposerAt(
  entry: string,
  options: { strictMode?: boolean; draftScopeProjectId?: string | null } = {},
) {
  const client = createQueryClient()
  const tree = (
    <QueryClientProvider client={client}>
      <ProjectScopeContext.Provider value={{ projectId: options.draftScopeProjectId ?? null, apiBase: '' }}>
        <MemoryRouter initialEntries={[entry]}>
          <Routes>
            <Route path="/new" element={<NewTaskRoute />} />
            <Route path="/p/:projectId/new" element={<NewTaskRoute />} />
          </Routes>
          <Toaster />
        </MemoryRouter>
      </ProjectScopeContext.Provider>
    </QueryClientProvider>
  )
  const rendered = render(options.strictMode ? <StrictMode>{tree}</StrictMode> : tree)
  return { ...rendered, client }
}

export function seedDraftStorage(
  hostId: string | null,
  draftProjectId: string | null,
  patch: Partial<NewTaskDraft>,
): string {
  const base = draftProjectId === null ? 'cez-new-task-draft' : `cez-new-task-draft:${draftProjectId}`
  const key = hostScopedStorageKey(hostId, base)
  localStorage.setItem(key, JSON.stringify(patch))
  return key
}

export function readDraftStorage(hostId: string | null, draftProjectId: string | null): Partial<NewTaskDraft> | null {
  const base = draftProjectId === null ? 'cez-new-task-draft' : `cez-new-task-draft:${draftProjectId}`
  const raw = localStorage.getItem(hostScopedStorageKey(hostId, base))
  return raw ? (JSON.parse(raw) as Partial<NewTaskDraft>) : null
}

export function handoffKeysInSession(): string[] {
  return Object.keys(sessionStorage).filter((key) =>
    matchesHostStorageKey(key, 'cez-new-task-handoff', true),
  )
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

export async function pickRunOnOption(labelFragment: string): Promise<void> {
  await openRunOnMenu()
  const options = await screen.findAllByRole('menuitemradio')
  fireEvent.click(options.find((option) => option.textContent?.includes(labelFragment))!)
}
