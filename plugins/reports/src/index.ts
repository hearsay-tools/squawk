/**
 * The bundled reports feature (spec 2026-11-30-task-file-store-and-bundled-webhooks-reports,
 * Decision 4, hearsay-tools/squawk#4568): registers its project HTTP route bundle (`GET /reports`,
 * `GET /reports/state`), `reports:project:<id>` live topic, server lifecycle hook, and `reports`
 * capability and screen solely through `SquawkPluginApi`. Nothing outside this package imports it.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SquawkPluginApi } from '@hearsay-tools/squawk/plugin';
import { reportsCapability } from './capability.ts';
import { reportsLiveTopic } from './live-topic.ts';
import { reportsIndex } from './reports-index.ts';
import { ReportsWatch, reportMetadataKey } from './reports-watch.ts';
import { reportsHttpRoute } from './routes.ts';
import { reportsServerHook } from './server-hook.ts';

export {
  reportsCapability,
  reportsHttpRoute,
  reportsLiveTopic,
  reportsServerHook,
  ReportsWatch,
  reportMetadataKey,
};

export default function setup(api: SquawkPluginApi): void {
  api.registerHttpRoute(reportsHttpRoute);
  api.registerLiveTopic(reportsLiveTopic);
  api.registerServerHook(reportsServerHook);
  api.registerCapability(reportsCapability);
  const source = import.meta.url.endsWith('.ts');
  const entryPath = fileURLToPath(new URL(source ? './screen/index.tsx' : './screen.mjs', import.meta.url));
  const stylePath = fileURLToPath(new URL('./style.css', import.meta.url));
  api.registerCockpitScreen({
    id: 'reports', scope: 'project', route: '/reports', title: 'Reports', entryPath,
    ...(!source && existsSync(stylePath) ? { stylePath } : {}),
  });
  api.registerCockpitNavigation({
    id: 'reports', label: 'Reports', icon: 'file-text', scope: 'project', order: 80,
    target: { kind: 'page', path: '/reports' },
  });
  api.registerCockpitTaskTab({
    id: 'reports',
    order: 10,
    groupLabel: 'Reports',
    icon: 'file-text',
    targetKind: 'artifact',
    tabs(project, run) {
      if (project.store.unavailable) return [];
      return reportsIndex(project.store).taskTabs(run.id);
    },
    watch(project) {
      if (project.store.unavailable) return undefined;
      return reportsIndex(project.store).watch();
    },
  });
}
