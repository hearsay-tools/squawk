import { expect, it } from 'vitest';
import * as kit from '@hearsay-tools/squawk/plugin/feature';
import { matchesRunSearch } from '@open-mercato/cezar-contract/run-search';
import { reportsQuerySchema as clientQuery } from '@open-mercato/cezar-contract/reports';
import { reportsQuerySchema } from '../../../../plugins/reports/src/contract.ts';
import { artifactIndex } from '../runs/artifact-index.ts';

it('shares the running artifact index without exporting feature-specific services', () => {
  expect(kit.artifactIndex).toBe(artifactIndex);
  expect(kit.matchesRunSearch).toBe(matchesRunSearch);
  expect(kit).not.toHaveProperty('Hono');
  expect(Object.keys(kit).sort()).toEqual([
    'RUN_SEARCH_FIELDS', 'artifactIndex', 'bundledComponentAssets', 'createProjectRoutes', 'createSessionRoutes', 'createWorkspaceRoutes',
    'jsonZodValidator', 'matchesRunSearch', 'paramZodValidator', 'queryZodValidator',
  ]);
});

it.each([{}, { q: 'a'.repeat(1000) }, { q: 'a'.repeat(1001) }, { limit: '1' }, { limit: '100' },
  { limit: '01' }, { limit: '101' }, { limit: true }, { before: '' }, { before: 'x'.repeat(1025) },
  { runId: 'broken' }, { runId: 'c5abfc7c-82f7-4829-b117-aa00483fb499' }, { extra: 'unexpected' }, null,
])('keeps plugin query validation aligned with the cockpit: %j', input => {
  const expected = clientQuery.safeParse(input);
  const actual = reportsQuerySchema.safeParse(input);
  expect(actual.success ? actual.data : actual.error.issues).toEqual(expected.success ? expected.data : expected.error.issues);
});
