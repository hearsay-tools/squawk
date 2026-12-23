import { randomUUID } from 'node:crypto';
import { productEnv, type ServerPluginContext, type ServerProjectHandle } from '@hearsay-tools/squawk/plugin';
import {
  createProjectRoutes, createWorkspaceRoutes, jsonZodValidator, paramZodValidator, runIdParamSchema,
} from '@hearsay-tools/squawk/plugin/feature';
import { WEBHOOKS_MAX } from './constants.ts';
import {
  agentWebhook, agentWebhooks, changeWebhooks, createdWebhook, destinations, editedWebhook, nameTaken, NO_WEBHOOK_ERROR,
  readWebhooks, redactWebhook, taskWebhooks, type WebhookProject,
} from './saved.ts';
import {
  agentWebhookParamsSchema,
  createWebhookInputSchema,
  notifyInputSchema,
  sendAgentReportInputSchema,
  updateWebhookInputSchema,
  webhookParamsSchema,
  type AgentWebhooksResponse,
  type SendAgentReportResponse,
  type StoredWebhook,
  type TestWebhookResponse,
  type WebhookResponse,
} from './contract.ts';
import { appendHandoff } from './transcript.ts';
import { deliverOnce, sendAgentReport } from './webhook.ts';

const webhookNameTakenError = (name: string) =>
  `this project already has a webhook named "${name.trim()}" — pick another name`;

/** The route and the menu request must record the same delivery event, even on a finished run. */
export function setNotification(project: ServerProjectHandle, id: string, notify: boolean, message?: string) {
  return appendHandoff(project.store, id, notify, message);
}

const savedWebhooks = (project: WebhookProject) => readWebhooks(project).catch(() => undefined);

/** Project-scoped routes: the hand-off of one task and the webhooks open to agents. */
export function createAgentWebhooksRoutes(resolveOrigin: () => Promise<string | undefined>) {
  return createProjectRoutes()
    .post('/runs/:id/notify', paramZodValidator(runIdParamSchema), jsonZodValidator(notifyInputSchema), async (c) => {
      const project = c.get('project');
      const { id } = c.req.valid('param');
      const { notify, message } = c.req.valid('json');
      if (!project.store.getRun(id)) return c.json({ error: 'not found' }, 404);
      if (notify && !(await destinations(project)).length) return c.json({ error: NO_WEBHOOK_ERROR }, 400);
      const result = await setNotification(project, id, notify, message);
      if (result.ok) return c.json(result.run);
      return result.reason === 'full' ? c.json({ error: result.error }, 400) : c.json({ error: 'not found' }, 404);
    })
    .get('/agent-webhooks', async (c) => {
      const saved = await savedWebhooks(c.get('project'));
      const body: AgentWebhooksResponse = { webhooks: agentWebhooks(saved?.webhooks ?? []) };
      return c.json(body);
    })
    .post('/agent-webhooks/:webhook', paramZodValidator(agentWebhookParamsSchema), jsonZodValidator(sendAgentReportInputSchema), async (c) => {
      const project = c.get('project');
      const { webhook: ref } = c.req.valid('param');
      const saved = await savedWebhooks(project);
      const webhook = saved && agentWebhook(saved.webhooks, ref);
      if (!webhook) return c.json({ error: `no webhook named "${ref}" is open to agents in this project — run \`hsq webhook list\`` }, 404);
      const outcome = await sendAgentReport({
        projectId: saved.id,
        webhook,
        input: c.req.valid('json'),
        store: project.store,
        origin: await resolveOrigin(),
      });
      const body: SendAgentReportResponse = { ...outcome, webhook: { id: webhook.id, name: webhook.name } };
      return c.json(body);
    });
}

export interface ProjectWebhooksRouteDeps {
  onChange(id: string): void;
  home: WebhookProject['home'];
  projects: Pick<ServerPluginContext['projects'], 'resolveId' | 'registryEntry'>;
}

type Resolved = Extract<Awaited<ReturnType<ProjectWebhooksRouteDeps['projects']['resolveId']>>, { error: string }>;
type Refusal<S extends number> = Resolved & { status: S };
type WebhookEdit = { webhooks: StoredWebhook[]; webhook: StoredWebhook } | { error: string; status: 404 | 409 };

const refusal = ({ error, code }: Resolved) => ({ error, ...(code ? { code } : {}) });

async function sendTestDelivery(projectId: string, webhook: StoredWebhook): Promise<TestWebhookResponse> {
  if (productEnv('DRY_RUN') === '1') return { ok: true, dryRun: true };
  const result = await deliverOnce(webhook, {
    event: 'task.test',
    deliveryId: randomUUID(),
    projectId,
    webhook: { id: webhook.id, name: webhook.name },
    occurredAt: new Date().toISOString(),
  });
  return {
    ok: result.ok,
    ...(result.status === undefined ? {} : { status: result.status }),
    ...(result.error === undefined ? {} : { error: result.error }),
  };
}

