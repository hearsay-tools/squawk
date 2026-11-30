import { httpRoutesSealed, registerHttpRoute } from '../../core/http-route-registry.ts';
import { reportsHttpRoute } from './routes.ts';

// Registers the bundled reports HTTP route bundle without sealing, for tests that combine it with
// another feature's HTTP route testkit before sealing.
if (!httpRoutesSealed()) {
  registerHttpRoute(reportsHttpRoute);
}
