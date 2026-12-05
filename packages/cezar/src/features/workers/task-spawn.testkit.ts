import { registerBuiltInTools } from '../../built-in-tools.ts';
import { registerAgentTool } from '../../ci-wait/tool-registry.ts';
import { registerTaskSpawnGate, sealTaskSpawnGates, taskSpawnGatesSealed } from '../../core/task-spawn-registry.ts';
import { sessionTaskStartAgentTool } from '../../task-cli/task-tools.ts';
import { workersTaskSpawnGate } from './task-spawn.ts';

// Registers built-in tools first (matching `boot.ts` order), then registers and seals the
// bundled workers task-spawn gate and its session `task_start` agent tool before
// `built-in-run-slots.testkit.ts` or `ci-wait/tools.testkit.ts` seals the agent-tool registry.
registerBuiltInTools();
if (!taskSpawnGatesSealed()) {
  registerTaskSpawnGate(workersTaskSpawnGate);
  registerAgentTool(sessionTaskStartAgentTool);
  sealTaskSpawnGates();
}
