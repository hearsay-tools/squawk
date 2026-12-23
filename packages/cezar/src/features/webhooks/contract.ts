import { z } from '@hearsay-tools/squawk/plugin';
import { TASK_STATES, type TaskState } from '@hearsay-tools/squawk/plugin/contract/attention-constants';
import {
  AGENT_REPORT_MESSAGE_MAX_LENGTH,
  AGENT_REPORT_TITLE_MAX_LENGTH,
  HANDOFF_MESSAGE_MAX_LENGTH,
  WEBHOOK_DESCRIPTION_MAX_LENGTH,
  WEBHOOK_ID_PATTERN,
  WEBHOOK_NAME_MAX_LENGTH,
  WEBHOOK_TOKEN_MAX_LENGTH,
  WEBHOOK_URL_MAX_LENGTH,
  WEBHOOKS_MAX,
} from './constants.ts';

/**
 * A webhook can send a delivery for every task state. A change that gives a wait kind its own state
 * adds that state to every stored list that holds `waiting-other`.
 */
const triggerSchema = z.enum(TASK_STATES);

/**
 * One webhook as it leaves the server. The token is write-only: the answer says only whether one is
 * set. `tasks` turns task notifications on: tasks with the option on POST here when they enter a
 * state in `triggers` (absent means `DEFAULT_WEBHOOK_TRIGGERS`, `[]` none). `agent` lets agents in
 * the project send reports here.
 */
const webhookSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  url: z.string(),
  tokenSet: z.boolean(),
  tasks: z.boolean(),
  triggers: z.array(triggerSchema).optional(),
  agent: z.boolean(),
});
export type Webhook = z.infer<typeof webhookSchema>;

/** An `http(s)` URL. Anything else (`file:`, `javascript:`) is refused before it is stored. */
const urlSchema = z
  .string()
  .trim()
  .max(WEBHOOK_URL_MAX_LENGTH)
  .pipe(z.url({ protocol: /^https?$/, error: 'webhook url must be an http(s) URL' }))
  // Node's `fetch` refuses a URL carrying userinfo before it sends anything, so a webhook saved
  // with one could never deliver. The Bearer token is the credential.
  .refine((value) => !/^https?:\/\/[^/?#]*@/i.test(value), 'webhook url must not contain credentials; put the secret in the token');

const triggersInputSchema = z
  .array(triggerSchema)
  .refine((values) => new Set(values).size === values.length, 'webhook triggers must not repeat');
const nameSchema = z.string().trim().min(1, 'webhook name is required').max(WEBHOOK_NAME_MAX_LENGTH);
const descriptionSchema = z.string().trim().max(WEBHOOK_DESCRIPTION_MAX_LENGTH);
const tokenSchema = z.string().trim().max(WEBHOOK_TOKEN_MAX_LENGTH);

/** `POST /projects/:projectId/webhooks`. `tasks` and `agent` default to off; an omitted `triggers`
 *  stores none, which means the default selection. */
export const createWebhookInputSchema = z.object({
  name: nameSchema,
  description: descriptionSchema.optional(),
  url: urlSchema,
  token: tokenSchema.optional(),
  tasks: z.boolean().optional(),
  triggers: triggersInputSchema.optional(),
  agent: z.boolean().optional(),
});
export type CreateWebhookInput = z.infer<typeof createWebhookInputSchema>;

/** `PATCH /projects/:projectId/webhooks/:webhookId`: each key applies only when named. An omitted
 *  `token` keeps the stored one and `''` clears it; `''` clears the description too. */
export const updateWebhookInputSchema = z
  .object({
    name: nameSchema.optional(),
    description: descriptionSchema.optional(),
    url: urlSchema.optional(),
    token: tokenSchema.optional(),
    tasks: z.boolean().optional(),
    triggers: triggersInputSchema.optional(),
    agent: z.boolean().optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), 'specify at least one webhook field');
export type UpdateWebhookInput = z.infer<typeof updateWebhookInputSchema>;

export const webhookParamsSchema = z.object({
  projectId: z.string(),
  webhookId: z.string().regex(WEBHOOK_ID_PATTERN, 'unknown webhook'),
});

/** The create, edit and delete answer: the webhook the request touched. */
export interface WebhookResponse { webhook: Webhook }

/** One webhook an agent may send reports to: what it is for, never where it points. */
const agentWebhookSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
});
export type AgentWebhook = z.infer<typeof agentWebhookSchema>;

