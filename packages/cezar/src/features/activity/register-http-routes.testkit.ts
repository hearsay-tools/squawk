import { httpRoutesSealed, registerHttpRoute } from '../../core/http-route-registry.ts';
import { activityHttpRoute } from './routes.ts';

// Registers the bundled Activity HTTP route bundle without sealing, for tests that construct
// `createApp` directly without `bootRuntime()` and combine it with another feature's HTTP route
// testkit, which seals.
if (!httpRoutesSealed()) {
  registerHttpRoute(activityHttpRoute);
}
