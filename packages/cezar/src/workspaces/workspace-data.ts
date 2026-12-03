import { randomUUID } from 'node:crypto';
import { mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { runDataDir } from '../legacy-runs.ts';

const invalidDataPath = () => new DelegationPolicyError('invalid_input', 'Worker context input is missing, redirected, changed, or exceeds its limit');

/** The task's own data directory: its copied inputs and what Squawk records about its workspace. */
export async function workerDataDirectory(dataDir: string, workerId: string): Promise<string> {
  // A task the project move left in `.ai/cezar/` keeps its inputs there (`legacy-runs.ts`).
  const root = await realpath(runDataDir(dataDir, workerId));
  const runs = join(root, 'runs');
  if (await realpath(runs) !== runs) throw invalidDataPath();
  return join(runs, `${workerId}-images`);
}

/** Write one file of the task's data directory through a temporary name; a redirected directory is refused. */
export async function writeWorkerDataFile(path: string, bytes: Buffer): Promise<void> {
  const dir = dirname(path);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (await realpath(dir) !== dir) throw invalidDataPath();
  const temporary = join(dir, `.context-${randomUUID()}.tmp`);
  const file = await open(temporary, 'wx', 0o600);
  try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
  try {
    if (await realpath(dir) !== dir) throw invalidDataPath();
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}
