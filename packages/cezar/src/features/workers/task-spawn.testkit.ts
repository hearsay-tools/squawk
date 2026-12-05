import { registerBuiltInTools } from '../built-in-tools.ts';
import { registerDelegationTaskSpawnGate } from './provision.ts';
import { sealTaskSpawnGates, taskSpawnGatesSealed } from '../core/task-spawn-registry.ts';

// Registers built-in tools first (matching `boot.ts` order), then registers and seals the
// delegation task-spawn gate and its session `task_start` agent tool before
// `built-in-run-slots.testkit.ts` or `ci-wait/tools.testkit.ts` seals the agent-tool registry.
registerBuiltInTools();
if (!taskSpawnGatesSealed()) {
  registerDelegationTaskSpawnGate();
  sealTaskSpawnGates();
}