/** Workspace-scoped routes: the webhooks of any registered project, and test deliveries. */
export function createProjectWebhooksRoutes({ home, projects, onChange }: ProjectWebhooksRouteDeps) {
  const resolveProject = async (raw: string): Promise<{ project: WebhookProject } | Refusal<404 | 409>> => {
    const resolved = await projects.resolveId(raw);
    if ('error' in resolved) return { ...resolved, status: resolved.code ? 409 : 404 };
    const entry = await projects.registryEntry(resolved.id);
    if (!entry) return { error: `unknown project: ${raw}`, status: 404 };
    return { project: { id: entry.id, root: entry.root, home } };
  };

  const editWebhooks = async (raw: string, edit: (webhooks: StoredWebhook[]) => WebhookEdit): Promise<{ body: WebhookResponse } | Refusal<404 | 409 | 500>> => {
    const resolved = await resolveProject(raw);
    if ('error' in resolved) return resolved;
    const { project } = resolved;
    let outcome: WebhookEdit | undefined;
    let written: boolean;
    try {
      written = await changeWebhooks(project, (webhooks) => {
        outcome = edit(webhooks);
        return 'error' in outcome ? undefined : outcome.webhooks;
      });
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err), status: 500 };
    }
    if (outcome && 'error' in outcome) return outcome;
    if (!outcome || !written) return { error: `unknown project: ${raw}`, status: 404 };
    onChange(project.id);
    return { body: { webhook: redactWebhook(outcome.webhook) } };
  };

  return createWorkspaceRoutes()
    .get('/projects/:projectId/webhooks', async (c) => {
      const resolved = await resolveProject(c.req.param('projectId'));
      if ('error' in resolved) return c.json(refusal(resolved), resolved.status);
      const saved = await readWebhooks(resolved.project);
      return c.json({ webhooks: (saved?.webhooks ?? []).map(redactWebhook) });
    })

    .post('/projects/:projectId/webhook/test', async (c) => {
      const resolved = await resolveProject(c.req.param('projectId'));
      if ('error' in resolved) return c.json(refusal(resolved), resolved.status);
      const webhook = taskWebhooks((await readWebhooks(resolved.project))?.webhooks ?? [])[0];
      if (!webhook) return c.json({ error: NO_WEBHOOK_ERROR }, 400);
      return c.json(await sendTestDelivery(resolved.project.id, webhook));
    })

    .post('/projects/:projectId/webhooks', jsonZodValidator(createWebhookInputSchema), async (c) => {
      const input = c.req.valid('json');
      const answer = await editWebhooks(c.req.param('projectId'), (webhooks) => {
        if (webhooks.length >= WEBHOOKS_MAX) return { error: `a project holds at most ${WEBHOOKS_MAX} webhooks`, status: 409 };
        if (nameTaken(webhooks, input.name)) return { error: webhookNameTakenError(input.name), status: 409 };
        const webhook = createdWebhook(webhooks, input);
        return { webhooks: [...webhooks, webhook], webhook };
      });
      return 'error' in answer ? c.json(refusal(answer), answer.status) : c.json(answer.body, 201);
    })

    .patch('/projects/:projectId/webhooks/:webhookId', paramZodValidator(webhookParamsSchema), jsonZodValidator(updateWebhookInputSchema), async (c) => {
      const { projectId, webhookId } = c.req.valid('param');
      const input = c.req.valid('json');
      const answer = await editWebhooks(projectId, (webhooks) => {
        const current = webhooks.find((webhook) => webhook.id === webhookId);
        if (!current) return { error: `unknown webhook: ${webhookId}`, status: 404 };
        if (input.name !== undefined && nameTaken(webhooks, input.name, webhookId)) return { error: webhookNameTakenError(input.name), status: 409 };
        const webhook = editedWebhook(current, input);
        return { webhooks: webhooks.map((entry) => (entry === current ? webhook : entry)), webhook };
      });
      return 'error' in answer ? c.json(refusal(answer), answer.status) : c.json(answer.body);
    })

    .delete('/projects/:projectId/webhooks/:webhookId', paramZodValidator(webhookParamsSchema), async (c) => {
      const { projectId, webhookId } = c.req.valid('param');
      const answer = await editWebhooks(projectId, (webhooks) => {
        const webhook = webhooks.find((entry) => entry.id === webhookId);
        if (!webhook) return { error: `unknown webhook: ${webhookId}`, status: 404 };
        return { webhooks: webhooks.filter((entry) => entry !== webhook), webhook };
      });
      return 'error' in answer ? c.json(refusal(answer), answer.status) : c.json(answer.body);
    })

    .post('/projects/:projectId/webhooks/:webhookId/test', paramZodValidator(webhookParamsSchema), async (c) => {
      const { projectId, webhookId } = c.req.valid('param');
      const resolved = await resolveProject(projectId);
      if ('error' in resolved) return c.json(refusal(resolved), resolved.status);
      const webhook = (await readWebhooks(resolved.project))?.webhooks.find((candidate) => candidate.id === webhookId);
      if (!webhook) return c.json({ error: `unknown webhook: ${webhookId}` }, 404);
      return c.json(await sendTestDelivery(resolved.project.id, webhook));
    });
}
