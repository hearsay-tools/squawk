import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkContractDeclarations } from '../inline-contract.ts';

test('the consumer probe reports only missing contract types in repointed declarations', async (t) => {
  const dist = await mkdtemp(join(tmpdir(), 'contract-dist-'));
  t.after(() => rm(dist, { recursive: true, force: true }));
  await mkdir(join(dist, 'contract'));
  await mkdir(join(dist, 'server'));
  const index = join(dist, 'contract/index.d.ts');
  const file = join(dist, 'server/ask.d.ts');
  await writeFile(file, `
    import type { AskRequest as Request } from '../contract/index.js';
    import type { Unrelated } from './other.js';
    export type Ask = [Request, Unrelated];
  `);
  await writeFile(join(dist, 'server/other.d.ts'), 'export declare function other(value): void;');
  await writeFile(index, 'export type AskResponse = string;');
  await assert.rejects(checkContractDeclarations([{ file }]), /ask\.d\.ts.*AskRequest/);

  await writeFile(index, 'export type AskRequest = string;');
  await checkContractDeclarations([{ file }]);
});
