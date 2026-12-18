import type { WireExact } from './contract-parity-wire.testkit.ts';
import type { InferRequestType, InferResponseType } from 'hono/client';
import { hc } from 'hono/client';
import type { ExtractSchema } from 'hono/types';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { WebhooksAppType } from '@open-mercato/cezar-api-client';
import type {
  agentWebhooksResponseSchema,
  projectWebhookSchema,
  projectWebhookResponseSchema,
  sendAgentReportResponseSchema,
  testProjectWebhookResponseSchema,
  updateProjectResponseSchema,
} from '@open-mercato/cezar-contract';
import type { AppType } from './app-type.ts';
import type { createAgentWebhooksRoutes, createProjectWebhooksRoutes } from '../features/webhooks/routes.ts';

/**
 * Webhook routes live outside `AppType` RPC inference (`hearsay-tools/squawk#4569`), and the
 * cockpit composes `AppType | AutomationsAppType | ReportsAppType | WebhooksAppType` via
 * `packages/api-client/src/webhooks-routes.ts`.
 *
 * This guard checks BOTH sides bidirectionally so neither the contract schemas nor the real Hono
 * handlers can drift from `WebhooksAppType`:
 *   1. `WebhooksAppType` composed with `AppType` matches `@open-mercato/cezar-contract` schemas;
 *   2. `WebhooksAppType` matches the real Hono sub-apps returned by `createAgentWebhooksRoutes`
 *      and `createProjectWebhooksRoutes` on every response AND request input;
 *   3. `AppType` itself contains none of the eight webhook routes.
 *
 * Compile-time; `npm run typecheck` enforces it. The `it()` keeps the file visible as a test.
 */
