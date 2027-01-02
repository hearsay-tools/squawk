import { expect, it } from 'vitest';
import { createSquawkClient } from '@open-mercato/cezar-api-client/client';
import type { UpdateGuidance, UpdateGuidanceRequest } from '@open-mercato/cezar-contract/update-guidance';
import type { InferRequestType, InferResponseType } from 'hono/client';
import type { ExtractSchema } from 'hono/types';
import type { AppType } from './app-type.ts';
import type { WireExact } from './contract-parity-wire.testkit.ts';

const client = createSquawkClient<AppType>({ baseUrl: 'http://127.0.0.1' });
type Post = (typeof client.api.v1)['update-guidance']['$post'];
type Assert<T extends true> = T;
type _Checks = [
  Assert<WireExact<UpdateGuidanceRequest, InferRequestType<Post>['json']>>,
  Assert<WireExact<UpdateGuidance, InferResponseType<Post, 200>>>,
  Assert<WireExact<{ error: string }, InferResponseType<Post, 409>>>,
  Assert<'/api/v1/p/:projectId/update-guidance' extends keyof ExtractSchema<AppType> ? false : true>,
];
it('addresses the main workspace update review', () => {
  expect(client.api.v1['update-guidance'].$url().pathname).toBe('/api/v1/update-guidance');
});
