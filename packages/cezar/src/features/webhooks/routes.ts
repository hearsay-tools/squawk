import { WEBHOOKS_OPTION } from './new-task-option.ts';
import { appendHandoff } from './transcript.ts';
import { runIdParamSchema } from '@hearsay-tools/squawk/plugin/contract/events';
import { notifyRunInputSchema } from '@hearsay-tools/squawk/plugin/contract/run-requests';
import { pluginOptionsSchema } from '@hearsay-tools/squawk/plugin/contract/runs';
import type { ServerProjectHandle } from '@hearsay-tools/squawk/plugin';
import { randomUUID } from 'node:crypto';
import { createProjectRoutes, createWorkspaceRoutes, jsonZodValidator, paramZodValidator } from '@hearsay-tools/squawk/plugin/feature';
import type {
  AgentWebhooksResponse,
  ProjectWebhookResponse,
  SendAgentReportResponse,
  TestProjectWebhookResponse,
  UpdateProjectResponse,
} from '@hearsay-tools/squawk/plugin/contract';
import { PROJECT_WEBHOOKS_MAX } from '@hearsay-tools/squawk/plugin/contract/project-limits';
import {
  agentWebhookParamsSchema,
  createProjectWebhookInputSchema,
  projectWebhookParamsSchema,
  sendAgentReportInputSchema,
  updateProjectWebhookInputSchema,
  type NoBootProjectErrorCode,
} from '@hearsay-tools/squawk/plugin/contract/projects';
import { productEnv } from '../../core/product-env.ts';
import type { Home } from '../../home/home.ts';
import { productIdentity } from '../../home/identity.ts';
import type { ServerPluginContext } from '@hearsay-tools/squawk/plugin';
import {
  loadWorkspaceConfig,
  mergeWriteWorkspaceConfig,
  type StoredProjectWebhook,
  type WorkspaceProject,
} from '../../workspace/config.ts';
import { probeProjectStatus, toProjectListEntry } from '../../workspace/projects.ts';
import {
  agentWebhook,
  agentWebhooks,
  createdWebhook,
  editedWebhook,
  nameTaken,
  projectWebhooks,
  redactWebhook,
  setProjectWebhooks,
  taskWebhooks as taskWebhookList,
} from '../../workspace/webhooks.ts';
import { deliverOnce, registryEntry, sendAgentReport } from './webhook.ts';

const webhookNameTakenError = (name: string) =>
  `this project already has a webhook named "${name.trim()}" — pick another name`;

export interface AgentWebhooksRouteDeps {
  home: Home;
  resolveOrigin: () => Promise<string | undefined>;
  fetch?: typeof fetch | undefined;
}

export const WEBHOOKS_LOCATION = 'Settings → General → Webhooks';
export const NO_WEBHOOK_ERROR =
  `this project has no task webhook — add a webhook with Task notifications on in ${WEBHOOKS_LOCATION}, or start without notify`;

/** One option more would make the saved task unreadable. */
const TOO_MANY_OPTIONS_ERROR = 'this task already has 32 options, the most a task can have, so it cannot notify a webhook';

export async function destinations(project: Pick<ServerProjectHandle, 'id' | 'root' | 'home'>) {
  return taskWebhookList(await registryEntry(project.id, project.root, project.home).catch(() => undefined));
}

/** The route and the menu request must record the same delivery event, even on a finished run. */
export function setNotification(project: ServerProjectHandle, id: string, notify: boolean, message?: string) {
  return appendHandoff(project.store, id, notify, message);
}

