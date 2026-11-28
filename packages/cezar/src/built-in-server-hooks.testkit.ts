import './built-in-capabilities.testkit.ts';
import { registerBuiltInServerHooks } from './built-in-server-hooks.ts';
import { sealServerHooks } from './core/server-hook-registry.ts';

// Importing this module registers and seals the shipped server hooks for tests that construct
// `createApp` or `startServer` directly without calling `bootRuntime()`.
registerBuiltInServerHooks();
sealServerHooks();
