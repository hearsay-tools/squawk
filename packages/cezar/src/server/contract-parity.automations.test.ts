import type { WireExact } from './contract-parity-wire.testkit.ts';
import type { InferRequestType, InferResponseType } from 'hono/client';
import { createSquawkClient } from '@open-mercato/cezar-api-client/client';
import type { ExtractSchema } from 'hono/types';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { AutomationsAppType } from '@open-mercato/cezar-api-client';
import type {
  automationCheckQueuedResponseSchema,
  automationCheckSchema,
  automationDetailResponseSchema,
  automationLogResponseSchema,
  automationCreateResponseSchema,
  automationResponseSchema,
  automationRetryResponseSchema,
  automationRunResponseSchema,
  automationsResponseSchema,
} from '@open-mercato/cezar-contract';
import type { AppType } from './app-type.ts';
import type { createAutomationsRouteBundles } from '../features/automations/automations-routes.ts';

/**
 * Automations routes live outside `AppType` RPC inference (`hearsay-tools/squawk#4441`), and the
 * cockpit composes `AppType | AutomationsAppType` via `packages/api-client/src/automations-routes.ts`.
 *
 * This guard checks BOTH sides bidirectionally so neither the contract schemas nor the real Hono
 * handlers can drift from `AutomationsAppType`:
 *   1. `AutomationsAppType` composed with `AppType` matches `@open-mercato/cezar-contract` schemas;
 *   2. `AutomationsAppType` matches the real Hono sub-apps returned by `createAutomationsRouteBundles`
 *      on every response AND request input;
 *   3. `AppType` itself contains no `/api/v1/automations` or `/api/v1/automation-checks` route.
 *
 * Compile-time; `npm run typecheck` enforces it. The `it()` keeps the file visible as a test.
 */
