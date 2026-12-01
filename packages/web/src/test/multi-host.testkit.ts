import type {
  HostProjectsEntry,
  HostsListResponse,
  HostsProjectsResponse,
  HostState,
  HostSummary,
  ProjectListEntry,
  ProjectsResponse,
  WorkspaceUiState,
} from '@open-mercato/cezar-api-client'

/** Shared builders for multi-host cockpit unit and component tests (hearsay-tools/squawk#4540). */

export function makeProject(id: string, name = id): ProjectListEntry {
  return {
    id,
    name,
    root: `/work/${id}`,
    addedAt: '2026-11-30T10:00:00.000Z',
    lastOpenedAt: '2026-11-30T10:00:00.000Z',
    source: 'local',
    status: 'ok',
    branch: 'main',
  }
}

export function makeProjectsResponse(
  projects: ProjectListEntry[],
  bootProject: string | null = projects[0]?.id ?? null,
): ProjectsResponse {
  return {
    projects,
    bootProject,
    projectsDir: '/work',
  }
}

export function makeHostSummary(
  id: string,
  state: HostState = 'connected',
  label = id,
): HostSummary {
  return { id, label, state }
}

export function makeHostsListResponse(hosts: HostSummary[], warning?: string): HostsListResponse {
  return {
    hosts,
    ...(warning !== undefined ? { warning } : {}),
  }
}

export function makeHostProjectsEntry(
  id: string,
  state: HostState,
  projects: ProjectListEntry[] | null,
  label = id,
): HostProjectsEntry {
  return { id, label, state, projects }
}

export function makeHostsProjectsResponse(opts: {
  localProjects?: ProjectListEntry[]
  localBootProject?: string | null
  hosts?: HostProjectsEntry[]
  warning?: string
} = {}): HostsProjectsResponse {
  const localProjects = opts.localProjects ?? []
  return {
    local: {
      projects: localProjects,
      bootProject: opts.localBootProject ?? localProjects[0]?.id ?? null,
    },
    hosts: opts.hosts ?? [],
    ...(opts.warning !== undefined ? { warning: opts.warning } : {}),
  }
}

export function makeHealthResponse(bootProject: string | null, preview = false) {
  return {
    version: '0.19.0',
    projects: bootProject ? [{ id: bootProject, name: bootProject }] : [],
    bootProject,
    plugins: { loaded: [], failed: [] },
    repoRoot: bootProject ? `/work/${bootProject}` : null,
    repo: bootProject ? { root: `/work/${bootProject}`, branch: 'main', remote: null } : null,
    checks: [],
    defaultRunner: 'claude',
    forge: null,
    capabilities: {
      localHandoff: false,
      settingsAdmin: false,
      remoteSettingsAdmin: false,
      automations: false,
      reports: true,
      webhooks: true,
      preview,
    },
  }
}

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

export function makeAppearanceUiState(overrides: WorkspaceUiState['appearance']): WorkspaceUiState {
  return { appearance: overrides }
}
