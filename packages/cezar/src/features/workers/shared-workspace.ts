/** Context placement and verification for a shared-workspace worker. Core planning, verification,
 *  and HEAD reading live in `workspaces/shared-workspace-core.ts`. */
import { createHash } from 'node:crypto';
import { SHARED_ATTACH_REFUSAL } from '@hearsay-tools/squawk/plugin/contract/delegation';
import type { SharedWorkerWorkspace, WorkerInput, WorkerInputRecipe } from '@hearsay-tools/squawk/plugin/contract';
import { spawnGit } from '../../git-command.ts';
import { writeWorkerDataFile } from '../../workspaces/workspace-data.ts';
import { baselineBlob, baselineFileHash, canonicalFile, invalidContext, parentFileSnapshotPath, readBoundedContextFile,
  refuseContext, verifyWorkerContext, type WorkspaceContextSources } from './context.ts';

/** A blob's bytes, at most `limit`. Not through `runGit`: a blob is not always text. */
function blobBytes(repoRoot: string, blobId: string, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawnGit(['cat-file', 'blob', blobId], { cwd: repoRoot, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) child.kill(); else chunks.push(chunk);
    });
    child.on('error', reject);
    child.on('close', code => { if (code === 0 && size <= limit) resolve(Buffer.concat(chunks)); else reject(invalidContext()); });
  });
}

/** The Git blob id of `bytes`, in the object format the baseline commit id has. */
function blobIdOf(bytes: Buffer, baselineSha: string): string {
  return createHash(baselineSha.length === 64 ? 'sha256' : 'sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

/** Nothing is written into the host's directory: a baseline file is copied from its blob to the
 *  worker's data directory, and a file of the host's worktree is already where the worker runs. */
export const sharedContextSources: WorkspaceContextSources = {
  async baselineFile({ options: { repoRoot, workspace }, source, snapshot, remaining }) {
    const blob = await baselineBlob(repoRoot, workspace.baselineSha, source.path);
    const copy = await snapshot(await blobBytes(repoRoot, blob, remaining()));
    return { source, path: copy.path, bytes: copy.bytes, sha256: baselineFileHash(blob) };
  },
  async parentFile() { throw refuseContext(SHARED_ATTACH_REFUSAL); },
};

/** The copies in the worker's data directory are intact. A missing baseline copy is rebuilt from its blob. */
export async function verifySharedContext(options: {
  repoRoot: string; dataDir: string; parentId: string; workspace: SharedWorkerWorkspace; context?: WorkerInputRecipe | undefined;
}): Promise<void> {
  const { repoRoot, dataDir, workspace } = options;
  const intact = (input: WorkerInput, bytes: Buffer) =>
    bytes.length === input.bytes && baselineFileHash(blobIdOf(bytes, workspace.baselineSha)) === input.sha256;
  await verifyWorkerContext(options, async (input, index) => {
    if (input.source.kind !== 'baseline-file' || input.path !== await parentFileSnapshotPath(dataDir, workspace, index)) throw invalidContext();
    const copy = await canonicalFile(input.path).then(() => readBoundedContextFile(input.path, input.bytes), (error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (copy) { if (!intact(input, copy)) throw invalidContext(); return; }
    const bytes = await blobBytes(repoRoot, await baselineBlob(repoRoot, workspace.baselineSha, input.source.path), input.bytes);
    if (!intact(input, bytes)) throw invalidContext();
    await writeWorkerDataFile(input.path, bytes);
  });
}
