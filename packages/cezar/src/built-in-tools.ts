import { coreAgentTools } from './built-in-tool-definitions.ts';
import { ownHistoryAgentTools } from './task-cli/history-tools.ts';
import { sessionTaskAgentTools } from './task-cli/task-tools.ts';
import { registerAgentTool } from './ci-wait/tool-registry.ts';
export { sealAgentTools as sealBuiltInTools } from './ci-wait/tool-registry.ts';
/** Shell boot registers every built-in before the caller seals the registry. Bundled features add theirs through the plugin API. */
export function registerBuiltInTools(): void {
  for (const tool of [...coreAgentTools, ...ownHistoryAgentTools, ...sessionTaskAgentTools]) registerAgentTool(tool);
}
