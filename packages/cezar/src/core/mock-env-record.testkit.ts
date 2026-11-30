import { basename, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readMockRecords } from '../mock-records.testkit.ts';
import { runnerDefinition } from './runner-registry.ts';

const RECORDER = pathToFileURL(fileURLToPath(new URL('../../scripts/mock-env-record.mjs', import.meta.url))).href;

interface EnvRecord {
  readonly pid: number;
  readonly argv1: string | null;
  readonly vars: Readonly<Record<string, string | null>>;
}

/**
 * Preload `scripts/mock-env-record.mjs` into every node process of a mock spawn, so each one appends
 * the values of `names` it sees to `<dir>/env.ndjson`. `env` goes into the spawn's env.
 */
export function mockEnvRecording(dir: string, names: readonly string[]) {
  const record = join(dir, 'env.ndjson');
  return {
    env: {
      NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${RECORDER}`.trim(),
      CEZ_MOCK_ENV_RECORD: record,
      CEZ_MOCK_ENV_RECORD_NAMES: names.join(','),
    },
    /** The values the runner's own native process (its `RunnerMock.script`) saw, not a helper it started. */
    seenByMock(backend: string): Readonly<Record<string, string | null>> {
      const script = runnerDefinition(backend).mock.script;
      const rows = readMockRecords<EnvRecord>(record).filter(row => row.argv1 !== null && basename(row.argv1) === script);
      if (rows.length === 0) throw new Error(`${backend}: ${script} recorded no env row in ${record}`);
      return rows[0]!.vars;
    },
  };
}