describe('src/contract automation schemas match AutomationsAppType and the real handlers', () => {
  const client = createSquawkClient<AppType | AutomationsAppType>({ baseUrl: 'http://127.0.0.1' });
  type Bundles = ReturnType<typeof createAutomationsRouteBundles>;
  const projectHandler = createSquawkClient<Bundles['automationsRoutes']>({ baseUrl: 'http://127.0.0.1' });
  const workspaceHandler = createSquawkClient<Bundles['automationChecksRoutes']>({ baseUrl: 'http://127.0.0.1' });

  /** `true` only when the two types are assignable BOTH ways. */
  type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : 'route-is-wider') : 'schema-is-wider';
  type Exact<Schema, Route> = Mutual<Schema, Route>;
  type Assert<T extends true> = T;

  // ---- AppType carries no automations routes -----------------------------------------------
  type CorePaths = keyof ExtractSchema<AppType>;
  type _NoAutomationsInCore = [
    Assert<'/api/v1/automations' extends CorePaths ? false : true>,
    Assert<'/api/v1/p/:projectId/automations' extends CorePaths ? false : true>,
    Assert<'/api/v1/automation-checks/:checkId' extends CorePaths ? false : true>,
  ];

  // ---- Composed client responses (unscoped + project-scoped) --------------------------------
  type Automations200 = InferResponseType<typeof client.api.v1.automations.$get, 200>;
  type CreateAutomation201 = InferResponseType<typeof client.api.v1.automations.$post, 201>;
  type Automation200 = InferResponseType<(typeof client.api.v1.automations)[':id']['$get'], 200>;
  type UpdateAutomation200 = InferResponseType<(typeof client.api.v1.automations)[':id']['$put'], 200>;
  type DeleteAutomation204 = InferResponseType<(typeof client.api.v1.automations)[':id']['$delete'], 204>;
  type EnableAutomation200 = InferResponseType<
    (typeof client.api.v1.automations)[':id']['enable']['$post'],
    200
  >;
  type PauseAutomation200 = InferResponseType<
    (typeof client.api.v1.automations)[':id']['pause']['$post'],
    200
  >;
  type CancelAutomation200 = InferResponseType<
    (typeof client.api.v1.automations)[':id']['cancel']['$post'],
    200
  >;
  type CheckAutomation202 = InferResponseType<
    (typeof client.api.v1.automations)[':id']['check']['$post'],
    202
  >;
  type RunAutomation202 = InferResponseType<
    (typeof client.api.v1.automations)[':id']['run']['$post'],
    202
  >;
  type AutomationLog200 = InferResponseType<(typeof client.api.v1)['automation-log']['$get'], 200>;
  type RetryReceipt202 = InferResponseType<
    (typeof client.api.v1)['automation-log'][':receiptId']['retry']['$post'],
    202
  >;
  type AutomationCheck200 = InferResponseType<
    (typeof client.api.v1)['automation-checks'][':checkId']['$get'],
    200
  >;

  // ---- Real handler inferred responses -----------------------------------------------------
  type HandlerAutomations200 = InferResponseType<typeof projectHandler.automations.$get, 200>;
  type HandlerCreateAutomation201 = InferResponseType<typeof projectHandler.automations.$post, 201>;
  type HandlerAutomation200 = InferResponseType<(typeof projectHandler.automations)[':id']['$get'], 200>;
  type HandlerUpdateAutomation200 = InferResponseType<(typeof projectHandler.automations)[':id']['$put'], 200>;
  type HandlerDeleteAutomation204 = InferResponseType<(typeof projectHandler.automations)[':id']['$delete'], 204>;
  type HandlerEnableAutomation200 = InferResponseType<(typeof projectHandler.automations)[':id']['enable']['$post'], 200>;
  type HandlerPauseAutomation200 = InferResponseType<(typeof projectHandler.automations)[':id']['pause']['$post'], 200>;
  type HandlerCancelAutomation200 = InferResponseType<(typeof projectHandler.automations)[':id']['cancel']['$post'], 200>;
  type HandlerCheckAutomation202 = InferResponseType<(typeof projectHandler.automations)[':id']['check']['$post'], 202>;
  type HandlerRunAutomation202 = InferResponseType<(typeof projectHandler.automations)[':id']['run']['$post'], 202>;
  type HandlerAutomationLog200 = InferResponseType<(typeof projectHandler)['automation-log']['$get'], 200>;
  type HandlerRetryReceipt202 = InferResponseType<
    (typeof projectHandler)['automation-log'][':receiptId']['retry']['$post'],
    202
  >;
  type HandlerAutomationCheck200 = InferResponseType<
    (typeof workspaceHandler)['automation-checks'][':checkId']['$get'],
    200
  >;

  // ---- 1. Contract schemas <-> AutomationsAppType ------------------------------------------
  type _ContractChecks = [
    Assert<WireExact<z.infer<typeof automationsResponseSchema>, Automations200>>,
    Assert<WireExact<z.infer<typeof automationCreateResponseSchema>, CreateAutomation201>>,
    Assert<WireExact<z.infer<typeof automationDetailResponseSchema>, Automation200>>,
    Assert<WireExact<z.infer<typeof automationResponseSchema>, UpdateAutomation200>>,
    Assert<Exact<null, DeleteAutomation204>>,
    Assert<WireExact<z.infer<typeof automationResponseSchema>, EnableAutomation200>>,
    Assert<WireExact<z.infer<typeof automationResponseSchema>, PauseAutomation200>>,
    Assert<WireExact<z.infer<typeof automationResponseSchema>, CancelAutomation200>>,
    Assert<Exact<z.infer<typeof automationCheckQueuedResponseSchema>, CheckAutomation202>>,
    Assert<Exact<z.infer<typeof automationRunResponseSchema>, RunAutomation202>>,
    Assert<WireExact<z.infer<typeof automationLogResponseSchema>, AutomationLog200>>,
    Assert<Exact<z.infer<typeof automationRetryResponseSchema>, RetryReceipt202>>,
    Assert<Exact<z.infer<typeof automationCheckSchema>, AutomationCheck200>>,
  ];

  // ---- 2. Real handlers <-> AutomationsAppType (outputs + inputs) --------------------------
  type _HandlerOutputChecks = [
    Assert<WireExact<Automations200, HandlerAutomations200>>,
    Assert<WireExact<CreateAutomation201, HandlerCreateAutomation201>>,
    Assert<WireExact<Automation200, HandlerAutomation200>>,
    Assert<WireExact<UpdateAutomation200, HandlerUpdateAutomation200>>,
    Assert<Exact<DeleteAutomation204, HandlerDeleteAutomation204>>,
    Assert<WireExact<EnableAutomation200, HandlerEnableAutomation200>>,
    Assert<WireExact<PauseAutomation200, HandlerPauseAutomation200>>,
    Assert<WireExact<CancelAutomation200, HandlerCancelAutomation200>>,
    Assert<Exact<CheckAutomation202, HandlerCheckAutomation202>>,
    Assert<Exact<RunAutomation202, HandlerRunAutomation202>>,
    Assert<WireExact<AutomationLog200, HandlerAutomationLog200>>,
    Assert<Exact<RetryReceipt202, HandlerRetryReceipt202>>,
    Assert<Exact<AutomationCheck200, HandlerAutomationCheck200>>,
  ];

  type _HandlerInputChecks = [
    Assert<Exact<InferRequestType<typeof client.api.v1.automations.$get>, InferRequestType<typeof projectHandler.automations.$get>>>,
    Assert<Exact<InferRequestType<typeof client.api.v1.automations.$post>, InferRequestType<typeof projectHandler.automations.$post>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.automations)[':id']['$get']>, InferRequestType<(typeof projectHandler.automations)[':id']['$get']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.automations)[':id']['$put']>, InferRequestType<(typeof projectHandler.automations)[':id']['$put']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.automations)[':id']['$delete']>, InferRequestType<(typeof projectHandler.automations)[':id']['$delete']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.automations)[':id']['enable']['$post']>, InferRequestType<(typeof projectHandler.automations)[':id']['enable']['$post']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.automations)[':id']['pause']['$post']>, InferRequestType<(typeof projectHandler.automations)[':id']['pause']['$post']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.automations)[':id']['cancel']['$post']>, InferRequestType<(typeof projectHandler.automations)[':id']['cancel']['$post']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.automations)[':id']['run']['$post']>, InferRequestType<(typeof projectHandler.automations)[':id']['run']['$post']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.automations)[':id']['check']['$post']>, InferRequestType<(typeof projectHandler.automations)[':id']['check']['$post']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1)['automation-log']['$get']>, InferRequestType<(typeof projectHandler)['automation-log']['$get']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1)['automation-log'][':receiptId']['retry']['$post']>, InferRequestType<(typeof projectHandler)['automation-log'][':receiptId']['retry']['$post']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1)['automation-checks'][':checkId']['$get']>, InferRequestType<(typeof workspaceHandler)['automation-checks'][':checkId']['$get']>>>,
  ];

  // ---- 3. Scoped `/api/v1/p/:projectId` spelling carries `projectId` -----------------------
  type _ScopedChecks = [
    Assert<WireExact<Automations200, InferResponseType<(typeof client.api.v1.p)[':projectId']['automations']['$get'], 200>>>,
    Assert<WireExact<CreateAutomation201, InferResponseType<(typeof client.api.v1.p)[':projectId']['automations']['$post'], 201>>>,
    Assert<Exact<string, InferRequestType<(typeof client.api.v1.p)[':projectId']['automations']['$get']>['param']['projectId']>>,
    Assert<Exact<string, InferRequestType<(typeof client.api.v1.p)[':projectId']['automations'][':id']['$put']>['param']['projectId']>>,
  ];

  it('is enforced by tsc, not at runtime', () => {
    // Pins the comparator itself: a `Mutual` that degenerated to `true` would make every
    // assertion above vacuous, exactly the trap this file is meant to avoid.
    const wider: Mutual<{ a: string }, { a: string; b: number }> = 'schema-is-wider';
    const narrower: Mutual<{ a: string; b: number }, { a: string }> = 'route-is-wider';
    // And the two drifts this family actually produced: a key the route only sometimes sends
    // declared as always-present, and a discriminant widened to `string`.
    const optionality: Mutual<{ a: string }, { a?: string }> = 'route-is-wider';
    const discriminant: Mutual<{ state: 'idle' | 'scheduled' }, { state: string }> = 'route-is-wider';
    expect([wider, narrower, optionality, discriminant]).toEqual([
      'schema-is-wider',
      'route-is-wider',
      'route-is-wider',
      'route-is-wider',
    ]);
  });
});
