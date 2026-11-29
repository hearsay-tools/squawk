import './capability.testkit.ts';
import { registerServerHook, sealServerHooks, serverHooksSealed } from '../../core/server-hook-registry.ts';
import { automationsServerHook } from './server-plugin.ts';

// Registers the bundled automations server hook (and capability) and seals the server-hook
// registry, as boot does. Import it before `core-registries.testkit.ts` in a test whose app runs
// the automations coordinator, scheduler or search labels.
if (!serverHooksSealed()) {
  registerServerHook(automationsServerHook);
  sealServerHooks();
}
