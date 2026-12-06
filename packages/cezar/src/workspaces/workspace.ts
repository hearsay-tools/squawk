/** Create and check owned worker workspaces, on top of the record and Git layers. Removal lives in `workspace-removal.ts`. */
import { fallbackProjectWriteError } from '../project-paths.ts';
import { entryExists as exists } from './entry-exists.ts';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { copyGitIndex } from '../git-index-copy.ts';
import { delegationStateSchema, ownedWorkspaceSchema, ownsDirectory } from '@open-mercato/cezar-contract/delegation';
import type { WorkerDiff, OwnedWorkerWorkspace } from '@open-mercato/cezar-contract';
import { branchFor, createWorktree, DIFF_CAP, worktreePathFor } from '../git-worktree.ts';
import { withWorktreeMutation, type WorktreeGit } from '../git-worktree-lock.ts';
import { freshestBaseRef, resolveTaskDiffBase } from '../git-diff-base.ts';
import { isSafeGitRef } from '../git-refs.ts';
import type { RunRecord } from '../runs/store.ts';
import { DelegationPolicyError } from '../core/delegation-error.ts';
import { branchLog, checkedGit, gitCommonDir, liveGitDir, workspaceGit, worktreeEntries } from './workspace-git.ts';
import { cleanupSchema, hash, readIdentityFile, readReceipt, RECEIPT_CAP, receiptLocation, replaceIdentityFile, validateIntent, writeIdentityFile, type Receipt } from './workspace-record.ts';
import { rollBackAttachedWorktree, rollBackFreshOwnedWorktree } from './workspace-removal.ts';
import { uncommittedFiles } from './workspace-work.ts';

