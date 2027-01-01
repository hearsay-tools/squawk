import type { WireExact } from './contract-parity-wire.testkit.ts';
import type { InferRequestType, InferResponseType } from 'hono/client';
import { createSquawkClient } from '@open-mercato/cezar-api-client/client';
import type { ExtractSchema } from 'hono/types';
import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import type { HostsAppType } from '@open-mercato/cezar-api-client';
import type {
  hostResponseSchema, hostPackagesResponseSchema, pluginOperationSchema, pluginMarketplaceResponseSchema,
  hostsListResponseSchema,
  hostsProjectsResponseSchema,
  hostsRunsIndexResponseSchema,
  hostsRunsSearchResponseSchema,
  hostsSignalsResponseSchema,
  removeHostResponseSchema,
} from '@open-mercato/cezar-contract';
import type { AppType } from './app-type.ts';
import type { createHostsRoutes } from '../features/hosts/routes.ts';

/**
 * Hosts routes live outside `AppType` RPC inference (hearsay-tools/squawk#4537), and typed
 * clients compose `AppType | HostsAppType` via `packages/api-client/src/hosts-routes.ts`.
 *
 * Bidirectional parity pins BOTH sides:
 *   1. `HostsAppType` composed with `AppType` matches `@open-mercato/cezar-contract/hosts` schemas;
 *   2. `HostsAppType` matches the real Hono sub-app returned by `createHostsRoutes` on outputs
 *      AND request inputs;
 *   3. `AppType` itself contains no `/api/v1/hosts` or `/api/v1/hosts/:id` route.
 *
 * Compile-time; `npm run typecheck` enforces it.
 */
