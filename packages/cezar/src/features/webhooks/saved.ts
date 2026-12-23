import { randomBytes } from 'node:crypto';
import type { ServerProjectHandle } from '@hearsay-tools/squawk/plugin';
import { projectPluginData } from '@hearsay-tools/squawk/plugin/feature';
import {
  salvagedWebhooks,
  storedSingleWebhookSchema,
  type AgentWebhook,
  type CreateWebhookInput,
  type StoredWebhook,
  type UpdateWebhookInput,
  type Webhook,
} from './contract.ts';

/**
 * A project's webhooks, saved as the keys `webhooks` and `webhook` of its entry in the user's
 * workspace config. `webhook` is the single task webhook of an earlier version. It reads as one
 * webhook named "Task webhook", with task notifications on and closed to agents. The first change
 * stores the list and removes the old key, so the two never disagree.
 */

export type WebhookProject = Pick<ServerProjectHandle, 'id' | 'root' | 'home'>;

const SINGLE_WEBHOOK = { id: 'task-webhook', name: 'Task webhook' } as const;

const savedKeys = (project: WebhookProject) => projectPluginData(project, ['webhooks', 'webhook']);

/** A saved list replaces the single key, also when no entry of it can be read. */
export function webhooksFrom(values: { webhooks?: unknown; webhook?: unknown }): StoredWebhook[] {
  if (Array.isArray(values.webhooks)) return salvagedWebhooks(values.webhooks);
  const single = storedSingleWebhookSchema.safeParse(values.webhook);
  if (!single.success) return [];
  const { url, token, triggers } = single.data;
  return [{
    ...SINGLE_WEBHOOK, url, ...(token ? { token } : {}), tasks: true, ...(triggers === undefined ? {} : { triggers }), agent: false,
  }];
}

/** The project's registry id and its webhooks, read now. Undefined when it is not registered. */
export async function readWebhooks(project: WebhookProject): Promise<{ id: string; webhooks: StoredWebhook[] } | undefined> {
  const saved = await savedKeys(project).read();
  return saved && { id: saved.projectId, webhooks: webhooksFrom(saved.values) };
}

/** Changes the list in one write. `change` returns undefined to write nothing; an empty list
 *  removes both keys. Answers whether it wrote. */
export async function changeWebhooks(project: WebhookProject, change: (webhooks: StoredWebhook[]) => StoredWebhook[] | undefined): Promise<boolean> {
  const saved = await savedKeys(project).update((values) => {
    const next = change(webhooksFrom(values));
    return next && (next.length ? { webhooks: next } : {});
  });
  return saved !== undefined;
}

/** The webhooks that receive the deliveries of tasks with the option on, in saved order. */
export const taskWebhooks = (webhooks: readonly StoredWebhook[]) => webhooks.filter((webhook) => webhook.tasks);

/** Where a task's deliveries go. None when the config cannot be read. */
export async function destinations(project: WebhookProject): Promise<StoredWebhook[]> {
  const saved = await readWebhooks(project).catch(() => undefined);
  return taskWebhooks(saved?.webhooks ?? []);
}

export const WEBHOOKS_LOCATION = 'Settings → General → Webhooks';
export const NO_WEBHOOK_ERROR =
  `this project has no task webhook — add a webhook with Task notifications on in ${WEBHOOKS_LOCATION}, or start without notify`;

/** Names are unique per project, ignoring case, so an agent can address a webhook by name. */
export function nameTaken(webhooks: readonly StoredWebhook[], name: string, exceptId?: string): boolean {
  const folded = name.trim().toLocaleLowerCase();
  return webhooks.some((webhook) => webhook.id !== exceptId && webhook.name.toLocaleLowerCase() === folded);
}

/** The webhook an agent names, by id or by name (case-insensitive), when it is exposed to agents.
 *  A webhook closed to agents resolves to nothing, exactly like an unknown one. */
export function agentWebhook(webhooks: readonly StoredWebhook[], ref: string): StoredWebhook | undefined {
  const exposed = webhooks.filter((webhook) => webhook.agent);
  const folded = ref.trim().toLocaleLowerCase();
  return exposed.find((webhook) => webhook.id === ref) ?? exposed.find((webhook) => webhook.name.toLocaleLowerCase() === folded);
}

/** What an agent may know about the webhooks exposed to it: never the URL or the token. */
export function agentWebhooks(webhooks: readonly StoredWebhook[]): AgentWebhook[] {
  return webhooks
    .filter((webhook) => webhook.agent)
    .map(({ id, name, description }) => ({ id, name, ...(description ? { description } : {}) }));
}

/** One webhook as it leaves the server: the token is swapped for `tokenSet`. */
export function redactWebhook(webhook: StoredWebhook): Webhook {
  return {
    id: webhook.id,
    name: webhook.name,
    ...(webhook.description ? { description: webhook.description } : {}),
    url: webhook.url,
    tokenSet: Boolean(webhook.token),
    tasks: webhook.tasks,
    ...(webhook.triggers === undefined ? {} : { triggers: webhook.triggers }),
    agent: webhook.agent,
  };
}

function newWebhookId(existing: readonly StoredWebhook[]): string {
  for (;;) {
    const id = randomBytes(4).toString('hex');
    if (!existing.some((webhook) => webhook.id === id)) return id;
  }
}

/** A webhook built from a create body. An omitted `tasks` or `agent` is off. */
export function createdWebhook(existing: readonly StoredWebhook[], input: CreateWebhookInput): StoredWebhook {
  return {
    id: newWebhookId(existing),
    name: input.name,
    ...(input.description ? { description: input.description } : {}),
    url: input.url,
    ...(input.token ? { token: input.token } : {}),
    tasks: input.tasks ?? false,
    ...(input.triggers === undefined ? {} : { triggers: input.triggers }),
    agent: input.agent ?? false,
  };
}

/** Apply an edit body: each key only when named. The token is write-only, so an omitted token
 *  keeps the stored one and `''` clears it; `''` clears the description the same way. */
export function editedWebhook(current: StoredWebhook, input: UpdateWebhookInput): StoredWebhook {
  const next: StoredWebhook = { ...current };
  if (input.name !== undefined) next.name = input.name;
  if (input.description !== undefined) {
    if (input.description) next.description = input.description;
    else delete next.description;
  }
  if (input.url !== undefined) next.url = input.url;
  if (input.token !== undefined) {
    if (input.token) next.token = input.token;
    else delete next.token;
  }
  if (input.tasks !== undefined) next.tasks = input.tasks;
  if (input.triggers !== undefined) next.triggers = input.triggers;
  if (input.agent !== undefined) next.agent = input.agent;
  return next;
}
