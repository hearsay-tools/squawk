import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, onTestFinished } from 'vitest';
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
    'RUN_SEARCH_FIELDS', 'artifactIndex', 'cockpitNoteEventSchema', 'compareSemVer', 'componentAssets', 'createProjectRoutes', 'createSessionRoutes',
    'createWorkspaceRoutes', 'jsonZodValidator', 'matchesRunSearch', 'openTaskQuestion', 'paramZodValidator', 'parseSemVer', 'projectPluginData',
    'queryZodValidator', 'runIdParamSchema', 'setTaskOption', 'taskStatus',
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

it('names the component files beside a built entry, and the source beside a TypeScript entry', () => {
  const dir = mkdtempSync(join(tmpdir(), 'component assets-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const built = pathToFileURL(join(dir, 'index.js')).href;
  const entryPath = join(dir, 'components.mjs');
  expect(kit.componentAssets(built)).toEqual({ entryPath });
  mkdirSync(join(dir, 'screen-src'));
  writeFileSync(join(dir, 'components.css'), '');
  expect(kit.componentAssets(built)).toEqual({ entryPath, stylePath: join(dir, 'components.css') });
  expect(kit.componentAssets(pathToFileURL(join(dir, 'index.ts')).href)).toEqual({ entryPath: join(dir, 'screen-src', 'components.tsx') });
});
