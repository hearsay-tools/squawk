/**
 * The bundled automations feature (spec 2026-11-28-server-slots-and-bundled-automations,
 * hearsay-tools/squawk#4444): registers its CLI command (`automation`), project and workspace HTTP
 * route bundles, server lifecycle hook, `automations` capability, 3 agent tools, and launch part
 * solely through `SquawkPluginApi`. Nothing outside this folder imports it.
 */
import type { SquawkPluginApi } from '@hearsay-tools/squawk/plugin';
import { automationAgentTools } from './agent-tools.ts';
import { automationsCapability } from './capability.ts';
import { automationCliCommand } from './cli-command.ts';
import { automationsLaunchPart } from './launch-part.ts';
import {
  automationChecksHttpRoute,
  automationsHttpRoute,
  automationsServerHook,
} from './server-plugin.ts';

export {
  automationAgentTools,
  automationChecksHttpRoute,
  automationCliCommand,
  automationsCapability,
  automationsHttpRoute,
  automationsLaunchPart,
  automationsServerHook,
};

export default function setup(api: SquawkPluginApi): void {
  api.registerCliCommand(automationCliCommand);
  api.registerHttpRoute(automationsHttpRoute);
  api.registerHttpRoute(automationChecksHttpRoute);
  api.registerServerHook(automationsServerHook);
  api.registerCapability(automationsCapability);
  for (const tool of automationAgentTools) api.registerAgentTool(tool);
  api.registerLaunchPart(automationsLaunchPart);
}
