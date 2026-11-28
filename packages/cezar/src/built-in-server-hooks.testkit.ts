import './built-in-capabilities.testkit.ts';
import { registerServerHook, sealServerHooks, serverHooksSealed } from './core/server-hook-registry.ts';
import { automationsServerHook } from './features/automations/server-plugin.ts';

if (!serverHooksSealed()) {
  registerServerHook(automationsServerHook);
  sealServerHooks();
}
