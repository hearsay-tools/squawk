import type { ContentfulStatusCode, StatusCode } from 'hono/utils/http-status';
import type { Endpoint } from 'hono/types';

/** Shared Hono RPC endpoint type helpers for bundled feature route schemas in `packages/api-client`. */
export type JsonEndpoint<Input, Output, Status extends ContentfulStatusCode = 200> = {
  input: Input;
  output: Output;
  outputFormat: 'json';
  status: Status;
};

export type ErrorEndpoint<Input, Status extends ContentfulStatusCode> = JsonEndpoint<Input, { error: string }, Status>;

export type EmptyEndpoint<Input, Status extends StatusCode> = {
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

/** Mirror a project-scoped route schema under both `/api/v1` and `/api/v1/p/:projectId`. */
export type ScopeProjectRoutes<S extends Record<string, Record<string, Endpoint>>> = {
  [Path in keyof S as `/api/v1${Path & string}`]: S[Path];
} & {
  [Path in keyof S as `/api/v1/p/:projectId${Path & string}`]: {
    [Method in keyof S[Path]]: ScopeEndpoint<S[Path][Method]>;
  };
};
