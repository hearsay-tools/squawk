import { httpRoutesSealed, registerHttpRoute, sealHttpRoutes } from '../../core/http-route-registry.ts';
import { hostsHttpRoute } from './index.ts';

// Registers the bundled hosts HTTP route bundle and seals the HTTP route registry for tests that
// construct `createApp` directly without `bootRuntime()`. A later `bootRuntime()` in the same
// process registers the same object, which the registry ignores.
if (!httpRoutesSealed()) {
  registerHttpRoute(hostsHttpRoute);
  sealHttpRoutes();
}
