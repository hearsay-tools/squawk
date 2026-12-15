/**
 * The bundled reports feature (spec 2026-11-30-task-file-store-and-bundled-webhooks-reports,
 * Decision 4, hearsay-tools/squawk#4568): registers its project HTTP route bundle (`GET /reports`,
 * `GET /reports/state`), `reports:project:<id>` live topic, server lifecycle hook, and `reports`
 * capability solely through `SquawkPluginApi`. Nothing outside this folder imports it.
 */
import type { SquawkPluginApi } from '@hearsay-tools/squawk/plugin';
import { reportsCapability } from './capability.ts';
import { reportsLiveTopic } from './live-topic.ts';
import { reportsHttpRoute } from './routes.ts';
import { reportsServerHook } from './server-hook.ts';
import { reportsCockpitModule } from './module.ts';

export {
  reportsCapability,
  reportsHttpRoute,
  reportsLiveTopic,
  reportsServerHook,
};

export default function setup(api: SquawkPluginApi): void {
  api.registerHttpRoute(reportsHttpRoute);
  api.registerLiveTopic(reportsLiveTopic);
  api.registerServerHook(reportsServerHook);
  api.registerCapability(reportsCapability);
  api.registerCockpitModule(reportsCockpitModule);
  api.registerCockpitNavigation({
    id: 'reports', label: 'Reports', icon: 'file-text', scope: 'project', order: 80,
    target: { kind: 'page', path: '/reports' },
  });
}
