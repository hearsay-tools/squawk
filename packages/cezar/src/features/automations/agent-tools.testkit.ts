import { registerBuiltInTools } from '../../built-in-tools.ts';
import { registerAgentTool } from '../../ci-wait/tool-registry.ts';
import { automationAgentTools } from './agent-tools.ts';

// Registers the bundled automations agent tools (`squawk_automation`, `squawk_schedule_task`,
// `squawk_scheduled_tasks`) after the core tools, as boot does. Import it before
// `ci-wait/tools.testkit.ts`, which seals the agent-tool registry, in a test that calls or lists
// them.
registerBuiltInTools();
for (const tool of automationAgentTools) registerAgentTool(tool);
