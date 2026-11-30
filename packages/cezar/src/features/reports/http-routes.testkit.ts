import { httpRoutesSealed, registerHttpRoute, sealHttpRoutes } from '../../core/http-route-registry.ts';
import { reportsHttpRoute } from './routes.ts';

// Registers the bundled reports HTTP route bundle and seals the HTTP route registry for tests that
// construct `createApp` directly without `bootRuntime()`.
if (!httpRoutesSealed()) {
  registerHttpRoute(reportsHttpRoute);
  sealHttpRoutes();
}