describe('src/contract webhook schemas match WebhooksAppType and the real handlers', () => {
  const client = hc<AppType | WebhooksAppType>('http://127.0.0.1');
  const agentHandler = hc<ReturnType<typeof createAgentWebhooksRoutes>>('http://127.0.0.1');
  const projectHandler = hc<ReturnType<typeof createProjectWebhooksRoutes>>('http://127.0.0.1');

  /** `true` only when the two types are assignable BOTH ways. */
  type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : 'route-is-wider') : 'schema-is-wider';
  type Exact<Schema, Route> = Mutual<Schema, Route>;
  type Assert<T extends true> = T;

  // ---- AppType carries no webhook routes ---------------------------------------------------
  type CorePaths = keyof ExtractSchema<AppType>;
  type Notify = (typeof client.api.v1.runs)[':id']['notify']['$post'];
  type ScopedNotify = (typeof client.api.v1.p)[':projectId']['runs'][':id']['notify']['$post'];
  type HandlerNotify = (typeof agentHandler.runs)[':id']['notify']['$post'];
  type _Notify = [
    Assert<Exact<InferRequestType<Notify>, InferRequestType<HandlerNotify>>>,
    Assert<WireExact<InferResponseType<Notify, 200>, InferResponseType<HandlerNotify, 200>>>,
    Assert<Exact<InferResponseType<Notify, 200>, InferResponseType<ScopedNotify, 200>>>,
  ];
  type _NoWebhooksInCore = [
    Assert<'/api/v1/runs/:id/notify' extends CorePaths ? false : true>,
    Assert<'/api/v1/p/:projectId/runs/:id/notify' extends CorePaths ? false : true>,
    Assert<'/api/v1/agent-webhooks' extends CorePaths ? false : true>,
    Assert<'/api/v1/p/:projectId/agent-webhooks' extends CorePaths ? false : true>,
    Assert<'/api/v1/agent-webhooks/:webhook' extends CorePaths ? false : true>,
    Assert<'/api/v1/p/:projectId/agent-webhooks/:webhook' extends CorePaths ? false : true>,
    Assert<'/api/v1/projects/:projectId/webhook/test' extends CorePaths ? false : true>,
    Assert<'/api/v1/projects/:projectId/webhooks' extends CorePaths ? false : true>,
    Assert<'/api/v1/projects/:projectId/webhooks/:webhookId' extends CorePaths ? false : true>,
    Assert<'/api/v1/projects/:projectId/webhooks/:webhookId/test' extends CorePaths ? false : true>,
  ];

  // ---- Composed client responses -----------------------------------------------------------
  type AgentWebhooks200 = InferResponseType<(typeof client.api.v1)['agent-webhooks']['$get'], 200>;
  type SendAgentReport200 = InferResponseType<(typeof client.api.v1)['agent-webhooks'][':webhook']['$post'], 200>;
  type LegacyTestWebhook200 = InferResponseType<(typeof client.api.v1.projects)[':projectId']['webhook']['test']['$post'], 200>;
  type ListWebhooks200 = InferResponseType<(typeof client.api.v1.projects)[':projectId']['webhooks']['$get'], 200>;
  type CreateWebhook201 = InferResponseType<(typeof client.api.v1.projects)[':projectId']['webhooks']['$post'], 201>;
  type UpdateWebhook200 = InferResponseType<(typeof client.api.v1.projects)[':projectId']['webhooks'][':webhookId']['$patch'], 200>;
  type RemoveWebhook200 = InferResponseType<(typeof client.api.v1.projects)[':projectId']['webhooks'][':webhookId']['$delete'], 200>;
  type TestWebhook200 = InferResponseType<(typeof client.api.v1.projects)[':projectId']['webhooks'][':webhookId']['test']['$post'], 200>;

  // ---- Real handler inferred responses -----------------------------------------------------
  type HandlerAgentWebhooks200 = InferResponseType<(typeof agentHandler)['agent-webhooks']['$get'], 200>;
  type HandlerSendAgentReport200 = InferResponseType<(typeof agentHandler)['agent-webhooks'][':webhook']['$post'], 200>;
  type HandlerLegacyTestWebhook200 = InferResponseType<(typeof projectHandler.projects)[':projectId']['webhook']['test']['$post'], 200>;
  type HandlerListWebhooks200 = InferResponseType<(typeof projectHandler.projects)[':projectId']['webhooks']['$get'], 200>;
  type HandlerCreateWebhook201 = InferResponseType<(typeof projectHandler.projects)[':projectId']['webhooks']['$post'], 201>;
  type HandlerUpdateWebhook200 = InferResponseType<(typeof projectHandler.projects)[':projectId']['webhooks'][':webhookId']['$patch'], 200>;
  type HandlerRemoveWebhook200 = InferResponseType<(typeof projectHandler.projects)[':projectId']['webhooks'][':webhookId']['$delete'], 200>;
  type HandlerTestWebhook200 = InferResponseType<(typeof projectHandler.projects)[':projectId']['webhooks'][':webhookId']['test']['$post'], 200>;

  // ---- 1. Contract schemas <-> WebhooksAppType ---------------------------------------------
  type _ContractChecks = [
    Assert<Exact<z.infer<typeof agentWebhooksResponseSchema>, AgentWebhooks200>>,
    Assert<Exact<z.infer<typeof sendAgentReportResponseSchema>, SendAgentReport200>>,
    Assert<Exact<z.infer<typeof testProjectWebhookResponseSchema>, LegacyTestWebhook200>>,
    Assert<Exact<{ webhooks: z.infer<typeof projectWebhookSchema>[] }, ListWebhooks200>>,
    Assert<Exact<z.infer<typeof projectWebhookResponseSchema>, CreateWebhook201>>,
    Assert<Exact<z.infer<typeof projectWebhookResponseSchema>, UpdateWebhook200>>,
    Assert<WireExact<z.infer<typeof updateProjectResponseSchema>, RemoveWebhook200>>,
    Assert<Exact<z.infer<typeof testProjectWebhookResponseSchema>, TestWebhook200>>,
  ];

  // ---- 2. Real handlers <-> WebhooksAppType (outputs + inputs) -----------------------------
  type _HandlerOutputChecks = [
    Assert<Exact<AgentWebhooks200, HandlerAgentWebhooks200>>,
    Assert<Exact<SendAgentReport200, HandlerSendAgentReport200>>,
    Assert<Exact<LegacyTestWebhook200, HandlerLegacyTestWebhook200>>,
    Assert<Exact<ListWebhooks200, HandlerListWebhooks200>>,
    Assert<Exact<CreateWebhook201, HandlerCreateWebhook201>>,
    Assert<Exact<UpdateWebhook200, HandlerUpdateWebhook200>>,
    Assert<WireExact<RemoveWebhook200, HandlerRemoveWebhook200>>,
    Assert<Exact<TestWebhook200, HandlerTestWebhook200>>,
  ];

  type _HandlerInputChecks = [
    Assert<Exact<InferRequestType<(typeof client.api.v1)['agent-webhooks']['$get']>, InferRequestType<(typeof agentHandler)['agent-webhooks']['$get']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1)['agent-webhooks'][':webhook']['$post']>, InferRequestType<(typeof agentHandler)['agent-webhooks'][':webhook']['$post']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.projects)[':projectId']['webhook']['test']['$post']>, InferRequestType<(typeof projectHandler.projects)[':projectId']['webhook']['test']['$post']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.projects)[':projectId']['webhooks']['$get']>, InferRequestType<(typeof projectHandler.projects)[':projectId']['webhooks']['$get']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.projects)[':projectId']['webhooks']['$post']>, InferRequestType<(typeof projectHandler.projects)[':projectId']['webhooks']['$post']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.projects)[':projectId']['webhooks'][':webhookId']['$patch']>, InferRequestType<(typeof projectHandler.projects)[':projectId']['webhooks'][':webhookId']['$patch']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.projects)[':projectId']['webhooks'][':webhookId']['$delete']>, InferRequestType<(typeof projectHandler.projects)[':projectId']['webhooks'][':webhookId']['$delete']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.projects)[':projectId']['webhooks'][':webhookId']['test']['$post']>, InferRequestType<(typeof projectHandler.projects)[':projectId']['webhooks'][':webhookId']['test']['$post']>>>,
  ];

  // ---- 3. Scoped `/api/v1/p/:projectId` spelling carries `projectId` -----------------------
  type _ScopedChecks = [
    Assert<Exact<AgentWebhooks200, InferResponseType<(typeof client.api.v1.p)[':projectId']['agent-webhooks']['$get'], 200>>>,
    Assert<Exact<SendAgentReport200, InferResponseType<(typeof client.api.v1.p)[':projectId']['agent-webhooks'][':webhook']['$post'], 200>>>,
    Assert<Exact<string, InferRequestType<(typeof client.api.v1.p)[':projectId']['agent-webhooks']['$get']>['param']['projectId']>>,
    Assert<Exact<string, InferRequestType<(typeof client.api.v1.p)[':projectId']['agent-webhooks'][':webhook']['$post']>['param']['projectId']>>,
  ];

  it('is enforced by tsc, not at runtime', () => {
    const wider: Mutual<{ a: string }, { a: string; b: number }> = 'schema-is-wider';
    const narrower: Mutual<{ a: string; b: number }, { a: string }> = 'route-is-wider';
    expect([wider, narrower]).toEqual(['schema-is-wider', 'route-is-wider']);
  });
});
