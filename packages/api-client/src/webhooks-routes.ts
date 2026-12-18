/**
 * Type-only Hono route schema for the bundled webhooks feature (hearsay-tools/squawk#4569).
 *
 * Composed into the cockpit typed client via
 * `createSquawkClient<AppType | AutomationsAppType | ReportsAppType | WebhooksAppType>()` so
 * webhook routes live outside the server's `AppType` RPC chain while keeping compile-time
 * checking against `@open-mercato/cezar-contract`. Bidirectional parity against the real Hono
 * handlers is enforced in `packages/cezar/src/server/contract-parity.webhooks.test.ts`.
 */
import type { NotifyRunInput } from '@open-mercato/cezar-contract/run-requests';
import type { RunRecord } from '@open-mercato/cezar-contract/runs';
import type { JSONParsed } from 'hono/utils/types';
import type { Hono } from 'hono';
import type { BlankEnv } from 'hono/types';
import type { ErrorEndpoint, JsonEndpoint, ScopeProjectRoutes } from './route-types.ts';
import type {
  AgentWebhooksResponse,
  CreateProjectWebhookInput,
  ProjectWebhook,
  ProjectWebhookResponse,
  SendAgentReportInput,
  SendAgentReportResponse,
  TestProjectWebhookResponse,
  UpdateProjectResponse,
  UpdateProjectWebhookInput,
} from '@open-mercato/cezar-contract/projects';

type AgentWebhookParam = { param: { webhook: string } };
type ProjectIdParam = { param: { projectId: string } };
type ProjectWebhookParam = { param: { projectId: string; webhookId: string } };

type NotifyInput = { param: { id: string }; json: NotifyRunInput };
type WebhooksProjectSchema = {
  '/runs/:id/notify': {
    $post: JsonEndpoint<NotifyInput, JSONParsed<RunRecord>> | ErrorEndpoint<NotifyInput, 400 | 404>;
  };
  '/agent-webhooks': {
    $get: JsonEndpoint<{}, AgentWebhooksResponse, 200>;
  };
  '/agent-webhooks/:webhook': {
    $post:
      | JsonEndpoint<AgentWebhookParam & { json: SendAgentReportInput }, SendAgentReportResponse, 200>
      | ErrorEndpoint<AgentWebhookParam & { json: SendAgentReportInput }, 400 | 404>;
  };
};

type WebhooksWorkspaceSchema = {
  '/api/v1/projects/:projectId/webhook/test': {
    $post:
      | JsonEndpoint<ProjectIdParam, TestProjectWebhookResponse, 200>
      | ErrorEndpoint<ProjectIdParam, 400 | 404 | 409>;
  };
  '/api/v1/projects/:projectId/webhooks': {
    $get: JsonEndpoint<ProjectIdParam, { webhooks: ProjectWebhook[] }, 200> | ErrorEndpoint<ProjectIdParam, 404 | 409>;
    $post:
      | JsonEndpoint<ProjectIdParam & { json: CreateProjectWebhookInput }, ProjectWebhookResponse, 201>
      | ErrorEndpoint<ProjectIdParam & { json: CreateProjectWebhookInput }, 400 | 404 | 409 | 500>;
  };
  '/api/v1/projects/:projectId/webhooks/:webhookId': {
    $patch:
      | JsonEndpoint<ProjectWebhookParam & { json: UpdateProjectWebhookInput }, ProjectWebhookResponse, 200>
      | ErrorEndpoint<ProjectWebhookParam & { json: UpdateProjectWebhookInput }, 400 | 404 | 409 | 500>;
    $delete:
      | JsonEndpoint<ProjectWebhookParam, UpdateProjectResponse, 200>
      | ErrorEndpoint<ProjectWebhookParam, 400 | 404 | 409 | 500>;
  };
  '/api/v1/projects/:projectId/webhooks/:webhookId/test': {
    $post:
      | JsonEndpoint<ProjectWebhookParam, TestProjectWebhookResponse, 200>
      | ErrorEndpoint<ProjectWebhookParam, 400 | 404 | 409>;
  };
};

export type WebhooksRoutesSchema = ScopeProjectRoutes<WebhooksProjectSchema> & WebhooksWorkspaceSchema;

export type WebhooksAppType = Hono<BlankEnv, WebhooksRoutesSchema, '/'>;
