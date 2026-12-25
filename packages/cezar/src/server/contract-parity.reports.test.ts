import type { InferRequestType, InferResponseType } from 'hono/client';
import { createSquawkClient } from '@open-mercato/cezar-api-client/client';
import type { ExtractSchema } from 'hono/types';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { ReportsAppType } from '@open-mercato/cezar-api-client';
import type { reportsResponseSchema, reportsStateSchema } from '@open-mercato/cezar-contract/reports';
import type { AppType } from './app-type.ts';
import type { createReportsRoutes } from '../../../../plugins/reports/src/routes.ts';

/**
 * Reports routes live outside `AppType` RPC inference (`hearsay-tools/squawk#4568`), and the
 * cockpit composes `AppType | AutomationsAppType | ReportsAppType` via
 * `packages/api-client/src/reports-routes.ts`.
 *
 * This guard checks BOTH sides bidirectionally so neither the contract schemas nor the real Hono
 * handlers can drift from `ReportsAppType`:
 *   1. `ReportsAppType` composed with `AppType` matches `@open-mercato/cezar-contract/reports` schemas;
 *   2. `ReportsAppType` matches the real Hono sub-app returned by `createReportsRoutes` on every
 *      response AND request input;
 *   3. `AppType` itself contains no `/api/v1/reports` or `/api/v1/reports/state` route.
 *
 * Compile-time; `npm run typecheck` enforces it. The `it()` keeps the file visible as a test.
 */
describe('src/contract report schemas match ReportsAppType and the real handlers', () => {
  const client = createSquawkClient<AppType | ReportsAppType>({ baseUrl: 'http://127.0.0.1' });
  const handler = createSquawkClient<ReturnType<typeof createReportsRoutes>>({ baseUrl: 'http://127.0.0.1' });

  /** `true` only when the two types are assignable BOTH ways. */
  type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : 'route-is-wider') : 'schema-is-wider';
  type Exact<Schema, Route> = Mutual<Schema, Route>;
  type Assert<T extends true> = T;

  // ---- AppType carries no reports routes ---------------------------------------------------
  type CorePaths = keyof ExtractSchema<AppType>;
  type _NoReportsInCore = [
    Assert<'/api/v1/reports' extends CorePaths ? false : true>,
    Assert<'/api/v1/p/:projectId/reports' extends CorePaths ? false : true>,
    Assert<'/api/v1/reports/state' extends CorePaths ? false : true>,
    Assert<'/api/v1/p/:projectId/reports/state' extends CorePaths ? false : true>,
  ];

  // ---- Composed client responses -----------------------------------------------------------
  type Reports200 = InferResponseType<typeof client.api.v1.reports.$get, 200>;
  type ReportsState200 = InferResponseType<typeof client.api.v1.reports.state.$get, 200>;

  // ---- Real handler inferred responses -----------------------------------------------------
  type HandlerReports200 = InferResponseType<typeof handler.reports.$get, 200>;
  type HandlerReportsState200 = InferResponseType<typeof handler.reports.state.$get, 200>;

  // ---- 1. Contract schemas <-> ReportsAppType ----------------------------------------------
  type _ContractChecks = [
    Assert<Exact<z.infer<typeof reportsResponseSchema>, Reports200>>,
    Assert<Exact<z.infer<typeof reportsStateSchema>, ReportsState200>>,
  ];

  // ---- 2. Real handlers <-> ReportsAppType (outputs + inputs) ------------------------------
  type _HandlerOutputChecks = [
    Assert<Exact<Reports200, HandlerReports200>>,
    Assert<Exact<ReportsState200, HandlerReportsState200>>,
  ];

  type _HandlerInputChecks = [
    Assert<Exact<InferRequestType<typeof client.api.v1.reports.$get>, InferRequestType<typeof handler.reports.$get>>>,
    Assert<Exact<InferRequestType<typeof client.api.v1.reports.state.$get>, InferRequestType<typeof handler.reports.state.$get>>>,
  ];

  // ---- 3. Scoped `/api/v1/p/:projectId` spelling carries `projectId` -----------------------
  type _ScopedChecks = [
    Assert<Exact<Reports200, InferResponseType<(typeof client.api.v1.p)[':projectId']['reports']['$get'], 200>>>,
    Assert<Exact<ReportsState200, InferResponseType<(typeof client.api.v1.p)[':projectId']['reports']['state']['$get'], 200>>>,
    Assert<Exact<string, InferRequestType<(typeof client.api.v1.p)[':projectId']['reports']['$get']>['param']['projectId']>>,
    Assert<Exact<string, InferRequestType<(typeof client.api.v1.p)[':projectId']['reports']['state']['$get']>['param']['projectId']>>,
  ];

  // ---- 4. The list takes the optional task filter on both sides -----------------------------
  type _TaskFilterChecks = [
    Assert<Exact<string | undefined, InferRequestType<(typeof client.api.v1.p)[':projectId']['reports']['$get']>['query']['runId']>>,
    Assert<Exact<string | undefined, InferRequestType<typeof handler.reports.$get>['query']['runId']>>,
  ];

  it('is enforced by tsc, not at runtime', () => {
    const wider: Mutual<{ a: string }, { a: string; b: number }> = 'schema-is-wider';
    const narrower: Mutual<{ a: string; b: number }, { a: string }> = 'route-is-wider';
    expect([wider, narrower]).toEqual(['schema-is-wider', 'route-is-wider']);
  });
});