/** `GET /agent-webhooks`: the webhooks exposed to agents. */
export const agentWebhooksResponseSchema = z.object({ webhooks: z.array(agentWebhookSchema) });
export type AgentWebhooksResponse = z.infer<typeof agentWebhooksResponseSchema>;

export const agentWebhookParamsSchema = z.object({
  /** The webhook's id, or its name (case-insensitive). */
  webhook: z.string().min(1).max(WEBHOOK_NAME_MAX_LENGTH),
});

/** `POST /agent-webhooks/:webhook`: one `agent.report` delivery. `message` is Markdown; `data` is
 *  any JSON object the receiving service understands. */
export const sendAgentReportInputSchema = z.object({
  runId: z.string().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(AGENT_REPORT_TITLE_MAX_LENGTH).optional(),
  message: z.string().trim().min(1, 'message is required').max(AGENT_REPORT_MESSAGE_MAX_LENGTH),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type SendAgentReportInput = z.infer<typeof sendAgentReportInputSchema>;

export const sendAgentReportResponseSchema = z.object({
  ok: z.boolean(),
  webhook: agentWebhookSchema.pick({ id: true, name: true }),
  deliveryId: z.string(),
  attempts: z.number(),
  status: z.number().optional(),
  error: z.string().optional(),
  dryRun: z.boolean().optional(),
});
export type SendAgentReportResponse = z.infer<typeof sendAgentReportResponseSchema>;

/** One `task.test` delivery, sent now. `status` is the endpoint's HTTP status. */
export interface TestWebhookResponse {
  ok: boolean;
  status?: number;
  error?: string;
  dryRun?: boolean;
}

/** `POST /runs/:id/notify`: turn deliveries on or off for one task, in any state. `message` is the
 *  hand-off note: it goes to the webhook only, never into the agent session. */
export const notifyInputSchema = z.object({
  notify: z.boolean(),
  message: z.string().trim().max(HANDOFF_MESSAGE_MAX_LENGTH).optional().transform((text) => (text ? text : undefined)),
});

const isTrigger = (value: unknown): value is TaskState => (TASK_STATES as readonly unknown[]).includes(value);

/** Absent means the default selection; `[]` stays `[]`. An unknown value (a newer version's state)
 *  is dropped on its own and the rest of the list kept, so one value never resets the selection. */
const storedTriggersSchema = z
  .array(z.unknown())
  .transform((values) => [...new Set(values.filter(isTrigger))])
  .optional()
  .catch(undefined);

const storedTokenSchema = z.string().max(WEBHOOK_TOKEN_MAX_LENGTH).optional().catch(undefined);

/** The single task webhook a project stored before it could have several. */
export const storedSingleWebhookSchema = z
  .object({ url: urlSchema, token: storedTokenSchema, triggers: storedTriggersSchema })
  .passthrough();

/** Bounds mirror the create and edit bodies, so a value they accept is never read as damaged. */
const storedWebhookSchema = z
  .object({
    id: z.string().regex(WEBHOOK_ID_PATTERN),
    name: nameSchema,
    description: z.string().max(WEBHOOK_DESCRIPTION_MAX_LENGTH).optional().catch(undefined),
    url: urlSchema,
    token: storedTokenSchema,
    tasks: z.boolean().catch(false),
    triggers: storedTriggersSchema,
    agent: z.boolean().catch(false),
  })
  .passthrough();
export type StoredWebhook = z.infer<typeof storedWebhookSchema>;

/** Every entry that parses, at most `WEBHOOKS_MAX`, and the first of a repeated id. */
export function salvagedWebhooks(values: readonly unknown[]): StoredWebhook[] {
  const kept: StoredWebhook[] = [];
  for (const value of values) {
    const parsed = storedWebhookSchema.safeParse(value);
    if (!parsed.success || kept.some((entry) => entry.id === parsed.data.id)) continue;
    kept.push(parsed.data);
    if (kept.length === WEBHOOKS_MAX) break;
  }
  return kept;
}
