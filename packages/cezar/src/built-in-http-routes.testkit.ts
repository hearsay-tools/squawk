import './built-in-server-hooks.testkit.ts';
import { registerHttpRoute, sealHttpRoutes } from './core/http-route-registry.ts';
import { automationChecksHttpRoute, automationsHttpRoute } from './features/automations/server-plugin.ts';
import { mcpHttpRoute } from './features/mcp/index.ts';

// Importing this module registers and seals the shipped bundled HTTP routes (`automations` and
// `mcp`) for tests that construct `createApp` directly without calling `bootRuntime()`. A later
// `bootRuntime()` in the same process sees the same object references as idempotent.
registerHttpRoute(automationsHttpRoute);
registerHttpRoute(automationChecksHttpRoute);
registerHttpRoute(mcpHttpRoute);
sealHttpRoutes();
