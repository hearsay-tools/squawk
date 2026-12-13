/**
 * Type-only Hono route schema for the bundled Activity feature (hearsay-tools/squawk#5313).
 *
 * Composed into the cockpit typed client via
 * `createSquawkClient<AppType | ActivityAppType | AutomationsAppType | ReportsAppType | WebhooksAppType>()`
 * so the Activity route lives outside the server's `AppType` RPC chain while keeping compile-time
 * checking against `@open-mercato/cezar-contract`. Bidirectional parity against the real Hono
 * handler is enforced in `packages/cezar/src/server/contract-parity.activity.test.ts`.
 */
import type { Hono } from 'hono';
import type { BlankEnv } from 'hono/types';
import type { ErrorEndpoint, JsonEndpoint } from './route-types.ts';
import type { ActivityQuery, ActivitySnapshot } from '@open-mercato/cezar-contract/activity';

type ActivityInput = { query: ActivityQuery };

/** Workspace-scoped: never under `/api/v1/p/:projectId`. */
export type ActivityRoutesSchema = {
  '/api/v1/workspace/activity': {
    $get:
      | JsonEndpoint<ActivityInput, ActivitySnapshot, 200>
      | JsonEndpoint<ActivityInput, { error: string; code?: string | undefined }, 404 | 409 | 503>
      | ErrorEndpoint<ActivityInput, 400>;
  };
};

export type ActivityAppType = Hono<BlankEnv, ActivityRoutesSchema, '/'>;
