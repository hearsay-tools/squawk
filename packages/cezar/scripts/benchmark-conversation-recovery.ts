/** From packages/cezar: node --import tsx scripts/benchmark-conversation-recovery.ts
 * Time the conversation sweep only, on reopened stores, after repair and verification. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { prepareBenchmarkRuntime } from './benchmark-runtime.ts';
import { benchmarkHome, prepareBenchmarkEnv } from './benchmark-home.ts';
import { noRunners } from '../src/core/runners-under-test.testkit.ts';
import { seedSettledFamily } from '../src/workflows/delegation-reconcile.testkit.ts';

prepareBenchmarkRuntime();
const ownHome = prepareBenchmarkEnv();
const { RunStore } = await import('../src/runs/store.ts');
const { RunManager } = await import('../src/workflows/run.ts');
const { FamilyReconciler } = await import('../src/workflows/run/family-reconciler.ts');
const { acquireCiResources } = await import('../src/ci-wait/resources.ts');
const home = benchmarkHome((await import('../src/home/resolve.ts')).resolveHome({ purpose: 'cli' }));
const root = mkdtempSync(join(tmpdir(), 'squawk-recovery-'));
const dataDir = join(root, '.ai/squawk');
const count = 300;
const sweep = FamilyReconciler.prototype.reconcileRecoveryWorkerFamilies;
FamilyReconciler.prototype.reconcileRecoveryWorkerFamilies = async function () {
  const start = performance.now();
  const cpu = process.cpuUsage();
  await sweep.call(this);
  const { user, system } = process.cpuUsage(cpu);
  console.log({ cpuMs: (user + system) / 1000, wallMs: performance.now() - start });
};
try {
  const seed = RunStore.open(dataDir);
  for (let i = 0; i < count; i++) {
    const { workerId } = seedSettledFamily(seed, root);
    const generation = seed.taskExecutions.commitTaskExecutionStart(workerId, { subject: 'worker' });
    if (!seed.taskExecutions.commitTaskExecutionComplete(workerId, generation)) throw new Error('incomplete worker');
  }
  seed.close();
  for (const phase of ['repair', 'verify', 'sample 1', 'sample 2', 'sample 3']) {
    const store = RunStore.open(dataDir, { keepLive: true });
    const manager = new RunManager(store, root, { home, createRunner: noRunners, acquireCiResources });
    await store.transcriptFacts.factsWarmIdle();
    let prepared = 0;
    const prepare = store.transcriptFacts.prepareRecoveryFacts.bind(store.transcriptFacts);
    store.transcriptFacts.prepareRecoveryFacts = id => { if (id) prepared++; return prepare(id); };
    await manager.recover();
    console.log({ phase, count, prepared });
    manager.dispose();
    store.close();
  }
} finally {
  rmSync(root, { recursive: true, force: true });
  if (ownHome) rmSync(ownHome, { recursive: true, force: true });
}
