import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkGithubExecutionSites } from './check-github-execution-sites.mjs';

test('every file that starts gh is a listed host login or a known gap', () => {
  assert.deepEqual(checkGithubExecutionSites(fileURLToPath(new URL('..', import.meta.url))), { unlisted: [], stale: [] });
});

test('reports a new file that starts gh and a listed file that stopped', t => {
  const root = mkdtempSync(join(tmpdir(), 'hsq-gh-sites-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'packages/cezar/src');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'call.ts'), "await run(\n  'gh', ['api']);");
  writeFileSync(join(dir, 'option.ts'), "const command = { file: 'gh', args: [] };");
  writeFileSync(join(dir, 'type.ts'), "const x = (cmd: 'git' | 'gh') => cmd;");
  writeFileSync(join(dir, 'call.test.ts'), "run('gh', []);");
  assert.deepEqual(checkGithubExecutionSites(root, ['packages/cezar/src/old.ts', 'packages/cezar/src/option.ts']), {
    unlisted: ['packages/cezar/src/call.ts'], stale: ['packages/cezar/src/old.ts'],
  });
});
