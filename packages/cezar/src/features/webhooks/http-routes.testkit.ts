import './server-hook.testkit.ts';
import { httpRoutesSealed, registerHttpRoute, sealHttpRoutes } from '../../core/http-route-registry.ts';
import { agentWebhooksHttpRoute, projectWebhooksHttpRoute } from './server-plugin.ts';

// Registers the bundled webhooks HTTP routes (with its server hook and capability) and seals the
// HTTP route registry, for tests that construct `createApp` directly without `bootRuntime()`.
if (!httpRoutesSealed()) {
  registerHttpRoute(agentWebhooksHttpRoute);
  registerHttpRoute(projectWebhooksHttpRoute);
  sealHttpRoutes();
}
