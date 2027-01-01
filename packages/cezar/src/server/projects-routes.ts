import { realpath, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Hono } from 'hono';
import type {
  ProjectsResponse,
  RegisterProjectResponse,
  RemoveProjectResponse,
  UpdateProjectResponse,
} from '@open-mercato/cezar-contract';
import {
  checkoutProjectInputSchema as checkoutSchema,
  checkoutProgressParamsSchema,
  createProjectInputSchema,
  registerProjectInputSchema as registerProjectSchema,
  updateProjectInputSchema,
  type CreateProjectResponse,
  type GithubOwnersResponse,
} from '@open-mercato/cezar-contract/projects';
import { isAbsoluteHostPath } from '../core/host-path.ts';
import type { Home } from '../home/home.ts';
import { expandTilde } from '../paths.ts';
import { projectLiveTasks } from '../runs/live-tasks.ts';
import { projectLiveTasksOffline } from '../project-migration/live.ts';
import { projectPaths } from '../project-paths.ts';
import { ownedByAnotherCockpit, projectAdmissionRefusal } from './cockpit-ownership.ts';
import {
  defaultWorkspaceConfig,
  loadWorkspaceConfig,
  mergeWriteWorkspaceConfig,
  type WorkspaceProject,
} from '../workspace/config.ts';
import {
  normalizeProjectTags,
  registerProject,
  removeProjectSync,
  shouldRegisterProject,
  toProjectListEntry,
  type ProjectListEntry,
} from '../workspace/projects.ts';
import type { WorkspaceSemaphore } from '../workspace/semaphore.ts';
import { checkoutRepo, type CloneRunner } from './checkout.ts';
import type { CheckoutProgressCache } from './checkout-progress.ts';
import { createProject, listGithubOwners, type CommandRunner } from './create-project.ts';
import { isInsideBrowseRoot, isLexicallyInsideBrowseRoot, resolveBrowseRoot } from './fs-browse.ts';
import type { ProjectContext, ProjectContexts } from './project-context.ts';
import {
  writeErrorMessage,
  type ProjectApiEnv,
  type ServerCapabilitiesFn,
  type WorkspaceEventBus,
} from './server-types.ts';
import { jsonZodValidator, paramZodValidator } from './validators.ts';
import type { WorkspaceProjects } from './workspace-projects.ts';

const HOSTED_GITHUB_CREATE_REFUSAL = 'Creating GitHub repositories is available from a local cockpit only';
const HOSTED_GITHUB_OWNERS_REASON = 'GitHub repositories can be created from a local cockpit only';
// Use the same live-work definition as migration, including waits, auto-resumes and foreign
// claims. Inspect a cold project without opening a manager or recovering its queued tasks.
function activeRunCount(root: string, project: ProjectContext | undefined): number | undefined {
  try {
    const dataDir = projectPaths(root).write;
    if (project?.store.unavailable || projectAdmissionRefusal(dataDir) || ownedByAnotherCockpit(dataDir)) return undefined;
    if (!project) return projectLiveTasksOffline(root).length;
    const live = new Set(projectLiveTasks(project.store).map(task => task.id));
    for (const id of project.store.queries.heldIds()) {
      if (project.manager.isActive?.(id)) live.add(id);
    }
    return live.size;
  } catch {
    return undefined;
  }
}

export interface ProjectsRouteDeps {
  home: Home;
  capabilities: ServerCapabilitiesFn;
  contexts: ProjectContexts;
  isWriting: (project: ProjectContext) => boolean;
  disposeBoot: (project: ProjectContext) => void;
  workspaceProjects: WorkspaceProjects;
  workspaceEvents: WorkspaceEventBus;
  checkoutProgress: CheckoutProgressCache;
  semaphore?: WorkspaceSemaphore | undefined;
  cloneRunner?: CloneRunner | undefined;
  projectCommandRunner?: CommandRunner | undefined;
  workspaceBrowseRoot: () => Promise<string>;
}

