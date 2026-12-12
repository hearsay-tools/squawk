import { registerBuiltInTools } from '../../built-in-tools.ts';
import { registerAgentTool } from '../../ci-wait/tool-registry.ts';
import { previewAgentTools } from './agent-tools.ts';

// Registers the bundled Preview agent tools (`squawk_preview_serve`, `squawk_preview_stop`) beside
// the core tools, as boot does. Import it before `ci-wait/tools.testkit.ts`, which seals the
// agent-tool registry, in a test that calls or lists them.
registerBuiltInTools();
for (const tool of previewAgentTools) registerAgentTool(tool);
