import './built-in-server-hooks.testkit.ts';
import { registerBuiltInHttpRoutes } from './built-in-http-routes.ts';
import { registerHttpRoute, sealHttpRoutes } from './core/http-route-registry.ts';
import { mcpHttpRoute } from './features/mcp/index.ts';

// Importing this module registers and seals the shipped HTTP routes (including bundled `mcp`) for
// tests that construct `createApp` directly without calling `bootRuntime()`. A later `bootRuntime()`
// in the same process sees the same object references as idempotent.
registerBuiltInHttpRoutes();
registerHttpRoute(mcpHttpRoute);
sealHttpRoutes();
