import type { ContentfulStatusCode, StatusCode } from 'hono/utils/http-status';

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
