import { registerBuiltInTools } from '../../built-in-tools.ts';
import { registerAgentTool } from '../../ci-wait/tool-registry.ts';
import { hasTaskSpawnGate, registerTaskSpawnGate, sealTaskSpawnGates, taskSpawnGatesSealed } from '../../core/task-spawn-registry.ts';
import { sessionTaskStartAgentTool } from '../../task-cli/task-tools.ts';
import { workersTaskSpawnGate } from './task-spawn.ts';

// Registers built-in tools first (matching `boot.ts` order), then registers and seals the
// bundled workers task-spawn gate and its session `task_start` agent tool. Must be imported
// before `core-registries.testkit.ts`, `built-in-run-slots.testkit.ts`, or `ci-wait/tools.testkit.ts`.
registerBuiltInTools();
if (!taskSpawnGatesSealed()) {
  registerTaskSpawnGate(workersTaskSpawnGate);
  registerAgentTool(sessionTaskStartAgentTool);
  sealTaskSpawnGates();
} else if (!hasTaskSpawnGate()) {
  throw new Error('features/workers/task-spawn.testkit.ts must be imported before core-registries.testkit.ts seals task-spawn gates.');
}
