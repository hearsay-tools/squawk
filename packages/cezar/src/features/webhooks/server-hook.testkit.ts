import './capability.testkit.ts';
import { registerServerHook, sealServerHooks, serverHooksSealed } from '../../core/server-hook-registry.ts';
import { webhooksServerHook } from './server-plugin.ts';

// Registers the bundled webhooks server hook (and capability) and seals the server-hook registry,
// as boot does. Import it before `core-registries.testkit.ts` in a test whose app delivers task
// webhooks.
if (!serverHooksSealed()) {
  registerServerHook(webhooksServerHook);
  sealServerHooks();
}
