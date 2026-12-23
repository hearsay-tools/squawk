import { httpRoutesSealed, registerHttpRoute, sealHttpRoutes } from '../../core/http-route-registry.ts';
import { activityHttpRoute } from './routes.ts';

// Registers the bundled Activity HTTP route bundle and seals the HTTP route registry, for tests
// that construct `createApp` directly without `bootRuntime()`.
if (!httpRoutesSealed()) {
  registerHttpRoute(activityHttpRoute);
  sealHttpRoutes();
}
