import { httpRoutesSealed, registerHttpRoute } from '../../core/http-route-registry.ts';
import { agentWebhooksHttpRoute, projectWebhooksHttpRoute } from './server-plugin.ts';

// Registers the bundled webhooks HTTP route bundles without sealing, for tests that combine them
// with other feature HTTP route testkits before sealing.
if (!httpRoutesSealed()) {
  registerHttpRoute(agentWebhooksHttpRoute);
  registerHttpRoute(projectWebhooksHttpRoute);
}
