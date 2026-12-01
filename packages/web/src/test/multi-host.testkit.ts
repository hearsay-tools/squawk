import type {
  HealthResponse, HostProjectsEntry, HostsListResponse, HostsProjectsResponse, HostState, HostSummary,
  ProjectListEntry, ProjectsResponse, WorkspaceUiState,
} from '@open-mercato/cezar-api-client'

/** Shared builders for multi-host cockpit unit and component tests (hearsay-tools/squawk#4540). */
export const makeProject = (id: string, name = id): ProjectListEntry => ({
  id, name, root: `/work/${id}`, addedAt: '2026-11-30T10:00:00.000Z',
  lastOpenedAt: '2026-11-30T10:00:00.000Z', source: 'local', status: 'ok', branch: 'main',
})

export const makeProjectsResponse = (projects: ProjectListEntry[], bootProject: string | null = projects[0]?.id ?? null): ProjectsResponse => ({
  projects, bootProject, projectsDir: '/work',
})

export const makeHostSummary = (id: string, state: HostState = 'connected', label = id): HostSummary => ({ id, label, state })

export const makeHostsListResponse = (hosts: HostSummary[], warning?: string): HostsListResponse => ({
  hosts, ...(warning !== undefined ? { warning } : {}),
})

export const makeHostProjectsEntry = (id: string, state: HostState, projects: ProjectListEntry[] | null, label = id): HostProjectsEntry => ({
  id, label, state, projects,
})

export const makeHostsProjectsResponse = (opts: {
  localProjects?: ProjectListEntry[]; localBootProject?: string | null; hosts?: HostProjectsEntry[]; warning?: string
} = {}): HostsProjectsResponse => {
  const localProjects = opts.localProjects ?? []
  return {
    local: { projects: localProjects, bootProject: opts.localBootProject === undefined ? (localProjects[0]?.id ?? null) : opts.localBootProject },
    hosts: opts.hosts ?? [],
    ...(opts.warning !== undefined ? { warning: opts.warning } : {}),
  }
}

export const makeHealthResponse = (bootProject: string | null, preview = false): HealthResponse => ({
  version: '0.19.0',
  projects: bootProject ? [{ id: bootProject, name: bootProject }] : [],
  bootProject,
  plugins: { loaded: [], failed: [] },
  repoRoot: bootProject ? `/work/${bootProject}` : null,
  repo: bootProject ? { root: `/work/${bootProject}`, branch: 'main' } : null,
  checks: [], defaultRunner: 'claude', forge: null,
  capabilities: { localHandoff: false, settingsAdmin: false, remoteSettingsAdmin: false, automations: false, reports: true, webhooks: true, preview, tokenMetrics: true, tokenUsageMetrics: true, costMetrics: true },
})

export const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export const makeAppearanceUiState = (appearance: WorkspaceUiState['appearance']): WorkspaceUiState => ({ appearance })
