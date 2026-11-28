import '../built-in-wait-kinds.testkit.ts';
import { registerBuiltInTools, sealBuiltInTools } from '../built-in-tools.ts';
import { automationAgentTools } from '../features/automations/agent-tools.ts';
import { registerAgentTool } from './tool-registry.ts';

registerBuiltInTools();
for (const tool of automationAgentTools) registerAgentTool(tool);
sealBuiltInTools();
