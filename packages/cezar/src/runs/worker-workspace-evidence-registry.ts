import type { WorkerChangeReport, WorkerDestroy, WorkerWorkspace } from '@open-mercato/cezar-contract';
import { createSingleRegistry } from '../core/registry.ts';
import type { RunRecord } from './store.ts';

/**
 * Worker-specific workspace evidence operations owned by `delegation/` (E2 hearsay-tools/squawk#4629).
 * Core result building (`runs/task-result-builder.ts`) asks this registry for worker runs so `runs/`
 * imports nothing from `delegation/` (ADR 0065). Non-worker tasks never read this registry.
 *
 * Fail closed: building a worker result without an injected or registered adapter throws before
 * any side effect, naming the missing registration.
 */
export interface WorkerWorkspaceEvidenceAdapter {
  workspaceDirectoryRemoved(
    workspace: Pick<WorkerWorkspace, 'kind'>,
    remaining: readonly WorkerDestroy['remaining'][number][],
  ): boolean;
  noDiff(run: RunRecord): string | undefined;
  readHead(repoRoot: string, run: RunRecord): Promise<string>;
  readDiff(repoRoot: string, run: RunRecord): Promise<{ diff: string; truncated: boolean }>;
  changeReport(
    dataDir: string,
    run: RunRecord,
    target: { generation: string | undefined; settled: boolean },
  ): Promise<WorkerChangeReport | undefined>;
}

const registry = createSingleRegistry<WorkerWorkspaceEvidenceAdapter>({
  name: 'No worker-workspace-evidence adapter is registered (worker-workspace-evidence registry)',
  bootHint: 'call registerBuiltInRunSlots(), then sealBuiltInRunSlots(), or pass workerWorkspace explicitly in this test.',
});

/** Register the worker workspace evidence adapter before sealing at boot. */
export function registerWorkerWorkspaceEvidence(adapter: WorkerWorkspaceEvidenceAdapter): void {
  registry.register(adapter);
}

export function sealWorkerWorkspaceEvidence(): void {
  registry.seal();
}

export function workerWorkspaceEvidenceSealed(): boolean {
  return registry.isSealed();
}

/** Passive cold inspection: an unsealed adapter cannot be used yet. */
export function workerWorkspaceEvidenceRegistered(): boolean {
  return registry.isSealed() && registry.has();
}

/** Fail closed before boot seals the registry, and when boot supplied no adapter. */
export function workerWorkspaceEvidenceAdapter(): WorkerWorkspaceEvidenceAdapter {
  return registry.get();
}
