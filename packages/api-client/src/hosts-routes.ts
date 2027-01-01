/**
 * Type-only Hono route schema for the bundled hosts feature (hearsay-tools/squawk#4537).
 *
 * Composed into the cockpit typed client via `createSquawkClient<AppType | HostsAppType>()` so
 * host routes live outside the server's `AppType` RPC chain while keeping compile-time checking
 * against `@open-mercato/cezar-contract/hosts`. Bidirectional parity against the real Hono
 * handlers is enforced in `packages/cezar/src/server/contract-parity.hosts.test.ts`.
 */
import type { Hono } from 'hono';
import type { BlankEnv } from 'hono/types';
import type { ErrorEndpoint, JsonEndpoint } from './route-types.ts';
import type {
  CreateHostInput,
  HostResponse,
  HostsListResponse,
  HostsProjectsResponse,
  HostsRunsIndexQuery,
  HostsRunsIndexResponse,
  HostsRunsSearchResponse,
  HostsSignalsResponse,
  RemoveHostResponse,
  UpdateHostInput,
} from '@open-mercato/cezar-contract/hosts';
import type { RunsSearchQuery } from '@open-mercato/cezar-contract/runs';

type IdParam = { param: { id: string } };
type RunsSearchRouteQuery = Omit<RunsSearchQuery, 'q'> & { q: string | string[] };

export type HostsRoutesSchema = {
  '/api/v1/hosts': {
    $get: JsonEndpoint<Record<never, never>, HostsListResponse, 200>;
    $post:
      | JsonEndpoint<{ json: CreateHostInput }, HostResponse, 201>
      | ErrorEndpoint<{ json: CreateHostInput }, 400 | 409 | 500>;
  };
  '/api/v1/hosts/projects': {
    $get: JsonEndpoint<Record<never, never>, HostsProjectsResponse, 200>;
  };
  '/api/v1/hosts/signals': {
    $get: JsonEndpoint<Record<never, never>, HostsSignalsResponse, 200>;
  };
  '/api/v1/hosts/runs-index': {
    $get:
      | JsonEndpoint<{ query: HostsRunsIndexQuery }, HostsRunsIndexResponse, 200>
      | ErrorEndpoint<{ query: HostsRunsIndexQuery }, 400>;
  };
  '/api/v1/hosts/runs-search': {
    $get:
      | JsonEndpoint<{ query: RunsSearchRouteQuery }, HostsRunsSearchResponse, 200>
      | ErrorEndpoint<{ query: RunsSearchRouteQuery }, 400>;
  };
  '/api/v1/hosts/:id/retry': {
    $post: JsonEndpoint<IdParam, HostResponse, 200> | ErrorEndpoint<IdParam, 400 | 404 | 409 | 500>;
  };
  '/api/v1/hosts/:id': {
    $patch:
      | JsonEndpoint<IdParam & { json: UpdateHostInput }, HostResponse, 200>
      | ErrorEndpoint<IdParam & { json: UpdateHostInput }, 400 | 404 | 409 | 500>;
    $delete:
      | JsonEndpoint<IdParam, RemoveHostResponse, 200>
      | ErrorEndpoint<IdParam, 400 | 404 | 409 | 500>;
  };
};

export type HostsAppType = Hono<BlankEnv, HostsRoutesSchema, '/'>;