describe('src/contract host schemas match HostsAppType and the real handlers', () => {
  const client = createSquawkClient<AppType | HostsAppType>({ baseUrl: 'http://127.0.0.1' });
  type HostsHandler = ReturnType<typeof createHostsRoutes>;
  const handler = createSquawkClient<HostsHandler>({ baseUrl: 'http://127.0.0.1' });

  type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : 'route-is-wider') : 'schema-is-wider';
  type Exact<Schema, Route> = Mutual<Schema, Route>;
  type Assert<T extends true> = T;

  // ---- AppType carries no hosts routes ------------------------------------------------------
  type CorePaths = keyof ExtractSchema<AppType>;
  type _NoHostsInCore = [
    Assert<Extract<CorePaths, `/api/v1/hosts/:id/packages/${string}`> extends never ? true : false>,
    Assert<'/api/v1/hosts' extends CorePaths ? false : true>,
    Assert<'/api/v1/hosts/projects' extends CorePaths ? false : true>,
    Assert<'/api/v1/hosts/signals' extends CorePaths ? false : true>,
    Assert<'/api/v1/hosts/runs-index' extends CorePaths ? false : true>,
    Assert<'/api/v1/hosts/runs-search' extends CorePaths ? false : true>,
    Assert<'/api/v1/hosts/:id' extends CorePaths ? false : true>,
  ];

  // ---- Composed client responses ------------------------------------------------------------
  type HostsList200 = InferResponseType<typeof client.api.v1.hosts.$get, 200>;
  type HostsProjects200 = InferResponseType<typeof client.api.v1.hosts.projects.$get, 200>;
  type HostsSignals200 = InferResponseType<typeof client.api.v1.hosts.signals.$get, 200>;
  type HostsRunsIndex200 = InferResponseType<(typeof client.api.v1.hosts)['runs-index']['$get'], 200>;
  type HostsRunsSearch200 = InferResponseType<(typeof client.api.v1.hosts)['runs-search']['$get'], 200>;
  type CreateHost201 = InferResponseType<typeof client.api.v1.hosts.$post, 201>;
  type UpdateHost200 = InferResponseType<(typeof client.api.v1.hosts)[':id']['$patch'], 200>;
  type Retry200 = InferResponseType<(typeof client.api.v1.hosts)[':id']['retry']['$post'], 200>;
  type RemoveHost200 = InferResponseType<(typeof client.api.v1.hosts)[':id']['$delete'], 200>;

  // ---- Real handler inferred responses ------------------------------------------------------
  type HandlerHostsList200 = InferResponseType<typeof handler.hosts.$get, 200>;
  type HandlerHostsProjects200 = InferResponseType<typeof handler.hosts.projects.$get, 200>;
  type HandlerHostsSignals200 = InferResponseType<typeof handler.hosts.signals.$get, 200>;
  type HandlerHostsRunsIndex200 = InferResponseType<(typeof handler.hosts)['runs-index']['$get'], 200>;
  type HandlerHostsRunsSearch200 = InferResponseType<(typeof handler.hosts)['runs-search']['$get'], 200>;
  type HandlerCreateHost201 = InferResponseType<typeof handler.hosts.$post, 201>;
  type HandlerUpdateHost200 = InferResponseType<(typeof handler.hosts)[':id']['$patch'], 200>;
  type HandlerRemoveHost200 = InferResponseType<(typeof handler.hosts)[':id']['$delete'], 200>;

  // ---- 1. Contract schemas <-> HostsAppType -------------------------------------------------
  type Packages = (typeof client.api.v1.hosts)[':id']['packages'];
  type Handlers = (typeof handler.hosts)[':id']['packages'];
  type _Packages = [
    Assert<Exact<InferRequestType<Packages['installed']['$get']>, InferRequestType<Handlers['installed']['$get']>>>,
    Assert<WireExact<z.infer<typeof hostPackagesResponseSchema>, InferResponseType<Packages['installed']['$get'], 200>>>,
    Assert<WireExact<InferResponseType<Packages['installed']['$get'], 200>, InferResponseType<Handlers['installed']['$get'], 200>>>,
    Assert<Exact<InferRequestType<Packages['marketplace']['$get']>, InferRequestType<Handlers['marketplace']['$get']>>>,
    Assert<WireExact<z.infer<typeof pluginMarketplaceResponseSchema>, InferResponseType<Packages['marketplace']['$get'], 200>>>,
    Assert<WireExact<InferResponseType<Packages['marketplace']['$get'], 200>, InferResponseType<Handlers['marketplace']['$get'], 200>>>,
    Assert<Exact<InferRequestType<Packages['operations']['current']['$get']>, InferRequestType<Handlers['operations']['current']['$get']>>>,
    Assert<WireExact<z.infer<typeof pluginOperationSchema> | null, InferResponseType<Packages['operations']['current']['$get'], 200>>>,
    Assert<WireExact<InferResponseType<Packages['operations']['current']['$get'], 200>, InferResponseType<Handlers['operations']['current']['$get'], 200>>>,
    Assert<Exact<InferRequestType<Packages['operations']['$post']>, InferRequestType<Handlers['operations']['$post']>>>,
    Assert<WireExact<z.infer<typeof pluginOperationSchema>, InferResponseType<Packages['operations']['$post'], 202>>>,
    Assert<WireExact<InferResponseType<Packages['operations']['$post'], 202>, InferResponseType<Handlers['operations']['$post'], 202>>>,
  ];

  type _ContractChecks = [
    Assert<WireExact<z.infer<typeof hostResponseSchema>, Retry200>>,
    Assert<WireExact<Retry200, InferResponseType<(typeof handler.hosts)[':id']['retry']['$post'], 200>>>,
    Assert<WireExact<z.infer<typeof hostsListResponseSchema>, HostsList200>>,
    Assert<WireExact<z.infer<typeof hostsProjectsResponseSchema>, HostsProjects200>>,
    Assert<WireExact<z.infer<typeof hostsSignalsResponseSchema>, HostsSignals200>>,
    Assert<WireExact<z.infer<typeof hostsRunsIndexResponseSchema>, HostsRunsIndex200>>,
    Assert<WireExact<z.infer<typeof hostsRunsSearchResponseSchema>, HostsRunsSearch200>>,
    Assert<WireExact<z.infer<typeof hostResponseSchema>, CreateHost201>>,
    Assert<WireExact<z.infer<typeof hostResponseSchema>, UpdateHost200>>,
    Assert<Exact<z.infer<typeof removeHostResponseSchema>, RemoveHost200>>,
  ];

  // ---- 2. Real handlers <-> HostsAppType (outputs + inputs) ---------------------------------
  type _HandlerOutputChecks = [
    Assert<WireExact<HostsList200, HandlerHostsList200>>,
    Assert<WireExact<HostsProjects200, HandlerHostsProjects200>>,
    Assert<WireExact<HostsSignals200, HandlerHostsSignals200>>,
    Assert<WireExact<HostsRunsIndex200, HandlerHostsRunsIndex200>>,
    Assert<WireExact<HostsRunsSearch200, HandlerHostsRunsSearch200>>,
    Assert<WireExact<CreateHost201, HandlerCreateHost201>>,
    Assert<WireExact<UpdateHost200, HandlerUpdateHost200>>,
    Assert<Exact<RemoveHost200, HandlerRemoveHost200>>,
  ];

  type _HandlerInputChecks = [
    Assert<Exact<InferRequestType<(typeof client.api.v1.hosts)['runs-index']['$get']>, InferRequestType<(typeof handler.hosts)['runs-index']['$get']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.hosts)['runs-search']['$get']>, InferRequestType<(typeof handler.hosts)['runs-search']['$get']>>>,
    Assert<Exact<InferRequestType<typeof client.api.v1.hosts.$post>, InferRequestType<typeof handler.hosts.$post>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.hosts)[':id']['$patch']>, InferRequestType<(typeof handler.hosts)[':id']['$patch']>>>,
    Assert<Exact<InferRequestType<(typeof client.api.v1.hosts)[':id']['$delete']>, InferRequestType<(typeof handler.hosts)[':id']['$delete']>>>,
  ];

  it('is enforced by tsc, not at runtime', () => {
    const wider: Mutual<{ a: string }, { a: string; b: number }> = 'schema-is-wider';
    const narrower: Mutual<{ a: string; b: number }, { a: string }> = 'route-is-wider';
    expect([wider, narrower]).toEqual(['schema-is-wider', 'route-is-wider']);
  });
});
