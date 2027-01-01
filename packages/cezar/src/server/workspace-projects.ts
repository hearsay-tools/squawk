import type { Home } from '../home/home.ts';
import { realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
import { z } from 'zod';
import { NO_BOOT_PROJECT_ERROR_CODE, type NoBootProjectErrorCode } from '@open-mercato/cezar-contract/projects';
import { createRunner as defaultCreateRunner } from '../core/runner-registry.ts';
import { projectPaths } from '../project-paths.ts';
import { RunStoreOpenError } from '../runs/store-open-error.ts';
import { loadWorkspaceConfig, PROJECT_ID_RE, type WorkspaceProject } from '../workspace/config.ts';
import { allocateProjectSlug, listProjects, probeProjectStatus } from '../workspace/projects.ts';
import { assertProjectAdmitted, CockpitAlreadyRunningError, projectAdmissionRefusal, ProjectMigrationFencedError } from './cockpit-ownership.ts';
import { ProjectMigrationRecoveryError } from '../project-migration/recovery.ts';
import { notifyProjectStoreOpened } from './plugin-server-hooks.ts';
import type { ServerDeps } from './server.ts';
import type { WorkspaceEventBus } from './server-types.ts';
import { NO_BOOT_PROJECT_ERROR, ProjectContextError, ProjectContexts, type ProjectContext, type ProjectContextDeps } from './project-context.ts';

type ContextServices = Pick<ServerDeps, 'contexts' | 'createManager' | 'createRunner' | 'semaphore' | 'projectForge' | 'home' | 'serverHooks'> & {
  /** Every project's manager builds runners the way the boot manager does, when a boot manager exists. */
  manager?: Pick<NonNullable<ServerDeps['manager']>, 'createRunner'> | undefined;
  cachedProjectForge?: ProjectContextDeps['cachedProjectForge'];
  sessionController?: Pick<NonNullable<ServerDeps['sessionController']>, 'attachProject' | 'armDestroyRetries'> | undefined;
};

/** Assemble the shared lazy-context wiring once; entry points supply only their differences. */
export function createWorkspaceProjectContexts(
  deps: ContextServices,
  options: Pick<ProjectContextDeps, 'listProjects' | 'ownership'> & {
    addressManager?: (project: Parameters<NonNullable<ProjectContextDeps['prepareManager']>>[0]) => void;
  },
): ProjectContexts {
  // Both entry points supply the registry (hearsay-tools/cezarion#2320).
  return deps.contexts ?? new ProjectContexts({
    home: deps.home,
    createRunner: deps.createRunner ?? deps.manager?.createRunner ?? defaultCreateRunner,
    createManager: deps.createManager,
    projectForge: deps.projectForge,
    cachedProjectForge: deps.cachedProjectForge,
    ...options,
    semaphore: deps.semaphore,
    prepareManager: (project) => {
      notifyProjectStoreOpened({
        home: project.home,
        id: project.id,
        root: project.root,
        dataDir: projectPaths(project.root).write,
        store: project.store,
      }, { serverHooks: deps.serverHooks });
      options.addressManager?.(project);
      return deps.sessionController?.attachProject({
        home: project.home,
        id: project.id,
        root: project.root,
        dataDir: projectPaths(project.root).write,
        store: project.store,
        manager: project.manager,
      });
    },
    afterRecover: (project) => {
      deps.sessionController?.armDestroyRetries(project.id);
    },
  });
}

/** The same boundary gate for scoped requests and registry edits; never touches a path or map. */
const projectIdSchema = z.union([z.literal('default'), z.string().regex(PROJECT_ID_RE)]);

function classifyProjectBuildFailure(error: unknown) {
  if (error instanceof CockpitAlreadyRunningError) return { kind: 'cockpit-owned', error } as const;
  if (error instanceof ProjectMigrationFencedError) return { kind: 'migrating', error } as const;
  if (error instanceof ProjectMigrationRecoveryError) return { kind: 'migrating', error } as const;
  if (error instanceof RunStoreOpenError) return { kind: 'store-unavailable', error } as const;
  if (error instanceof ProjectContextError) return { kind: error.reason, error } as const;
  return { kind: 'unexpected', error } as const;
}

/** Workspace identity and lookup rules shared by HTTP, live feeds, upgrades and registry edits. */
export function createWorkspaceProjects(options: { bootRoot?: string | undefined; bootProjectId?: string | undefined; home: Home; workspaceEvents?: Pick<WorkspaceEventBus, 'emit'> | undefined }) {
  const { bootProjectId, home, workspaceEvents } = options;
  let bootRoot = options.bootRoot;
  // ---- workspace boot-project identity (multi-project spec) ----------------
  // The boot flow (`initWorkspace` in src/index.ts) registers the boot repo
  // and plumbs its registry id in via `deps.bootProjectId`. Legacy callers and
  // tests construct the app without one — then it is derived lazily from the
  // registry by realpath and cached on a hit. A boot repo that is legitimately
  // unregistered (task worktree, `$HOME` itself, unreadable workspace) falls
  // back to its would-be slug, so `bootProject` names the repo this server was
  // started in. When started with `--no-project`, `bootRoot` is undefined and
  // `resolveBootProject()` returns `null`.
  let bootProjectCache = bootRoot === undefined ? undefined : bootProjectId;
  const resolveBootProject = async (projects?: readonly Pick<WorkspaceProject, 'id' | 'root'>[]): Promise<string | null> => {
    const root = bootRoot;
    if (root === undefined) return null;
    if (bootProjectCache) return bootProjectCache;
    let registry = projects ?? [];
    try {
      registry = projects ?? (await loadWorkspaceConfig(home.workspaceConfig)).projects;
      const real = await realpath(root).catch(() => root);
      const match = registry.find((p) => p.root === real || p.root === root);
      if (match) bootProjectCache = match.id;
    } catch {
      // unreadable workspace — fall through to the slug fallback below
    }
    return bootRoot === undefined ? null : bootProjectCache ?? allocateProjectSlug(root, registry.map((project) => project.id));
  };
  const canonicalProjectId = async (raw: string): Promise<string | null> => raw === 'default' ? await resolveBootProject() : raw;
  const validProjectId = (raw: string): boolean => projectIdSchema.safeParse(raw).success;
  const resolveProjectId = async (
    raw: string,
    removal = false,
  ): Promise<{ id: string; bootId?: string | null } | { error: string; code?: NoBootProjectErrorCode }> => {
    if (!validProjectId(raw)) return { error: `unknown project: ${raw}` };
    // Removal also needs boot identity to detach the right context; resolve it once, after validation.
    if (removal) {
      const bootId = await resolveBootProject();
      if (raw === 'default') {
        if (bootId === null) return { error: NO_BOOT_PROJECT_ERROR, code: NO_BOOT_PROJECT_ERROR_CODE };
        return { id: bootId, bootId };
      }
      return { id: raw, bootId };
    }
    const id = await canonicalProjectId(raw);
    if (id === null) return { error: NO_BOOT_PROJECT_ERROR, code: NO_BOOT_PROJECT_ERROR_CODE };
    return { id };
  };
  const registryEntry = async (projectId: string): Promise<WorkspaceProject | undefined> => {
    const id = await canonicalProjectId(projectId);
    if (id === null) return undefined;
    return (await loadWorkspaceConfig(home.workspaceConfig)).projects.find((entry) => entry.id === id);
  };
  const resolveRegistryEntry = async (raw: string): Promise<WorkspaceProject | undefined> => {
    if (!validProjectId(raw)) return undefined;
    return registryEntry(raw).catch(() => undefined);
  };
  /**
   * A served project's root without opening it: the boot root for `default` or the boot id, else
   * the registry entry's root. `null` only for an id that names no project.
   */
  const projectRoot = async (raw: string): Promise<string | null> => {
    if (!validProjectId(raw)) return null;
    if (bootRoot !== undefined && (raw === 'default' || raw === await resolveBootProject())) return bootRoot ?? null;
    return (await resolveRegistryEntry(raw))?.root ?? null;
  };
  // A reader was answered before `git` was: tell the cockpits to read the project again. One
  // function for every read, so that many reads during one hang send one event.
  const detailsArrived = (root: string): void => {
    void loadWorkspaceConfig(home.workspaceConfig).then(({ projects }) => {
      const id = projects.find((project) => resolve(project.root) === root)?.id;
      if (id !== undefined) workspaceEvents?.emit('project-updated', { id });
    }).catch(() => undefined);
  };
  // Identity precedes the lazy context supplier; createApp binds its completed contexts once.
  let boundBoot: ProjectContext | undefined;
  let boundContexts: Pick<ProjectContexts, 'context'> & Partial<Pick<ProjectContexts, 'peek'>>;
  const bindContexts = (boot: ProjectContext | undefined, contexts: Pick<ProjectContexts, 'context'> & Partial<Pick<ProjectContexts, 'peek'>>): void => {
    boundBoot = boot;
    boundContexts = contexts;
  };
  // Removal is final for this process. Adding a folder later creates an ordinary scoped project,
  // never a new target for unscoped writes or the `default` alias.
  const detachBoot = (): void => {
    bootRoot = undefined;
    boundBoot = undefined;
    bootProjectCache = undefined;
  };
  const resolveProject = async (raw: string | undefined, cachedOnly = false): Promise<ProjectContext> => {
    if (raw === undefined) {
      if (!boundBoot) throw new ProjectContextError('no-boot-project', 'default');
      return boundBoot;
    }
    if (!validProjectId(raw)) throw new ProjectContextError('unknown-project', raw);
    if (raw === 'default') {
      if (!boundBoot) throw new ProjectContextError('no-boot-project', 'default');
      return boundBoot;
    }
    const bootId = await resolveBootProject();
    if (boundBoot && bootId !== null && raw === bootId) return boundBoot;
    if (!cachedOnly) return boundContexts.context(raw);
    const existing = boundContexts.peek?.(raw);
    if (!existing) throw new ProjectContextError('unknown-project', raw);
    assertProjectAdmitted(existing.dataDir);
    return existing;
  };
  const lookupProject = async (raw: string | undefined) => {
    // Upgrades suppress all build failures; HTTP and live feeds answer them through projectFailure.
    // A boot project under a migration fence takes no new upgrade; lazy contexts refuse in `context`.
    if (raw === undefined || raw === 'default') {
      if (!boundBoot) return undefined;
      return projectAdmissionRefusal(boundBoot.dataDir) ? undefined : boundBoot;
    }
    const bootId = await resolveBootProject();
    if (boundBoot && bootId !== null && raw === bootId) {
      return projectAdmissionRefusal(boundBoot.dataDir) ? undefined : boundBoot;
    }
    if (!validProjectId(raw)) return undefined;
    return boundContexts.context(raw).catch(() => undefined);
  };
  const resolveLiveProject = async (id: string) => {
    const bootId = await resolveBootProject();
    if (id === 'default') {
      if (!boundBoot || bootId === null) throw new ProjectContextError('no-boot-project', 'default');
      assertProjectAdmitted(boundBoot.dataDir);
      return { ...boundBoot, id: bootId };
    }
    if (boundBoot && bootId !== null && id === bootId) {
      assertProjectAdmitted(boundBoot.dataDir);
      return { ...boundBoot, id: bootId };
    }
    return boundContexts.context(id);
  };
  // One answer per context failure for HTTP and live feeds (hearsay-tools/cezarion#2321).
  const projectFailure = (error: unknown, projectId: string): { error: string; status: 404 | 409 | 503; code?: NoBootProjectErrorCode } => {
    const failure = classifyProjectBuildFailure(error);
    if (failure.kind === 'unexpected') {
      console.error(`[hsq] project ${projectId} context build failed:`, error);
      return { error: 'project unavailable', status: 503 };
    }
    if (failure.kind === 'no-boot-project') return { error: failure.error.message, code: NO_BOOT_PROJECT_ERROR_CODE, status: 409 };
    if (failure.kind === 'missing-root') return { error: `project folder not found: ${failure.error.projectId}`, status: 409 };
    return { error: failure.error.message, status: failure.kind === 'unknown-project' ? 404 : 409 };
  };
  return { get boot() { return boundBoot; }, detachBoot, resolveBootProject, canonicalProjectId, resolveProjectId, listProjects: () => listProjects(home, detailsArrived), probeProject: (root: string) => probeProjectStatus(root, detailsArrived), registryEntry, resolveRegistryEntry, projectRoot, resolveProject, bindContexts, lookupProject, resolveLiveProject, projectFailure };
}

export type WorkspaceProjects = ReturnType<typeof createWorkspaceProjects>;