/** Project-scoped Hono routes for `/agent-webhooks` and `/agent-webhooks/:webhook`. */
export function createAgentWebhooksRoutes(deps: AgentWebhooksRouteDeps) {
  const { home, resolveOrigin, fetch } = deps;
  return createProjectRoutes()
    .post('/runs/:id/notify', paramZodValidator(runIdParamSchema), jsonZodValidator(notifyRunInputSchema), async (c) => {
      const project = c.get('project');
      const { id } = c.req.valid('param');
      const { notify, message } = c.req.valid('json');
      const saved = project.store.getRun(id);
      if (!saved) return c.json({ error: 'not found' }, 404);
      if (notify && !(await destinations(project)).length) return c.json({ error: NO_WEBHOOK_ERROR }, 400);
      if (notify && !pluginOptionsSchema.safeParse({ ...saved.pluginOptions, [WEBHOOKS_OPTION]: true }).success) return c.json({ error: TOO_MANY_OPTIONS_ERROR }, 400);
      const run = await setNotification(project, id, notify, message);
      return run ? c.json(run) : c.json({ error: 'not found' }, 404);
    })
    .get('/agent-webhooks', async (c) => {
      const project = c.get('project');
      const body: AgentWebhooksResponse = { webhooks: agentWebhooks(await registryEntry(project.id, project.root, home).catch(() => undefined)) };
      return c.json(body);
    })

    .post('/agent-webhooks/:webhook', paramZodValidator(agentWebhookParamsSchema.pick({ webhook: true })), jsonZodValidator(sendAgentReportInputSchema), async (c) => {
      const project = c.get('project');
      const { webhook: ref } = c.req.valid('param');
      const entry = await registryEntry(project.id, project.root, home).catch(() => undefined);
      const webhook = agentWebhook(entry, ref);
      if (!entry || !webhook) return c.json({ error: `no webhook named "${ref}" is open to agents in this project — run \`${productIdentity().command} webhook list\`` }, 404);
      const outcome = await sendAgentReport({
        projectId: entry.id,
        webhook,
        input: c.req.valid('json'),
        store: project.store,
        origin: await resolveOrigin(),
        fetch,
      });
      const body: SendAgentReportResponse = { ...outcome, webhook: { id: webhook.id, name: webhook.name } };
      return c.json(body);
    });
}

export interface ProjectWebhooksRouteDeps {
  onChange(id: string): void;
  home: Home;
  projects: Pick<ServerPluginContext['projects'], 'resolveId' | 'registryEntry'>;
  fetch?: typeof fetch | undefined;
}

type WebhookEdit =
  | { webhooks: StoredProjectWebhook[]; webhook: StoredProjectWebhook }
  | { error: string; status: 404 | 409 };

