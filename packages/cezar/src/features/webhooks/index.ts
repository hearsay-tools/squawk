/**
 * The bundled webhooks feature (spec 2026-11-30-task-file-store-and-bundled-webhooks-reports,
 * Decision 5, hearsay-tools/squawk#4569): registers its CLI command (`webhook`), launch part
 * (`webhooks`, order 20), project and workspace HTTP route bundles, server lifecycle hook, and
 * `webhooks` capability solely through `SquawkPluginApi`. Nothing outside this folder imports it.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { SquawkPluginApi } from '@hearsay-tools/squawk/plugin';
import { webhooksCapability } from './capability.ts';
import { webhooksCliCommand } from './cli-command.ts';
import { webhooksLaunchPart } from './launch-part.ts';
import {
  agentWebhooksHttpRoute,
  projectWebhooksHttpRoute,
  webhooksServerHook,
} from './server-plugin.ts';

export {
  agentWebhooksHttpRoute,
  projectWebhooksHttpRoute,
  webhooksCapability,
  webhooksCliCommand,
  webhooksLaunchPart,
  webhooksServerHook,
};

export default function setup(api: SquawkPluginApi): void {
  api.registerCliCommand(webhooksCliCommand);
  api.registerLaunchPart(webhooksLaunchPart);
  api.registerHttpRoute(agentWebhooksHttpRoute);
  api.registerHttpRoute(projectWebhooksHttpRoute);
  api.registerServerHook(webhooksServerHook);
  api.registerCapability(webhooksCapability);
  const source = import.meta.url.endsWith('.ts');
  const entryPath = fileURLToPath(new URL(source ? './screen-src/components.tsx' : './components.mjs', import.meta.url));
  const stylePath = fileURLToPath(new URL('./components.css', import.meta.url));
  api.registerCockpitComponent({
    id: 'webhooks', place: 'settings-field', title: 'Webhooks', entryPath, exportName: 'ProjectWebhooksField',
    ...(!source && existsSync(stylePath) ? { stylePath } : {}),
  });
  api.registerCockpitSettingsField({ id: 'webhooks', section: 'project-general', order: 10, kind: 'component', componentId: 'webhooks' });
}