export function createProjectsRoutes(deps: ProjectsRouteDeps) {
  const {
    home,
    capabilities,
    contexts,
    workspaceProjects,
    workspaceEvents,
    checkoutProgress,
    workspaceBrowseRoot,
  } = deps;
  const { resolveBootProject } = workspaceProjects;

  const workspaceProjectsDir = async (): Promise<string> => {
    try {
      return (await loadWorkspaceConfig(home.workspaceConfig)).projectsDir;
    } catch {
      return defaultWorkspaceConfig().projectsDir;
    }
  };

  const isInsideHostedBrowseRoot = async (candidate: string): Promise<boolean> => {
    const browseRoot = resolveBrowseRoot(await workspaceBrowseRoot());
    if (!(await isLexicallyInsideBrowseRoot(browseRoot, candidate))) return false;
    let existing = candidate;
    while (!(await stat(existing).then(() => true, () => false))) {
      const parent = dirname(existing);
      if (parent === existing) return false;
      existing = parent;
    }
    return isInsideBrowseRoot(browseRoot, existing);
  };

  const registerFolder = async (
    spelled: string,
    source: 'local' | 'checkout',
  ): Promise<
    | { status: 200; body: RegisterProjectResponse; existing: boolean }
    | { status: 400 | 500; body: { error: string } }
  > => {
    const requested = expandTilde(spelled);
    if (!isAbsoluteHostPath(requested)) {
      return {
        status: 400,
        body: { error: `not a folder: ${spelled} is not an absolute path` },
      };
    }
    const hostedBrowseRoot = capabilities().localHandoff
      ? null
      : resolveBrowseRoot(await workspaceBrowseRoot());
    if (hostedBrowseRoot !== null) {
      if (!(await isLexicallyInsideBrowseRoot(hostedBrowseRoot, requested))) {
        return {
          status: 400,
          body: { error: 'folder is outside the browsable root' },
        };
      }
    }
    const info = await stat(requested).catch(() => null);
    if (!info?.isDirectory()) return { status: 400, body: { error: `no such folder: ${spelled}` } };
    if (hostedBrowseRoot !== null && !(await isInsideBrowseRoot(hostedBrowseRoot, requested))) {
      return {
        status: 400,
        body: { error: 'folder is outside the browsable root' },
      };
    }
    if (!(await shouldRegisterProject(requested))) {
      return {
        status: 400,
        body: {
          error: `not a project folder: ${spelled} is your home directory or a Squawk task worktree`,
        },
      };
    }
    const real = await realpath(requested).catch(() => requested);
    let known = false;
    try {
      known = (await loadWorkspaceConfig(home.workspaceConfig)).projects.some((p) => p.root === real);
    } catch {
      // unreadable workspace — treat as unknown; the write below will fail loudly
    }
    let project: ProjectListEntry;
    try {
      const entry = await registerProject(requested, source, home);
      project = toProjectListEntry(entry, await workspaceProjects.probeProject(entry.root));
    } catch (err) {
      return {
        status: 500,
        body: { error: err instanceof Error ? err.message : String(err) },
      };
    }
    if (!known) workspaceEvents.emit('project-added', { project });
    return { status: 200, body: { project }, existing: known };
  };

  const recordCheckoutProgress = (event: Parameters<CheckoutProgressCache['record']>[0]) => {
    checkoutProgress.record(event);
    workspaceEvents.emit('checkout-progress', event);
  };

  const checkoutFailureBody = (result: { error: string; reason?: string }) =>
    'reason' in result ? { error: result.error, reason: result.reason } : { error: result.error };

  return new Hono<ProjectApiEnv>()
    .get('/projects', async (c) => {
      let projects: ProjectListEntry[] = [];
      let projectsDir = defaultWorkspaceConfig().projectsDir;
      try {
        projectsDir = (await loadWorkspaceConfig(home.workspaceConfig)).projectsDir;
        projects = await workspaceProjects.listProjects();
      } catch {
        // unreadable workspace — degrade to the empty registry + defaults
      }
      const body: ProjectsResponse = {
        projects,
        bootProject: await resolveBootProject(projects),
        projectsDir,
      };
      return c.json(body);
    })

    .post('/projects', jsonZodValidator(() => registerProjectSchema, { message: 'root must be a non-empty path' }), async (c) => {
      const parsed = { data: c.req.valid('json') };
      const registered = await registerFolder(parsed.data.root, 'local');
      if (registered.status !== 200) return c.json(registered.body, registered.status);
      if (registered.existing) {
        const { project } = registered.body;
        return c.json({ project, error: `already registered as ${project.id}` }, 409);
      }
      return c.json(registered.body, 200);
    })

    .delete('/projects/:projectId', async (c) => {
      const raw = c.req.param('projectId');
      const resolved = await workspaceProjects.resolveProjectId(raw, true);
      if ('error' in resolved) return c.json({ error: resolved.error, ...(resolved.code ? { code: resolved.code } : {}) }, resolved.code ? 409 : 404);
      const { id, bootId } = resolved;

      let entry: WorkspaceProject | undefined;
      try {
        entry = (await loadWorkspaceConfig(home.workspaceConfig)).projects.find((p) => p.id === id);
      } catch {
        // unreadable workspace
      }
      if (!entry) return c.json({ error: `unknown project: ${id}` }, 404);

      await contexts.settle(id);
      const boot = id === bootId ? workspaceProjects.boot : undefined;
      const project = boot ?? contexts.peek(id);
      if (project && deps.isWriting(project)) return c.json({ error: `${entry.name} has a change in progress. Try again when it finishes.` }, 409);
      const active = activeRunCount(entry.root, project);
      if (active === undefined) return c.json({ error: `Cannot verify that ${entry.name} is idle. Check its task store and try again.` }, 409);
      if (active > 0) {
        return c.json(
          {
            error: `${entry.name} has ${active} running task${active === 1 ? '' : 's'} — cancel or finish ${active === 1 ? 'it' : 'them'} before removing the project`,
            runningTasks: active,
          },
          409,
        );
      }

      let removed: boolean;
      try {
        removed = removeProjectSync(id, home, entry.root);
      } catch (err) {
        return c.json({ error: err instanceof Error ? err.message : String(err) }, 500);
      }
      if (!removed) return c.json({ error: `unknown project: ${id}` }, 404);
      if (boot) {
        workspaceProjects.detachBoot();
        deps.disposeBoot(boot);
      } else contexts.dispose(id);
      workspaceEvents.emit('project-removed', { id });
      const body: RemoveProjectResponse = { removed: true, id };
      return c.json(body);
    })

    .patch('/projects/:projectId', jsonZodValidator(updateProjectInputSchema), async (c) => {
      const raw = c.req.param('projectId');
      const resolved = await workspaceProjects.resolveProjectId(raw);
      if ('error' in resolved) return c.json({ error: resolved.error, ...(resolved.code ? { code: resolved.code } : {}) }, resolved.code ? 409 : 404);
      const parsed = { data: c.req.valid('json') };
      const { id } = resolved;
      const { name, maxParallel, tags } = parsed.data;

      let known = false;
      try {
        known = (await loadWorkspaceConfig(home.workspaceConfig)).projects.some((p) => p.id === id);
      } catch {
        // unreadable workspace
      }
      if (!known) return c.json({ error: `unknown project: ${id}` }, 404);

      let updated: WorkspaceProject | undefined;
      try {
        await mergeWriteWorkspaceConfig((config) => {
          const entry = config.projects.find((p) => p.id === id);
          if (!entry) return;
          if (name !== undefined) entry.name = name;
          if (maxParallel !== undefined) {
            if (maxParallel === null) delete entry.maxParallel;
            else entry.maxParallel = maxParallel;
          }
          if (tags !== undefined) {
            const normalized = normalizeProjectTags(tags);
            if (normalized === undefined) delete entry.tags;
            else entry.tags = normalized;
          }
          updated = entry;
        }, home);
      } catch (err) {
        return c.json({ error: writeErrorMessage(err) }, 500);
      }
      if (!updated) return c.json({ error: `unknown project: ${id}` }, 404);

      workspaceEvents.emit('project-updated', { id });
      await deps.semaphore?.refresh();
      const body: UpdateProjectResponse = {
        project: toProjectListEntry(updated, await workspaceProjects.probeProject(updated.root)),
      };
      return c.json(body);
    })

    .get('/projects/checkout/:checkoutId/progress', paramZodValidator(checkoutProgressParamsSchema), c => c.json({ progress: checkoutProgress.get(c.req.valid('param').checkoutId) }))

    .post('/projects/checkout', jsonZodValidator(() => checkoutSchema, { message: 'url must be a GitHub repository' }), async (c) => {
      const parsed = { data: c.req.valid('json') };
      const { url, name, checkoutId } = parsed.data;
      const result = await checkoutRepo({
        url,
        name,
        checkoutId,
        projectsDir: expandTilde(await workspaceProjectsDir()),
        onProgress: recordCheckoutProgress,
        signal: c.req.raw.signal,
        ...(deps.cloneRunner ? { run: deps.cloneRunner } : {}),
      });
      if (!result.ok) {
        return c.json(checkoutFailureBody(result), result.status);
      }
      const registered = await registerFolder(result.target, 'checkout');
      if (registered.status !== 200) {
        return c.json({ error: `${registered.body.error} (the clone is at ${result.target})` }, registered.status);
      }
      return c.json(registered.body, 200);
    })

    .get('/projects/github-owners', async (c) => {
      if (!capabilities().localHandoff) {
        const body: GithubOwnersResponse = { available: false, reason: HOSTED_GITHUB_OWNERS_REASON };
        return c.json(body);
      }
      return c.json(await listGithubOwners(deps.projectCommandRunner));
    })

    .post('/projects/create', jsonZodValidator(() => createProjectInputSchema, { message: 'project name must be a valid GitHub repository name — letters, digits, ".", "-" and "_" only, no spaces' }), async (c) => {
      const { name, github, checkoutId } = c.req.valid('json');
      if (github && !capabilities().localHandoff) {
        return c.json({ error: HOSTED_GITHUB_CREATE_REFUSAL }, 409);
      }
      const projectsDir = expandTilde(await workspaceProjectsDir());
      if (!capabilities().localHandoff && !(await isInsideHostedBrowseRoot(join(projectsDir, name)))) {
        return c.json({ error: 'folder is outside the browsable root' }, 400);
      }
      const result = await createProject({
        name,
        github,
        checkoutId,
        projectsDir,
        onProgress: recordCheckoutProgress,
        signal: c.req.raw.signal,
        ...(deps.projectCommandRunner ? { run: deps.projectCommandRunner } : {}),
      });
      if (!result.ok) {
        return c.json(checkoutFailureBody(result), result.status);
      }
      const registered = await registerFolder(result.target, result.slug ? 'checkout' : 'local');
      if (registered.status !== 200) {
        const warning = result.warning ? `\n${result.warning}` : '';
        return c.json({ error: `${registered.body.error} (the project is at ${result.target})${warning}` }, registered.status);
      }
      const body: CreateProjectResponse = { project: registered.body.project, ...(result.warning ? { warning: result.warning } : {}) };
      return c.json(body, 200);
    });
}
