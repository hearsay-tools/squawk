import type {
  ApiRun, HealthResponse, HostProjectsEntry, HostRunIndexEntry, HostRunsIndexState,
  HostSignalsEntry, HostsListResponse, HostsProjectsResponse, HostsRunsIndexResponse,
  HostsSignalsResponse, HostState, HostSummary, ProjectListEntry, ProjectSignalsRecord,
  ProjectsResponse, RunSummary, WorkspaceUiState,
} from '@open-mercato/cezar-api-client'
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'

/** Shared builders for multi-host cockpit unit and component tests (hearsay-tools/squawk#4540, hearsay-tools/squawk#4541). */
export const makeProject = (id: string, name = id, over: Partial<ProjectListEntry> = {}): ProjectListEntry => ({
  id, name, root: `/work/${id}`, addedAt: '2026-11-30T10:00:00.000Z',
  lastOpenedAt: '2026-11-30T10:00:00.000Z', source: 'local', status: 'ok', branch: 'main', ...over,
})

export const makeHostRunSummary = (id: string, over: Partial<RunSummary> = {}): RunSummary => ({
  id, title: id, status: RUN_STATUS.running, createdAt: '2026-11-30T12:00:00.000Z',
  archived: false, workflow: 'quick-task', workflowLabel: 'Quick task', tokensUsed: 0, ...over,
}) as RunSummary

export const makeHostRunEntry = (
  hostId: string,
  projectId: string,
  id: string,
  over: Partial<RunSummary> = {},
): HostRunIndexEntry => ({ hostId, projectId, ...makeHostRunSummary(id, over) })

export const makeHostRunsIndexState = (
  id: string,
  over: Partial<HostRunsIndexState> = {},
): HostRunsIndexState => ({
  id, label: over.label ?? id, state: over.state ?? 'connected', loaded: over.loaded ?? true,
  stale: over.stale ?? false, truncated: over.truncated ?? [], referenceStatuses: over.referenceStatuses ?? {},
  ...(over.perProjectLimit === undefined ? {} : { perProjectLimit: over.perProjectLimit }),
})

export const makeHostsRunsIndexResponse = (opts: {
  hosts?: HostRunsIndexState[]; runs?: HostRunIndexEntry[]; generation?: string; eventSeq?: number
} = {}): HostsRunsIndexResponse => ({
  hosts: opts.hosts ?? [], runs: opts.runs ?? [], generation: opts.generation ?? 'g1', eventSeq: opts.eventSeq ?? 10,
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

export const makeHostsSignalsResponse = (opts: {
  localKnown?: boolean
  localSignals?: ProjectSignalsRecord
  hosts?: HostSignalsEntry[]
  warning?: string
} = {}): HostsSignalsResponse => ({
  local: {
    known: opts.localKnown ?? true,
    signals: opts.localSignals ?? {},
  },
  hosts: opts.hosts ?? [],
  ...(opts.warning !== undefined ? { warning: opts.warning } : {}),
})

export const makeHealthResponse = (bootProject: string | null, preview = false): HealthResponse => ({
  version: '0.19.0',
  projects: bootProject ? [{ id: bootProject, name: bootProject }] : [],
  bootProject,
  plugins: { loaded: [], failed: [] },
  repoRoot: bootProject ? `/work/${bootProject}` : null,
  repo: bootProject ? { root: `/work/${bootProject}`, branch: 'main' } : null,
  checks: [], defaultRunner: 'claude', forge: null,
  capabilities: { localHandoff: false, settingsAdmin: false, remoteSettingsAdmin: false, automations: false, activity: true, reports: true, webhooks: true, preview, tokenMetrics: true, tokenUsageMetrics: true, costMetrics: true },
})

export const jsonResponse = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export const makeAppearanceUiState = (appearance: WorkspaceUiState['appearance']): WorkspaceUiState => ({ appearance })

export const makeWaitingApiRun = (id = 'r1'): ApiRun => ({
  id, title: 'Task', workflow: 'quick-task', task: 'Task', status: RUN_STATUS.waiting,
  createdAt: '2026-11-30T12:00:00.000Z', tokensUsed: 0, archived: false, runner: 'claude', steps: [],
})
