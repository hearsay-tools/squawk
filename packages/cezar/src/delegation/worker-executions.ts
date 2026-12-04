import { existsSync } from 'node:fs';
import type { DelegationState } from '@open-mercato/cezar-contract';
import type { WorkerProcessRecord } from '../core/process-stat.ts';
import type { SpawnScope } from '../core/spawn-scope.ts';
import { agentTmpDirMayExist } from '../runs/agent-tmpdir.ts';
import type { TaskScopeControl, WorkerExecutionRecords, WorkerExecutions } from '../runs/ports.ts';
import type { RunRecord } from '../runs/store.ts';
import type { WorkerExecution } from '../runs/worker-execution.ts';
import type { WorkerExecutionsFactory, WorkerExecutionsState } from '../runs/worker-executions-registry.ts';
import type { ScopeRecord } from '../task-scope/scope.ts';
import { updateWorkerIdentity, workerExecutionIdentitySchema, writeWorkerIdentity } from '../core/execution-identity.ts';
import { workerDeletionProof } from './worker-deletion-proof.ts';

/**
 * Worker-specific private execution identity (`.identity.json`) and deletion proof
 * (`workerDeletionEvidence`), delegating `.execution.json`, `.processes.json`, `.scope.json`
 * and `TaskScopes` storage to core `runs/task-executions.ts` (`store.taskExecutions`, E4 S2).
 * Leaves `.identity.json` and `workerDeletionEvidence` in `delegation/` until E5.
 */
export class WorkerExecutionsTopic implements WorkerExecutions, WorkerExecutionRecords {
  /** Shared `TaskScopes` instance from `store.taskExecutions` (one keeper map per store). */
  readonly scopes: TaskScopeControl;

  constructor(private readonly dataDir: string, private readonly state: WorkerExecutionsState) {
    this.scopes = state.taskExecutions.scopes;
  }

  /** Private process-generation evidence; never part of run JSON or SSE. */
  identityPath(id: string, write = false): string {
    return this.executionPath(id, write).replace(/\.execution\.json$/, '.identity.json');
  }

  /** Checked against the worker identity schema, then written once (`writeWorkerIdentity`). */
  writeWorkerIdentity(id: string, identity: unknown): void {
    writeWorkerIdentity(this, id, workerExecutionIdentitySchema.parse(identity));
  }

  /** Atomically update an existing worker identity (same-runner model/effort override). */
  updateWorkerIdentity(id: string, identity: unknown): void {
    updateWorkerIdentity(this, id, workerExecutionIdentitySchema.parse(identity));
  }

  executionPath(id: string, write = false): string {
    return this.state.taskExecutions.executionPath(id, write);
  }

  readWorkerExecution(id: string): WorkerExecution | undefined {
    return this.state.taskExecutions.readTaskExecution(id);
  }

  writeWorkerExecution(id: string, proof: WorkerExecution, fresh = false): void {
    this.state.taskExecutions.writeTaskExecution(id, proof, fresh);
  }

  workerResourcesSafe(id: string, generation: string, resourceId: string): boolean {
    return this.state.taskExecutions.taskResourcesSafe(id, generation, resourceId);
  }

  workerResourceHolders(id: string, generation: string, resourceId: string,
    opts: { admittingQueued?: boolean } = {}): 'safe' | number[] {
    return this.state.taskExecutions.taskResourceHolders(id, generation, resourceId, opts);
  }

  retainWorkerScratchCleanup(id: string): void {
    this.state.taskExecutions.retainTaskScratchCleanup(id);
  }

  workerScratchResourcesSafe(id: string, generation: string, resourceId: string): boolean {
    return this.state.taskExecutions.taskScratchResourcesSafe(id, generation, resourceId);
  }

  commitWorkerExecutionStart(id: string): string {
    return this.state.taskExecutions.commitTaskExecutionStart(id, { subject: 'worker' });
  }

  processesPath(id: string, write = false): string {
    return this.state.taskExecutions.processesPath(id, write);
  }

  readWorkerProcesses(id: string, generation: string): WorkerProcessRecord | 'absent' | 'unknown' {
    return this.state.taskExecutions.readTaskProcesses(id, generation);
  }

  scopePath(id: string, write = false): string {
    return this.state.taskExecutions.scopePath(id, write);
  }

  readWorkerScope(id: string): ScopeRecord | 'absent' | 'unknown' {
    return this.state.taskExecutions.readTaskScope(id);
  }

  writeWorkerScope(id: string, record: ScopeRecord): void {
    this.state.taskExecutions.writeTaskScope(id, record);
  }

  spawnScope(id: string, opts?: { recordExecutionProcess?: boolean }): SpawnScope | undefined {
    return this.state.taskExecutions.spawnScope(id, opts);
  }

  appendWorkerProcess(id: string, generation: string, pid: number, pgid?: number): boolean {
    return this.state.taskExecutions.appendTaskProcess(id, generation, pid, pgid);
  }

  commitWorkerExecutionComplete(id: string, generation: string, opts: { interrupted?: boolean } = {}): boolean {
    return this.state.taskExecutions.commitTaskExecutionComplete(id, generation, opts);
  }

  /** A deleted child's receipt replaces the private proof only after the deletion checkpoint. */
  workerDeletionEvidence(id: string): boolean {
    const child = this.state.peek(id);
    if (child?.delegation?.role !== 'worker' || child.delegation.workspace.ownerRunId !== id ||
      child.delegation.destroy?.phase !== 'complete' || child.delegation.destroy.remaining.length ||
      !['review', 'done', 'failed', 'cancelled'].includes(child.status)) return false;
    return this.workerDeletionResult(id, child as RunRecord & { delegation: Extract<DelegationState, { role: 'worker' }> });
  }

  private workerDeletionResult(id: string, child: RunRecord & { delegation: Extract<DelegationState, { role: 'worker' }> }): boolean {
    const parent = this.state.peek(child.delegation.parentRunId);
    if (parent?.delegation?.role !== 'root' || parent.delegation.historyDeletion) return false;
    const receipt = parent.delegation.receipts.find(entry => entry.workerId === id);
    const result = this.state.workerResults.readWorkerResult(parent.id, id);
    if (!receipt || !result?.settled || result.cleanup !== 'complete' || result.status !== child.status ||
      result.revision !== (child.delegation.executionRevision ?? 0)) return false;
    const { state: _state, ...workspace } = result.workspace;
    if (JSON.stringify(workspace) !== JSON.stringify(child.delegation.workspace)) return false;
    return workerDeletionProof(receipt.deletion, result.revision, workspace.resourceId, {
      readProof: () => this.readWorkerExecution(id), resourcesSafe: generation => this.workerResourcesSafe(id, generation, workspace.resourceId),
      scratchMayExist: () => agentTmpDirMayExist(this.dataDir, id), executionExists: () => existsSync(this.executionPath(id)),
    });
  }
}

/** The factory `registerBuiltInRunSlots()` registers. */
export const createWorkerExecutions: WorkerExecutionsFactory = (dataDir, state) => new WorkerExecutionsTopic(dataDir, state);

/** The store's worker executions with their feature types: the scope backend and its stop. */
export function workerExecutionsOf(store: { readonly workerExecutions: WorkerExecutions }): WorkerExecutionsTopic {
  const topic = store.workerExecutions;
  if (!(topic instanceof WorkerExecutionsTopic)) throw new Error('This store holds no built-in worker executions.');
  return topic;
}
