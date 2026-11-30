/**
 * Type-only Hono route schema for the bundled reports feature (hearsay-tools/squawk#4568).
 *
 * Composed into the cockpit typed client via
 * `createSquawkClient<AppType | AutomationsAppType | ReportsAppType>()` so reports routes live
 * outside the server's `AppType` RPC chain while keeping compile-time checking against
 * `@open-mercato/cezar-contract`. Bidirectional parity against the real Hono handlers is enforced
 * in `packages/cezar/src/server/contract-parity.reports.test.ts`.
 */
import type { Hono } from 'hono';
import type { BlankEnv } from 'hono/types';
import type { ErrorEndpoint, JsonEndpoint, ScopeProjectRoutes } from './route-types.ts';
import type { ReportsQuery, ReportsResponse, ReportsState } from '@open-mercato/cezar-contract/reports';

type ReportsProjectSchema = {
  '/reports/state': {
    $get:
      | JsonEndpoint<{}, ReportsState, 200>
      | ErrorEndpoint<{}, 409>;
  };
  '/reports': {
    $get:
      | JsonEndpoint<{ query: ReportsQuery }, ReportsResponse, 200>
      | ErrorEndpoint<{ query: ReportsQuery }, 400 | 409>;
  };
};

export type ReportsRoutesSchema = ScopeProjectRoutes<ReportsProjectSchema>;

export type ReportsAppType = Hono<BlankEnv, ReportsRoutesSchema, '/'>;
