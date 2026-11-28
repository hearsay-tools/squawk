/**
 * Type-only Hono route schema for the bundled automations feature (hearsay-tools/squawk#4441).
 *
 * Composed into the cockpit typed client via `createSquawkClient<AppType | AutomationsAppType>()`
 * so automations routes live outside the server's `AppType` RPC chain while keeping compile-time
 * checking against `@open-mercato/cezar-contract`. Bidirectional parity against the real Hono
 * handlers is enforced in `packages/cezar/src/server/contract-parity.automations.test.ts`.
 */
import type { Hono } from 'hono';
import type { BlankEnv, Endpoint } from 'hono/types';
import type { ContentfulStatusCode, StatusCode } from 'hono/utils/http-status';
import type {
  AutomationCheckRequest,
  AutomationCreateRequest,
  AutomationLogQuery,
  AutomationUpdateRequest,
} from '@open-mercato/cezar-contract/automation-requests';
import type {
  AutomationCheck,
  AutomationCheckQueuedResponse,
  AutomationCreateResponse,
  AutomationDetailResponse,
  AutomationListQuery,
  AutomationLogResponse,
  AutomationResponse,
  AutomationRetryResponse,
  AutomationRunResponse,
  AutomationsResponse,
} from '@open-mercato/cezar-contract/automations';

type JsonEndpoint<Input, Output, Status extends ContentfulStatusCode = 200> = {
  input: Input;
  output: Output;
  outputFormat: 'json';
  status: Status;
};

type ErrorEndpoint<Input, Status extends ContentfulStatusCode> = JsonEndpoint<Input, { error: string }, Status>;

type EmptyEndpoint<Input, Status extends StatusCode> = {
  input: Input;
  output: null;
  outputFormat: 'body';
  status: Status;
};

type WithProjectParam<Input> = Input extends { param: infer P }
  ? Omit<Input, 'param'> & { param: P & { projectId: string } }
  : Input & { param: { projectId: string } };

type ScopeEndpoint<E> = E extends {
  input: infer I;
  output: infer O;
  outputFormat: infer F;
  status: infer St;
}
  ? { input: WithProjectParam<I>; output: O; outputFormat: F; status: St }
  : never;

type ScopeProjectRoutes<S extends Record<string, Record<string, Endpoint>>> = {
  [Path in keyof S as `/api/v1${Path & string}`]: S[Path];
} & {
  [Path in keyof S as `/api/v1/p/:projectId${Path & string}`]: {
    [Method in keyof S[Path]]: ScopeEndpoint<S[Path][Method]>;
  };
};

type IdParam = { param: { id: string } };
type ReceiptParam = { param: { receiptId: string } };
type CheckParam = { param: { checkId: string } };

type AutomationsProjectSchema = {
  '/automations': {
    $get:
      | JsonEndpoint<{ query: AutomationListQuery }, AutomationsResponse, 200>
      | ErrorEndpoint<{ query: AutomationListQuery }, 400 | 409>;
    $post:
      | JsonEndpoint<{ json: AutomationCreateRequest }, AutomationCreateResponse, 201>
      | ErrorEndpoint<{ json: AutomationCreateRequest }, 400 | 404 | 409>;
  };
  '/automations/:id': {
    $get:
      | JsonEndpoint<IdParam, AutomationDetailResponse, 200>
      | ErrorEndpoint<IdParam, 404 | 409>;
    $put:
      | JsonEndpoint<IdParam & { json: AutomationUpdateRequest }, AutomationResponse, 200>
      | ErrorEndpoint<IdParam & { json: AutomationUpdateRequest }, 400 | 404 | 409>;
    $delete:
      | EmptyEndpoint<IdParam, 204>
      | ErrorEndpoint<IdParam, 404 | 409>;
  };
  '/automations/:id/enable': {
    $post:
      | JsonEndpoint<IdParam, AutomationResponse, 200>
      | ErrorEndpoint<IdParam, 400 | 404 | 409>;
  };
  '/automations/:id/pause': {
    $post:
      | JsonEndpoint<IdParam, AutomationResponse, 200>
      | ErrorEndpoint<IdParam, 404 | 409>;
  };
  '/automations/:id/cancel': {
    $post:
      | JsonEndpoint<IdParam, AutomationResponse, 200>
      | ErrorEndpoint<IdParam, 404 | 409>;
  };
  '/automations/:id/run': {
    $post:
      | JsonEndpoint<IdParam, AutomationRunResponse, 202>
      | ErrorEndpoint<IdParam, 404 | 409>;
  };
  '/automations/:id/check': {
    $post:
      | JsonEndpoint<IdParam & { json: AutomationCheckRequest }, AutomationCheckQueuedResponse, 202>
      | ErrorEndpoint<IdParam & { json: AutomationCheckRequest }, 400 | 404 | 409>;
  };
  '/automation-log': {
    $get:
      | JsonEndpoint<{ query: AutomationLogQuery }, AutomationLogResponse, 200>
      | ErrorEndpoint<{ query: AutomationLogQuery }, 400 | 409>;
  };
  '/automation-log/:receiptId/retry': {
    $post:
      | JsonEndpoint<ReceiptParam, AutomationRetryResponse, 202>
      | ErrorEndpoint<ReceiptParam, 404 | 409>;
  };
};

type AutomationsWorkspaceSchema = {
  '/api/v1/automation-checks/:checkId': {
    $get:
      | JsonEndpoint<CheckParam, AutomationCheck, 200>
      | ErrorEndpoint<CheckParam, 404 | 409>;
  };
};

export type AutomationsRoutesSchema = ScopeProjectRoutes<AutomationsProjectSchema> & AutomationsWorkspaceSchema;

export type AutomationsAppType = Hono<BlankEnv, AutomationsRoutesSchema, '/'>;