/** Workspace-scoped Hono routes for project webhook CRUD and test deliveries. */
export function createProjectWebhooksRoutes(deps: ProjectWebhooksRouteDeps) {
  const { home, projects, fetch } = deps;

  const sendTestDelivery = async (projectId: string, webhook: StoredProjectWebhook): Promise<TestProjectWebhookResponse> => {
    if (productEnv('DRY_RUN') === '1') return { ok: true, dryRun: true };
    const payload = {
      event: 'task.test' as const,
      deliveryId: randomUUID(),
      projectId,
      webhook: { id: webhook.id, name: webhook.name },
      occurredAt: new Date().toISOString(),
    };
    const result = await deliverOnce(webhook, payload, { fetch });
    return {
      ok: result.ok,
      ...(result.status === undefined ? {} : { status: result.status }),
      ...(result.error === undefined ? {} : { error: result.error }),
    };
  };

  const resolveProjectEntry = async (
    raw: string,
  ): Promise<{ entry: WorkspaceProject } | { error: string; status: 404 | 409; code?: NoBootProjectErrorCode }> => {
    const resolved = await projects.resolveId(raw);
    if ('error' in resolved) return { ...resolved, status: resolved.code ? 409 : 404 };
    const entry = await projects.registryEntry(resolved.id);
    if (!entry) return { error: `unknown project: ${raw}`, status: 404 };
    return { entry };
  };

  const editProjectWebhooks = async (
    raw: string,
    edit: (webhooks: StoredProjectWebhook[]) => WebhookEdit,
  ): Promise<{ body: ProjectWebhookResponse } | { error: string; status: 400 | 404 | 409 | 500; code?: NoBootProjectErrorCode }> => {
    const resolved = await projects.resolveId(raw);
    if ('error' in resolved) return { ...resolved, status: resolved.code ? 409 : 404 };
    const { id } = resolved;
    const known = await loadWorkspaceConfig(home.workspaceConfig).then((config) => config.projects.some((p) => p.id === id), () => false);
    if (!known) return { error: `unknown project: ${id}`, status: 404 };
    let updated: WorkspaceProject | undefined;
    let outcome: WebhookEdit | undefined;
    try {
      await mergeWriteWorkspaceConfig((config) => {
        const entry = config.projects.find((p) => p.id === id);
        if (!entry) return;
        outcome = edit([...projectWebhooks(entry)]);
        if ('error' in outcome) return;
        setProjectWebhooks(entry, outcome.webhooks);
        updated = entry;
      }, home);
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err), status: 500 };
    }
    if (outcome && 'error' in outcome) return outcome;
    if (!updated || !outcome) return { error: `unknown project: ${id}`, status: 404 };
    deps.onChange(id);
    return {
      body: {
        project: toProjectListEntry(updated, await probeProjectStatus(updated.root)),
        webhook: redactWebhook(outcome.webhook),
      },
    };
  };

  return createWorkspaceRoutes()
    .get('/projects/:projectId/webhooks', async (c) => {
      const resolved = await resolveProjectEntry(c.req.param('projectId'));
      if ('error' in resolved) return c.json({ error: resolved.error, ...(resolved.code ? { code: resolved.code } : {}) }, resolved.status);
      return c.json({ webhooks: projectWebhooks(resolved.entry).map(redactWebhook) });
    })

    .post('/projects/:projectId/webhook/test', async (c) => {
      const resolved = await resolveProjectEntry(c.req.param('projectId'));
      if ('error' in resolved) return c.json({ error: resolved.error, ...(resolved.code ? { code: resolved.code } : {}) }, resolved.status);
      const webhook = taskWebhookList(resolved.entry)[0];
      if (!webhook) return c.json({ error: NO_WEBHOOK_ERROR }, 400);
      const body: TestProjectWebhookResponse = await sendTestDelivery(resolved.entry.id, webhook);
      return c.json(body);
    })

    .post('/projects/:projectId/webhooks', jsonZodValidator(createProjectWebhookInputSchema), async (c) => {
      const input = c.req.valid('json');
      const answer = await editProjectWebhooks(c.req.param('projectId'), (webhooks) => {
        if (webhooks.length >= PROJECT_WEBHOOKS_MAX) return { error: `a project holds at most ${PROJECT_WEBHOOKS_MAX} webhooks`, status: 409 };
        if (nameTaken(webhooks, input.name)) return { error: webhookNameTakenError(input.name), status: 409 };
        const webhook = createdWebhook(webhooks, input);
        return { webhooks: [...webhooks, webhook], webhook };
      });
      if ('error' in answer) return c.json({ error: answer.error, ...(answer.code ? { code: answer.code } : {}) }, answer.status);
      const body: ProjectWebhookResponse = answer.body;
      return c.json(body, 201);
    })

    .patch('/projects/:projectId/webhooks/:webhookId', paramZodValidator(projectWebhookParamsSchema), jsonZodValidator(updateProjectWebhookInputSchema), async (c) => {
      const { projectId, webhookId } = c.req.valid('param');
      const input = c.req.valid('json');
      const answer = await editProjectWebhooks(projectId, (webhooks) => {
        const index = webhooks.findIndex((webhook) => webhook.id === webhookId);
        if (index < 0) return { error: `unknown webhook: ${webhookId}`, status: 404 };
        if (input.name !== undefined && nameTaken(webhooks, input.name, webhookId)) return { error: webhookNameTakenError(input.name), status: 409 };
        const webhook = editedWebhook(webhooks[index]!, input);
        return { webhooks: webhooks.map((entry, at) => (at === index ? webhook : entry)), webhook };
      });
      if ('error' in answer) return c.json({ error: answer.error, ...(answer.code ? { code: answer.code } : {}) }, answer.status);
      const body: ProjectWebhookResponse = answer.body;
      return c.json(body);
    })

    .delete('/projects/:projectId/webhooks/:webhookId', paramZodValidator(projectWebhookParamsSchema), async (c) => {
      const { projectId, webhookId } = c.req.valid('param');
      const answer = await editProjectWebhooks(projectId, (webhooks) => {
        const webhook = webhooks.find((entry) => entry.id === webhookId);
        if (!webhook) return { error: `unknown webhook: ${webhookId}`, status: 404 };
        return { webhooks: webhooks.filter((entry) => entry !== webhook), webhook };
      });
      if ('error' in answer) return c.json({ error: answer.error, ...(answer.code ? { code: answer.code } : {}) }, answer.status);
      const project = answer.body.project;
      const body: UpdateProjectResponse = { project };
      return c.json(body);
    })

    .post('/projects/:projectId/webhooks/:webhookId/test', paramZodValidator(projectWebhookParamsSchema), async (c) => {
      const { projectId, webhookId } = c.req.valid('param');
      const resolved = await resolveProjectEntry(projectId);
      if ('error' in resolved) return c.json({ error: resolved.error, ...(resolved.code ? { code: resolved.code } : {}) }, resolved.status);
      const webhook = projectWebhooks(resolved.entry).find((candidate) => candidate.id === webhookId);
      if (!webhook) return c.json({ error: `unknown webhook: ${webhookId}` }, 404);
      const body: TestProjectWebhookResponse = await sendTestDelivery(resolved.entry.id, webhook);
      return c.json(body);
    });
}