/** Reads only committed state in the server-known parent cwd; never flushes its edits. */
export async function resolveWorkerBaseline(repoRoot: string, parentCwd: string, baseline: string): Promise<string> {
  try {
    if (!isSafeGitRef(baseline) || baseline.length > 1024 || /[\0\r\n]/.test(baseline)) throw new Error('Invalid ref');
    if (await gitCommonDir(repoRoot) !== await gitCommonDir(parentCwd)) throw new Error('Parent is not in this repository');
    const ref = baseline === 'parent-head' ? 'HEAD' : baseline;
    return ownedWorkspaceSchema.shape.baselineSha.parse(await checkedGit(
      baseline === 'parent-head' ? parentCwd : repoRoot,
      ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`],
    ));
  } catch {
    throw new DelegationPolicyError('invalid_baseline', 'Worker baseline must resolve to a commit in the parent repository');
  }
}

/** No resource side effects. Persist this exact reference/receipt before enqueueing. */
export async function planOwnedWorkspace(repoRoot: string, workerId: string, baselineSha: string): Promise<OwnedWorkerWorkspace> {
  const root = await realpath(repoRoot);
  const workspace = ownedWorkspaceSchema.parse({
    ownerRunId: workerId, resourceId: randomUUID(), kind: 'owned-isolated',
    path: worktreePathFor(root, workerId), branch: branchFor(workerId), baselineSha,
  });
  await validateIntent(root, workspace);
  return workspace;
}

function ownedWorkspaceOf(run: RunRecord): OwnedWorkerWorkspace {
  if (run.delegation?.role === 'worker') {
    const delegation = delegationStateSchema.parse(run.delegation);
    if (delegation.role !== 'worker' || delegation.workspace.ownerRunId !== run.id || !ownsDirectory(delegation.workspace)) {
      throw new Error('Missing worker ownership');
    }
    return delegation.workspace;
  }
  if (run.delegation?.role === 'invalid') throw new Error('Missing worker ownership');
  if (run.workspace?.kind !== 'owned' || !run.workspace.baselineSha) throw new Error('Missing owned workspace ownership');
  return ownedWorkspaceSchema.parse({
    ownerRunId: run.id,
    resourceId: run.workspace.resourceId,
    kind: 'owned-isolated',
    path: run.workspace.path,
    branch: run.workspace.branch,
    baselineSha: run.workspace.baselineSha,
  });
}

const REFLOG_DISABLED_VALUES = new Set(['false', 'no', 'off', '0', '']);

/** Whether plain-task receipt creation can read a per-branch reflog file in `repoRoot`.
 *  Reftable repos and repos with `core.logAllRefUpdates=false` have no readable `logs/refs/heads/`
 *  file, so plain tasks degrade to legacy unreceipted worktrees instead of failing start (AGENTS.md Zero config). */
export async function plainReceiptReflogReadable(repoRoot: string): Promise<{ ok: true } | { ok: false; reason: string }> {
  const format = await workspaceGit(repoRoot, ['--no-replace-objects', 'rev-parse', '--show-ref-format']);
  if (format.ok) {
    const kind = format.stdout.trim();
    // Git < 2.45 echoes unknown options from `rev-parse` with exit 0.
    if (kind && !kind.startsWith('-') && kind !== 'files') return { ok: false, reason: `ref storage format is "${kind}" (not files)` };
  }
  const refStorage = await workspaceGit(repoRoot, ['config', '--get', 'extensions.refStorage']);
  if (refStorage.ok) {
    const kind = refStorage.stdout.trim().toLowerCase();
    if (kind && kind !== 'files') return { ok: false, reason: `ref storage format is "${kind}" (not files)` };
  }
  const logSetting = await workspaceGit(repoRoot, ['config', '--get', 'core.logAllRefUpdates']);
  if (logSetting.ok && REFLOG_DISABLED_VALUES.has(logSetting.stdout.trim().toLowerCase())) {
    return { ok: false, reason: 'core.logAllRefUpdates is disabled' };
  }
  try {
    const common = await gitCommonDir(repoRoot);
    const logsDir = join(common, 'logs');
    if (await exists(logsDir) && await realpath(logsDir) !== logsDir) {
      return { ok: false, reason: 'reflog directory is redirected' };
    }
  } catch {
    return { ok: false, reason: 'Git common directory is unreadable' };
  }
  return { ok: true };
}

export interface CreateOwnedWorkspaceOptions {
  addTimeoutMs?: number | null;
  retryFreshAdd?: boolean;
  rollbackOnProofFailure?: boolean;
}

/** Fresh-only primitive. Runtime callers supply the already-durable preallocated intent. */
export async function createOwnedWorkspace(
  repoRoot: string,
  workerId: string,
  baselineSha: string,
  intent?: OwnedWorkerWorkspace,
  options: CreateOwnedWorkspaceOptions = {},
): Promise<OwnedWorkerWorkspace> {
  const workspace = await validateIntent(repoRoot, intent ?? await planOwnedWorkspace(repoRoot, workerId, baselineSha));
  const refusal = fallbackProjectWriteError(workspace.path);
  if (refusal) throw new Error(refusal);
  if (workspace.ownerRunId !== workerId || workspace.baselineSha !== baselineSha) throw new Error('Owned workspace intent mismatch');
  const receiptPath = await receiptLocation(repoRoot, workspace, true);
  if (await exists(receiptPath)) throw new Error('Owned workspace receipt already exists');
  await createWorktree(repoRoot, workerId, baselineSha, {
    freshOnly: true,
    ...(options.addTimeoutMs !== undefined ? { addTimeoutMs: options.addTimeoutMs } : {}),
    ...(options.retryFreshAdd !== undefined ? { retryFreshAdd: options.retryFreshAdd } : {}),
  });
  try {
    // A crash/failure before this exclusive receipt leaves ambiguous resources intact.
    // Recovery must fail closed rather than claim them from the intended path alone.
    const log = await branchLog(repoRoot, workspace);
    const prefix = log.content.subarray(0, Math.min(4096, log.content.length));
    const receipt = { workspace, gitDir: await liveGitDir(repoRoot, workspace),
      branchIdentity: { file: log.file, prefixBytes: prefix.length, prefixHash: hash(prefix) } };
    // Git may reuse the same administrative path after remove/add. The marker dies
    // with that directory, preventing a stale common receipt from claiming its replacement.
    await writeIdentityFile(join(receipt.gitDir, 'cezar-owned-resource'), workspace.resourceId, false);
    const checkedPath = await receiptLocation(repoRoot, workspace);
    await writeIdentityFile(checkedPath, JSON.stringify(receipt));
    return workspace;
  } catch (error) {
    if (options.rollbackOnProofFailure) {
      await rollBackFreshOwnedWorktree(repoRoot, workspace.path, workspace.branch, baselineSha, workerId);
    }
    throw error;
  }
}

/** Resource identity only, not caller authorization or permission to delete a repurposed branch. */
export async function verifyOwnedWorkspace(repoRoot: string, run: RunRecord): Promise<OwnedWorkerWorkspace> {
  const workspace = await validateIntent(repoRoot, ownedWorkspaceOf(run));
  const receipt = await readReceipt(await receiptLocation(repoRoot, workspace));
  if (!receipt || JSON.stringify(receipt.workspace) !== JSON.stringify(workspace)) throw new Error('Owned workspace provisioning receipt missing or mismatched');
  if (receipt.reclaimedAt || receipt.rematerializing) throw new Error('Owned workspace is marked reclaimed');
  if (await liveGitDir(repoRoot, workspace) !== receipt.gitDir ||
      await readIdentityFile(join(receipt.gitDir, 'cezar-owned-resource'), 36, false) !== workspace.resourceId) {
    throw new Error('Owned workspace Git identity changed');
  }
  return workspace;
}

/** Verify an owned workspace and prove its branch ref still resolves to a commit before resuming. */
export async function verifyResumableOwnedWorkspace(repoRoot: string, run: RunRecord): Promise<OwnedWorkerWorkspace> {
  const workspace = await verifyOwnedWorkspace(repoRoot, run);
  // The branch is the work a fresh session reads from (its notice says `git log`): prove its ref too.
  const ref = await workspaceGit(repoRoot, ['rev-parse', '--verify', `refs/heads/${workspace.branch}^{commit}`]);
  if (!ref.ok) {
    if (/Needed a single revision/i.test(ref.stderr)) {
      throw new Error(`branch ${workspace.branch} is missing`);
    }
    throw new Error(`cannot verify branch ${workspace.branch}`);
  }
  return workspace;
}

/** Reuse only proven resources. No reattachment/replacement after resource loss or ambiguous provisioning. */
export async function ensureOwnedWorkspace(repoRoot: string, run: RunRecord): Promise<OwnedWorkerWorkspace> {
  const workspace = await validateIntent(repoRoot, ownedWorkspaceOf(run));
  const refusal = fallbackProjectWriteError(workspace.path);
  if (refusal) throw new Error(refusal);
  if (run.delegation?.role === 'worker' && run.delegation.destroy) throw new Error('Worker destruction has begun');
  if (run.workspaceRemoval) throw new Error('Workspace removal has begun');
  const path = await receiptLocation(repoRoot, workspace);
  if (await exists(path)) return verifyOwnedWorkspace(repoRoot, run);
  return createOwnedWorkspace(repoRoot, run.id, workspace.baselineSha, workspace);
}

async function assertRematerializeSlotFree(repoRoot: string, workspace: OwnedWorkerWorkspace, mutationGit: WorktreeGit): Promise<void> {
  const listed = await mutationGit(repoRoot, ['worktree', 'list', '--porcelain', '-z'], 30_000);
  if (!listed.ok) throw new Error('Cannot verify existing worktree registrations');
  const entries = worktreeEntries(listed.stdout);
  if (entries.includes(`worktree ${workspace.path}`)) throw new Error('Owned workspace registration already exists');
  if (entries.includes(`branch refs/heads/${workspace.branch}`)) throw new Error('Owned workspace branch is already checked out');
}

function registeredBranchFor(entries: readonly string[], worktreePath: string): string | undefined {
  let currentPath: string | undefined;
  let currentBranch: string | undefined;
  for (const token of entries) {
    if (token === '') {
      if (currentPath === worktreePath) return currentBranch;
      currentPath = undefined;
      currentBranch = undefined;
    } else if (token.startsWith('worktree ')) {
      currentPath = token.slice('worktree '.length);
    } else if (token.startsWith('branch ')) {
      currentBranch = token.slice('branch '.length);
    }
  }
  return currentPath === worktreePath ? currentBranch : undefined;
}

function finalizeReceiptFields(receipt: Receipt, gitDir: string): Receipt {
  const { reclaimedAt: _reclaimedAt, rematerializing: _rematerializing, ...kept } = receipt;
  return { ...kept, gitDir };
}

function isSweptRecreateReceipt(receipt: Receipt): boolean {
  return receipt.rematerializing === true && Boolean(receipt.reclaimedAt) && receipt.branchIdentity === undefined;
}

async function readBranchIdentity(
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
): Promise<NonNullable<Receipt['branchIdentity']>> {
  const log = await branchLog(repoRoot, workspace);
  const prefix = log.content.subarray(0, Math.min(4096, log.content.length));
  return { file: log.file, prefixBytes: prefix.length, prefixHash: hash(prefix) };
}

async function matchRematerializeReceipt(
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
  receipt: Receipt | undefined,
  hasWorktreePath: boolean,
): Promise<OwnedWorkerWorkspace> {
  if (!receipt) throw new Error('Owned workspace provisioning receipt missing or mismatched');
  if (JSON.stringify(receipt.workspace) === JSON.stringify(workspace)) return workspace;
  // A swept-branch rematerialize updates `baselineSha` on the private receipt before `store.updateRun`
  // persists the new baseline. Allow a baselineSha-only transition only while that swept recreate is
  // in progress or has just completed with the checkout on disk.
  const baselineTransition =
    isSweptRecreateReceipt(receipt) ||
    (!receipt.reclaimedAt && !receipt.rematerializing && hasWorktreePath);
  if (!baselineTransition) throw new Error('Owned workspace provisioning receipt missing or mismatched');
  const sameIdentity = JSON.stringify({ ...receipt.workspace, baselineSha: workspace.baselineSha }) === JSON.stringify(workspace);
  if (!sameIdentity) throw new Error('Owned workspace provisioning receipt missing or mismatched');
  return validateIntent(repoRoot, receipt.workspace);
}

async function verifyCrashInterruptedBranch(
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
  receipt: Receipt,
  mutationGit: WorktreeGit,
): Promise<Receipt['branchIdentity']> {
  if (!isSweptRecreateReceipt(receipt)) {
    await verifyRematerializeBranch(repoRoot, workspace, receipt, mutationGit);
    return receipt.branchIdentity;
  }
  const branch = await readBranchRefEntry(repoRoot, workspace.branch, mutationGit);
  if (!branch.ok) throw new Error('Cannot verify owned workspace branch');
  if (!branch.entry) throw new Error('Owned workspace branch is missing');
  if (branch.entry[1]) throw new Error('Owned workspace branch is a symbolic ref');
  if (branch.entry[2] !== workspace.baselineSha) throw new Error('Branch ownership changed');
  return readBranchIdentity(repoRoot, workspace);
}

async function assertRegisteredRematerializeBranch(
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
  mutationGit: WorktreeGit,
): Promise<void> {
  const listed = await mutationGit(repoRoot, ['worktree', 'list', '--porcelain', '-z'], 30_000);
  if (!listed.ok) throw new Error('Cannot verify existing worktree registrations');
  if (registeredBranchFor(worktreeEntries(listed.stdout), workspace.path) !== `refs/heads/${workspace.branch}`) {
    throw new Error('Owned workspace path already exists');
  }
}

async function verifyCompletedCrashCheckout(
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
  receipt: Receipt,
  mutationGit: WorktreeGit,
  baselineChanged: boolean,
): Promise<void> {
  if (await liveGitDir(repoRoot, workspace) !== receipt.gitDir ||
      await readIdentityFile(join(receipt.gitDir, 'cezar-owned-resource'), 36, false) !== workspace.resourceId) {
    throw new Error('Owned workspace path already exists');
  }
  if (!baselineChanged) return;
  await assertRegisteredRematerializeBranch(repoRoot, workspace, mutationGit);
  await verifyRematerializeBranch(repoRoot, workspace, receipt, mutationGit);
}

async function finishCrashInterruptedRematerialize(
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
  receipt: Receipt,
  receiptPath: string,
  mutationGit: WorktreeGit,
  assertCurrent?: () => void,
  baselineChanged = false,
): Promise<void> {
  if (!receipt.reclaimedAt && !receipt.rematerializing) {
    // Crash occurred after atomic receipt replace and before store.updateRun cleared worktreeReclaimedAt
    // (or persisted the swept baselineSha).
    await verifyCompletedCrashCheckout(repoRoot, workspace, receipt, mutationGit, baselineChanged);
    return;
  }
  // Never adopt a checkout recreated outside an in-progress Squawk rematerialize transaction.
  if (!receipt.rematerializing) throw new Error('Owned workspace path already exists');
  await assertRegisteredRematerializeBranch(repoRoot, workspace, mutationGit);
  const branchIdentity = await verifyCrashInterruptedBranch(repoRoot, workspace, receipt, mutationGit);
  if (await uncommittedFiles(workspace.path) > 0) throw new Error('Owned workspace path has uncommitted changes');
  const gitDir = await liveGitDir(repoRoot, workspace);
  const markerPath = join(gitDir, 'cezar-owned-resource');
  if (await exists(markerPath)) {
    if (await readIdentityFile(markerPath, 36, false) !== workspace.resourceId) {
      throw new Error('Owned workspace Git identity changed');
    }
  } else {
    await writeIdentityFile(markerPath, workspace.resourceId, false);
  }
  const nextReceipt = finalizeReceiptFields(
    branchIdentity ? { ...receipt, branchIdentity } : receipt,
    gitDir,
  );
  await replaceIdentityFile(receiptPath, JSON.stringify(nextReceipt), assertCurrent);
}

async function inspectSweptRecreateBranchAbsent(
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
  mutationGit: WorktreeGit,
): Promise<'missing'> {
  const branch = await readBranchRefEntry(repoRoot, workspace.branch, mutationGit);
  if (!branch.ok) throw new Error('Cannot verify owned workspace branch');
  if (branch.entry) throw new Error('Branch ownership changed');
  return 'missing';
}

async function readBranchRefEntry(
  repoRoot: string,
  branch: string,
  mutationGit: WorktreeGit,
): Promise<{ ok: false } | { ok: true; entry: string[] | undefined }> {
  const branchRef = `refs/heads/${branch}`;
  const refs = await mutationGit(repoRoot, ['--no-replace-objects', 'for-each-ref', '--format=%(refname)%00%(symref)%00%(objectname)', branchRef], 30_000);
  if (!refs.ok) return { ok: false };
  return { ok: true, entry: refs.stdout.split('\n').map(line => line.split('\0')).find(([ref]) => ref === branchRef) };
}

async function inspectRematerializeBranch(
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
  receipt: Receipt,
  mutationGit: WorktreeGit,
): Promise<'present' | 'missing'> {
  if (!receipt.branchIdentity) throw new Error('Branch creation identity absent');
  const branch = await readBranchRefEntry(repoRoot, workspace.branch, mutationGit);
  if (!branch.ok) throw new Error('Cannot verify owned workspace branch');
  const { entry } = branch;
  if (!entry) return 'missing';
  if (entry[1]) throw new Error('Owned workspace branch is a symbolic ref');
  if (!entry[2]) throw new Error('Owned workspace branch is invalid');
  const log = await branchLog(repoRoot, workspace);
  const initial = receipt.branchIdentity;
  if (log.content.length < initial.prefixBytes ||
      hash(log.content.subarray(0, initial.prefixBytes)) !== initial.prefixHash) {
    throw new Error('Branch ownership changed');
  }
  return 'present';
}

async function verifyRematerializeBranch(repoRoot: string, workspace: OwnedWorkerWorkspace, receipt: Receipt, mutationGit: WorktreeGit): Promise<void> {
  if (await inspectRematerializeBranch(repoRoot, workspace, receipt, mutationGit) === 'missing') {
    throw new Error('Owned workspace branch is missing');
  }
}

async function resolveRematerializeBaseSha(
  repoRoot: string,
  baseBranch: string | undefined,
  mutationGit: WorktreeGit,
): Promise<string> {
  const requested = !baseBranch || baseBranch === 'HEAD' ? 'HEAD' : baseBranch;
  if (!isSafeGitRef(requested)) throw new Error(`Refusing option-like base ref: ${requested}`);
  const baseRef = await freshestBaseRef(
    args => mutationGit(repoRoot, ['--no-replace-objects', ...args], 30_000),
    requested,
  );
  const resolved = await mutationGit(
    repoRoot,
    ['--no-replace-objects', 'rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`],
    30_000,
  );
  if (!resolved.ok) {
    throw new Error(`Owned workspace base ref ${baseRef} could not be resolved: ${resolved.stderr.trim() || 'rev-parse failed'}`);
  }
  return ownedWorkspaceSchema.shape.baselineSha.parse(resolved.stdout.trim());
}

async function rollBackRecreatedWorktree(
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
  baselineSha: string,
  deleteBranch: boolean,
  mutationGit: WorktreeGit,
): Promise<boolean> {
  if (!await rollBackAttachedWorktree(repoRoot, workspace.path, mutationGit)) return false;
  if (!deleteBranch) return true;
  try {
    await assertRematerializeSlotFree(repoRoot, workspace, mutationGit);
  } catch {
    return false;
  }
  if (await exists(workspace.path)) return false;
  const branch = await readBranchRefEntry(repoRoot, workspace.branch, mutationGit);
  if (!branch.ok) return false;
  if (!branch.entry) return true;
  if (branch.entry[1]) return false;
  const deleted = await mutationGit(repoRoot, ['update-ref', '--no-deref', '-d', `refs/heads/${workspace.branch}`, baselineSha], 30_000);
  return deleted.ok;
}

async function rematerializeSweptCheckout(
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
  baseBranch: string | undefined,
  baseReceipt: Receipt,
  receiptPath: string,
  mutationGit: WorktreeGit,
  assertCurrent?: () => void,
): Promise<OwnedWorkerWorkspace> {
  const reflog = await plainReceiptReflogReadable(repoRoot);
  if (!reflog.ok) throw new Error(`Owned workspace reflog unavailable: ${reflog.reason}`);
  const baselineSha = await resolveRematerializeBaseSha(repoRoot, baseBranch, mutationGit);
  const nextWorkspace: OwnedWorkerWorkspace = { ...workspace, baselineSha };
  const { branchIdentity: _oldBranchIdentity, ...recreatingBase } = baseReceipt;
  const rollbackReceipt: Receipt = baseReceipt.branchIdentity ? baseReceipt : { ...baseReceipt, rematerializing: true };
  // Record the new baseline and drop the old branchIdentity while rematerializing: true is set,
  // so crash recovery after `worktree add -b` recognizes the new branch generation safely.
  await replaceIdentityFile(receiptPath, JSON.stringify({
    ...recreatingBase,
    workspace: nextWorkspace,
    rematerializing: true,
  }), assertCurrent);
  let reserved = false;
  let rollbackAllowed = false;
  let deleteBranchOnRollback = true;
  try {
    await mkdir(dirname(nextWorkspace.path), { recursive: true });
    // Exclusive directory creation proves this attempt owns workspace.path; EEXIST propagates without touching it.
    await mkdir(nextWorkspace.path);
    reserved = true;
    rollbackAllowed = true;
    const created = await mutationGit(
      repoRoot,
      ['--no-replace-objects', 'worktree', 'add', '--quiet', '--no-track', '-b', nextWorkspace.branch, nextWorkspace.path, baselineSha],
    );
    if (!created.ok) {
      if (created.childrenRunning) rollbackAllowed = false;
      if (/already exists/i.test(created.stderr)) deleteBranchOnRollback = false;
      throw new Error(`Owned workspace rematerialize failed: ${created.stderr.trim() || 'git worktree add failed'}`);
    }
    const branchIdentity = await readBranchIdentity(repoRoot, nextWorkspace);
    const gitDir = await liveGitDir(repoRoot, nextWorkspace);
    await writeIdentityFile(join(gitDir, 'cezar-owned-resource'), nextWorkspace.resourceId, false);
    const freshReceipt: Receipt = { workspace: nextWorkspace, gitDir, branchIdentity };
    await replaceIdentityFile(receiptPath, JSON.stringify(freshReceipt), assertCurrent);
    return nextWorkspace;
  } catch (error) {
    if (!reserved) {
      await replaceIdentityFile(receiptPath, JSON.stringify(rollbackReceipt)).catch(() => undefined);
    } else if (rollbackAllowed) {
      const rolledBack = await rollBackRecreatedWorktree(repoRoot, nextWorkspace, baselineSha, deleteBranchOnRollback, mutationGit).catch(() => false);
      if (rolledBack) await replaceIdentityFile(receiptPath, JSON.stringify(rollbackReceipt)).catch(() => undefined);
    }
    throw error;
  }
}

async function rematerializeFreshCheckout(
  repoRoot: string,
  workspace: OwnedWorkerWorkspace,
  baseReceipt: Receipt,
  receiptPath: string,
  mutationGit: WorktreeGit,
  assertCurrent?: () => void,
): Promise<void> {
  // Record rematerialize intent durably before attaching so crash recovery can distinguish
  // an interrupted Squawk attach from a manually recreated checkout on the retained branch.
  await replaceIdentityFile(receiptPath, JSON.stringify({ ...baseReceipt, rematerializing: true }), assertCurrent);
  let reserved = false;
  let rollbackAllowed = false;
  try {
    await mkdir(dirname(workspace.path), { recursive: true });
    // Exclusive directory creation proves this attempt owns workspace.path; EEXIST propagates without touching it.
    await mkdir(workspace.path);
    reserved = true;
    rollbackAllowed = true;
    const attached = await mutationGit(repoRoot, ['--no-replace-objects', 'worktree', 'add', '--quiet', workspace.path, workspace.branch]);
    if (!attached.ok) {
      if (attached.childrenRunning) rollbackAllowed = false;
      throw new Error(`Owned workspace rematerialize failed: ${attached.stderr.trim() || 'git worktree add failed'}`);
    }
    const gitDir = await liveGitDir(repoRoot, workspace);
    await writeIdentityFile(join(gitDir, 'cezar-owned-resource'), workspace.resourceId, false);
    await replaceIdentityFile(receiptPath, JSON.stringify(finalizeReceiptFields(baseReceipt, gitDir)), assertCurrent);
  } catch (error) {
    if (!reserved) {
      // Never created workspace.path (e.g. concurrent EEXIST): leave path untouched and clear rematerializing intent.
      await replaceIdentityFile(receiptPath, JSON.stringify(baseReceipt)).catch(() => undefined);
    } else if (rollbackAllowed) {
      const rolledBack = await rollBackAttachedWorktree(repoRoot, workspace.path, mutationGit).catch(() => false);
      if (rolledBack) await replaceIdentityFile(receiptPath, JSON.stringify(baseReceipt)).catch(() => undefined);
    }
    throw error;
  }
}

/** Reattach a reclaimed receipted plain task's surviving branch — or recreate it from the base
 *  when the merged-branch sweep deleted it (ADR 0054) — write the new admin marker, and atomically
 *  replace the receipt while clearing `reclaimedAt`. */
export async function rematerializeOwnedWorkspace(
  repoRoot: string,
  run: RunRecord,
  assertCurrent?: () => void,
): Promise<OwnedWorkerWorkspace> {
  if (run.delegation?.role === 'worker' || run.delegation?.role === 'invalid') throw new Error('Workers cannot rematerialize');
  if (run.workspaceRemoval) throw new Error('Workspace removal has begun');
  const workspace = await validateIntent(repoRoot, ownedWorkspaceOf(run));
  const refusal = fallbackProjectWriteError(workspace.path);
  if (refusal) throw new Error(refusal);
  if (run.worktreePath && run.worktreePath !== workspace.path) throw new Error('Owned workspace path mismatch');
  return withWorktreeMutation(repoRoot, async mutationGit => {
    assertCurrent?.();
    const receiptPath = await receiptLocation(repoRoot, workspace);
    if (await exists(receiptPath.replace(/\.json$/, '.cleanup.json'))) throw new Error('Owned workspace cleanup checkpoint already exists');
    const receipt = await readReceipt(receiptPath);
    const hasWorktreePath = await exists(workspace.path);
    const targetWorkspace = await matchRematerializeReceipt(repoRoot, workspace, receipt, hasWorktreePath);
    if (hasWorktreePath) {
      await finishCrashInterruptedRematerialize(
        repoRoot, targetWorkspace, receipt!, receiptPath, mutationGit, assertCurrent,
        targetWorkspace.baselineSha !== workspace.baselineSha,
      );
      return targetWorkspace;
    }
    await assertRematerializeSlotFree(repoRoot, targetWorkspace, mutationGit);
    const branchState = isSweptRecreateReceipt(receipt!)
      ? await inspectSweptRecreateBranchAbsent(repoRoot, targetWorkspace, mutationGit)
      : await inspectRematerializeBranch(repoRoot, targetWorkspace, receipt!, mutationGit);
    assertCurrent?.();
    const { rematerializing: _prevRemat, ...baseReceipt } = receipt!;
    if (branchState === 'missing') {
      if (!receipt!.reclaimedAt) throw new Error('Owned workspace branch is missing');
      return rematerializeSweptCheckout(repoRoot, targetWorkspace, run.baseBranch, baseReceipt, receiptPath, mutationGit, assertCurrent);
    }
    await rematerializeFreshCheckout(repoRoot, targetWorkspace, baseReceipt, receiptPath, mutationGit, assertCurrent);
    return targetWorkspace;
  }, { label: { operation: 'task-worktree-rematerialize', owner: run.id } });
}

/** True only when `run`'s verified removal checkpoint proves its owned workspace was completely removed. */
export async function isOwnedWorkspaceRemoved(repoRoot: string, run: RunRecord): Promise<boolean> {
  try {
    const workspace = await validateIntent(repoRoot, ownedWorkspaceOf(run));
    const checkpointPath = (await receiptLocation(repoRoot, workspace)).replace(/\.json$/, '.cleanup.json');
    if (!await exists(checkpointPath)) return false;
    const checkpoint = cleanupSchema.parse(JSON.parse(await readIdentityFile(checkpointPath, RECEIPT_CAP)));
    return checkpoint.phase === 'complete' && JSON.stringify(checkpoint.workspace) === JSON.stringify(workspace);
  } catch {
    return false;
  }
}

/** Delete a plain task's receipt and completed cleanup checkpoint after its run record is deleted.
 *  Never touches worker receipts or uncleaned workspaces. Best-effort: never throws. */
export async function deletePlainWorkspaceReceipts(repoRoot: string, run: RunRecord): Promise<void> {
  if (run.delegation?.role === 'worker' || run.delegation?.role === 'invalid') return;
  if (run.workspace?.kind !== 'owned' || !run.workspace.baselineSha) return;
  try {
    const workspace = await validateIntent(repoRoot, ownedWorkspaceOf(run));
    const receiptPath = await receiptLocation(repoRoot, workspace);
    const checkpointPath = receiptPath.replace(/\.json$/, '.cleanup.json');
    if (!await exists(checkpointPath)) return;
    const checkpoint = cleanupSchema.parse(JSON.parse(await readIdentityFile(checkpointPath, RECEIPT_CAP)));
    if (checkpoint.phase !== 'complete' || JSON.stringify(checkpoint.workspace) !== JSON.stringify(workspace)) return;
    await unlink(checkpointPath).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
    await unlink(receiptPath).catch((error: NodeJS.ErrnoException) => { if (error.code !== 'ENOENT') throw error; });
  } catch { /* best-effort after verified deletion */ }
}

export async function readOwnedHead(repoRoot: string, run: RunRecord): Promise<string> {
  const workspace = await verifyOwnedWorkspace(repoRoot, run);
  const result = await workspaceGit(workspace.path, ['rev-parse', '--verify', 'HEAD^{commit}'], undefined, 1024);
  if (!result.ok) throw new Error('Owned workspace Git rev-parse failed');
  return result.stdout.trim();
}

export async function readOwnedDiff(repoRoot: string, run: RunRecord): Promise<WorkerDiff> {
  let scratch: string | undefined;
  try {
    const workspace = await verifyOwnedWorkspace(repoRoot, run);
    scratch = await mkdtemp(join(tmpdir(), 'cez-owned-diff-'));
    const index = join(scratch, 'index');
    // Preserve staged membership (including force-added ignored files) without
    // letting diff preparation mutate the worker's own linked-worktree index.
    const workerIndex = await checkedGit(workspace.path, ['rev-parse', '--path-format=absolute', '--git-path', 'index']);
    await copyGitIndex(workerIndex, index);
    await checkedGit(workspace.path, ['add', '-N', '.'], index);
    const { base } = await resolveTaskDiffBase(
      (args) => workspaceGit(workspace.path, args, index), workspace.baselineSha,
      { taskBranch: workspace.branch, runStartedAt: run.startedAt },
    );
    // The cap is characters on the wire; allow four UTF-8 bytes per character.
    const result = await workspaceGit(workspace.path, ['diff', '--no-ext-diff', '--no-textconv', base, '--'], index, DIFF_CAP * 4 + 4);
    if (!result.ok && !(result.overflow && result.stdout.length > DIFF_CAP)) throw new Error('Worker diff failed');
    return { workerId: run.id, baselineSha: workspace.baselineSha, diff: result.stdout.slice(0, DIFF_CAP), truncated: result.stdout.length > DIFF_CAP };
  } catch {
    throw new DelegationPolicyError('unavailable_diff', 'Owned worker diff unavailable: resource missing, unverified or unreadable');
  } finally { if (scratch) await rm(scratch, { recursive: true, force: true }); }
}
