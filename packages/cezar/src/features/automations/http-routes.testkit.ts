import './server-hook.testkit.ts';
import { httpRoutesSealed, registerHttpRoute, sealHttpRoutes } from '../../core/http-route-registry.ts';
import { automationChecksHttpRoute, automationsHttpRoute } from './server-plugin.ts';

// Registers the bundled automations HTTP routes (with its server hook and capability) and seals the
// HTTP route registry, for tests that construct `createApp` directly without `bootRuntime()`. A
// later `bootRuntime()` in the same process registers the same objects, which the registry ignores.
if (!httpRoutesSealed()) {
  registerHttpRoute(automationsHttpRoute);
  registerHttpRoute(automationChecksHttpRoute);
  sealHttpRoutes();
}
