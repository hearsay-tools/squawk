import { registerBuiltInCliCommands } from '../../built-in-cli-commands.ts';
import { registerBuiltInTools } from '../../built-in-tools.ts';
import { registerAgentTool } from '../../ci-wait/tool-registry.ts';
import { registerCapability } from '../../core/capability-registry.ts';
import { registerCliCommand } from '../../core/cli-registry.ts';
import { registerLaunchPart } from '../../core/launch-registry.ts';
import { registerTaskSpawnGate } from '../../core/task-spawn-registry.ts';
import { sessionTaskStartAgentTool } from '../../task-cli/task-tools.ts';
import { workerCliCommand } from './index.ts';
import { workersLaunchPart } from './launch-part.ts';
import { workersCapability, workersTaskSpawnGate } from './task-spawn.ts';

// Registers what the bundled workers feature adds, as its setup does: `hsq worker`,
// `workers:spawn` task-spawn gate, session `task_start` tool, `workers` capability, and the
// `workers` launch part. Import before testkits that seal those registries (`cli-boot.testkit.ts`,
// `built-in-launch-parts.testkit.ts`, `core-registries.testkit.ts`).
registerBuiltInCliCommands();
registerCliCommand(workerCliCommand);
registerBuiltInTools();
registerAgentTool(sessionTaskStartAgentTool);
registerTaskSpawnGate(workersTaskSpawnGate);
registerCapability(workersCapability);
registerLaunchPart(workersLaunchPart);
