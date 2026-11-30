import { httpRoutesSealed, registerHttpRoute, sealHttpRoutes } from '../../core/http-route-registry.ts';
import { hostGatewayHttpRoute } from './gateway-routes.ts';
import { hostsHttpRoute } from './index.ts';

// Registers the bundled hosts HTTP routes (bundle + gateway) and seals the HTTP route registry
// for tests that construct `createApp` directly without `bootRuntime()`. A later `bootRuntime()`
// in the same process registers the same objects, which the registry ignores.
if (!httpRoutesSealed()) {
  registerHttpRoute(hostsHttpRoute);
  registerHttpRoute(hostGatewayHttpRoute);
  sealHttpRoutes();
}
