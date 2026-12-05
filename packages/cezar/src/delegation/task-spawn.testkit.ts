import { registerDelegationTaskSpawnGate } from './provision.ts';
import { sealTaskSpawnGates, taskSpawnGatesSealed } from '../core/task-spawn-registry.ts';

// Registers and seals the delegation task-spawn gate and its session `task_start` agent tool
// before `built-in-run-slots.testkit.ts` or `ci-wait/tools.testkit.ts` seals the agent-tool
// registry. Import this before any testkit that seals agent tools.
if (!taskSpawnGatesSealed()) {
  registerDelegationTaskSpawnGate();
  sealTaskSpawnGates();
}
