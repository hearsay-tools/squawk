import { createSessionRoutes, type SessionRouteContext } from '@hearsay-tools/squawk/plugin/feature';
import { z } from '@hearsay-tools/squawk/plugin';
import {
  conversationCancelRequestSchema,
  conversationInspectRequestSchema,
  conversationSendRequestSchema,
  inboxReceiptRequestSchema,
  requestWaitRequestSchema,
} from '@hearsay-tools/squawk/plugin/contract/conversations';
import {
  peerWaitRequestSchema,
  workerCancelWaitRequestSchema,
  workerEmptyRequestSchema,
} from '@hearsay-tools/squawk/plugin/contract/delegation';
import { discoveryRequestSchema } from '@hearsay-tools/squawk/plugin/contract/discovery';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import type { SessionRouteDefinition, SessionRouteHost } from '../../core/session-route-registry.ts';
import { ConversationsService } from './service.ts';

export const CONVERSATIONS_ROUTE_PREFIX = '/api/v1/conversations';

async function readJson<S extends z.ZodType>(c: SessionRouteContext, schema: S): Promise<z.output<S>> {
  if (Object.keys(c.req.query()).length > 0) {
    throw new DelegationPolicyError('invalid_input', 'Invalid conversation query');
  }
  let raw: unknown;
  try { raw = await c.req.json(); }
  catch { throw new DelegationPolicyError('invalid_input', 'Invalid conversation input'); }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new DelegationPolicyError('invalid_input', 'Invalid conversation input');
  return parsed.data;
}

const waitPayloadSchema = z.union([requestWaitRequestSchema, peerWaitRequestSchema]);

/** Build the `/api/v1/conversations/*` Hono router mounted on `CoreSessionController`. */
export function createConversationsRoutes(service: ConversationsService) {
  return createSessionRoutes()
    .post('/send', async c => c.json(await service.send(c.get('caller'), await readJson(c, conversationSendRequestSchema)), 200))
    .post('/follow-up', async c => c.json(await service.followUp(c.get('caller'), await readJson(c, conversationSendRequestSchema)), 200))
    .post('/reply', async c => c.json(await service.reply(c.get('caller'), await readJson(c, conversationSendRequestSchema)), 200))
    .post('/conversation', async c => c.json(await service.conversation(c.get('caller'), await readJson(c, conversationInspectRequestSchema)), 200))
    .post('/inbox', async c => {
      await readJson(c, workerEmptyRequestSchema);
      return c.json(await service.inbox(c.get('caller')), 200);
    })
    .post('/inbox/ack', async c => c.json(await service.ackInbox(c.get('caller'), await readJson(c, inboxReceiptRequestSchema)), 200))
    .post('/inbox/release', async c => c.json(await service.releaseInbox(c.get('caller'), await readJson(c, inboxReceiptRequestSchema)), 200))
    .post('/cancel-request', async c => c.json(await service.cancelRequest(c.get('caller'), await readJson(c, conversationCancelRequestSchema)), 200))
    .post('/wait', async c => {
      const value = await readJson(c, waitPayloadSchema);
      const result = 'peerIds' in value
        ? await service.waitPeers(c.get('caller'), value)
        : await service.waitRequests(c.get('caller'), value);
      return c.json(result, 200);
    })
    .post('/cancel-wait', async c => c.json(await service.cancelWait(c.get('caller'), await readJson(c, workerCancelWaitRequestSchema)), 200))
    .post('/tasks', async c => {
      const parsed = await readJson(c, discoveryRequestSchema);
      if (parsed.kind !== 'tasks') throw new DelegationPolicyError('invalid_input', 'Expected tasks discovery');
      return c.json(await service.discoverTasks(c.get('caller'), {
        ...(parsed.all === undefined ? {} : { all: parsed.all }),
        ...(parsed.offset === undefined ? {} : { offset: parsed.offset }),
      }), 200);
    });
}

/** Session route definition registered by `features/conversations/index.ts`. */
export const conversationsSessionRoute: SessionRouteDefinition = {
  id: 'conversations:routes',
  prefix: CONVERSATIONS_ROUTE_PREFIX,
  createRoutes(host: SessionRouteHost) {
    return createConversationsRoutes(new ConversationsService(host));
  },
};
