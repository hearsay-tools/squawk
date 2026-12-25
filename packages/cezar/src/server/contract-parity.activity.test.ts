import type { WireExact } from './contract-parity-wire.testkit.ts';
import type { InferRequestType, InferResponseType } from 'hono/client';
import { createSquawkClient } from '@open-mercato/cezar-api-client/client';
import type { ExtractSchema } from 'hono/types';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { ActivityAppType } from '@open-mercato/cezar-api-client';
import type { activitySnapshotSchema } from '@open-mercato/cezar-contract/activity';
import type { AppType } from './app-type.ts';
import type { createActivityRoutes } from '../features/activity/routes.ts';

/**
 * The Activity route lives outside `AppType` RPC inference (hearsay-tools/squawk#5313), and the
 * cockpit composes `AppType | ActivityAppType | …` via `packages/api-client/src/activity-routes.ts`.
 *
 * This guard checks both sides so neither the contract schema nor the real Hono handler can drift
 * from `ActivityAppType`:
 *   1. `ActivityAppType` composed with `AppType` matches `activitySnapshotSchema`;
 *   2. `ActivityAppType` matches the real Hono sub-app returned by `createActivityRoutes` on the
 *      response and the request input;
 *   3. `AppType` itself contains no `/api/v1/workspace/activity` route.
 *
 * Compile-time; `npm run typecheck` enforces it. The `it()` keeps the file visible as a test.
 */
describe('src/contract activity schema matches ActivityAppType and the real handler', () => {
  const client = createSquawkClient<AppType | ActivityAppType>({ baseUrl: 'http://127.0.0.1' });
  const handler = createSquawkClient<ReturnType<typeof createActivityRoutes>>({ baseUrl: 'http://127.0.0.1' });

  /** `true` only when the two types are assignable BOTH ways. */
  type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : 'route-is-wider') : 'schema-is-wider';
  type Exact<Schema, Route> = Mutual<Schema, Route>;
  type Assert<T extends true> = T;

  type CorePaths = keyof ExtractSchema<AppType>;
  type _NoActivityInCore = Assert<'/api/v1/workspace/activity' extends CorePaths ? false : true>;

  type Activity200 = InferResponseType<(typeof client.api.v1.workspace)['activity']['$get'], 200>;
  type HandlerActivity200 = InferResponseType<(typeof handler.workspace)['activity']['$get'], 200>;

  type _Checks = [
    Assert<WireExact<z.infer<typeof activitySnapshotSchema>, Activity200>>,
    Assert<Exact<Activity200, HandlerActivity200>>,
    Assert<Exact<
      InferRequestType<(typeof client.api.v1.workspace)['activity']['$get']>,
      InferRequestType<(typeof handler.workspace)['activity']['$get']>
    >>,
    Assert<Exact<string | undefined, InferRequestType<(typeof client.api.v1.workspace)['activity']['$get']>['query']['project']>>,
  ];

  // ---- Failure answers: the validator's 400 and the project failures 404, 409 and 503 ----------
  type ClientGet = (typeof client.api.v1.workspace)['activity']['$get'];
  type HandlerGet = (typeof handler.workspace)['activity']['$get'];
  /** A project failure carries the no-boot `code` (`NO_BOOT_PROJECT_ERROR_CODE`) when it has one. */
  type ProjectFailureBody = { error: string; code?: string | undefined };
  type _FailureChecks = [
    Assert<Exact<InferResponseType<ClientGet, 404>, ProjectFailureBody>>,
    Assert<Exact<InferResponseType<ClientGet, 409>, ProjectFailureBody>>,
    Assert<Exact<InferResponseType<ClientGet, 503>, ProjectFailureBody>>,
    Assert<Exact<InferResponseType<ClientGet, 400>, { error: string }>>,
    Assert<Exact<InferResponseType<HandlerGet, 400>, InferResponseType<ClientGet, 400>>>,
    Assert<Exact<InferResponseType<HandlerGet, 404>, InferResponseType<ClientGet, 404>>>,
    Assert<Exact<InferResponseType<HandlerGet, 409>, InferResponseType<ClientGet, 409>>>,
    Assert<Exact<InferResponseType<HandlerGet, 503>, InferResponseType<ClientGet, 503>>>,
  ];

  it('is enforced by tsc, not at runtime', () => {
    const wider: Mutual<{ a: string }, { a: string; b: number }> = 'schema-is-wider';
    const narrower: Mutual<{ a: string; b: number }, { a: string }> = 'route-is-wider';
    expect([wider, narrower]).toEqual(['schema-is-wider', 'route-is-wider']);
  });
});
