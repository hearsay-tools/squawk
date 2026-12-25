import { createSquawkClient } from '@open-mercato/cezar-api-client/client';
import type { InferResponseType } from 'hono/client';
import type { ExtractSchema } from 'hono/types';
import type { z } from 'zod';
import { describe, expect, it } from 'vitest';
import type { AppType } from './app-type.ts';
import type { runIdParamSchema, runRelationshipsSchema, workerDestroyResultSchema } from '@open-mercato/cezar-contract';

describe('delegation human-route contract and chained type surface', () => {
  const human = createSquawkClient<AppType>({ baseUrl: 'http://127.0.0.1' });
  type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : 'route-wider') : 'schema-wider';
  type Assert<T extends true> = T;
  type HumanSchema = ExtractSchema<AppType>;
  type _Checks = [
    Assert<Mutual<z.infer<typeof runRelationshipsSchema>, InferResponseType<typeof human.api.v1.runs[':id']['relationships']['$get'], 200>>>,
    Assert<Mutual<z.infer<typeof runRelationshipsSchema>, InferResponseType<typeof human.api.v1.p[':projectId']['runs'][':id']['relationships']['$get'], 200>>>,
    Assert<Mutual<z.input<typeof runIdParamSchema>, HumanSchema['/api/v1/runs/:id/relationships']['$get']['input']['param']>>,
    Assert<Mutual<z.infer<typeof workerDestroyResultSchema>, InferResponseType<typeof human.api.v1.runs[':id']['worker-destroy']['$post'], 200>>>,
  ];
  it('rejects wider and narrower comparators', () => {
    const a: Mutual<{ a: string }, { a: string; b: string }> = 'schema-wider';
    const b: Mutual<{ a: string; b: string }, { a: string }> = 'route-wider';
    expect([a, b]).toEqual(['schema-wider', 'route-wider']);
  });
});
