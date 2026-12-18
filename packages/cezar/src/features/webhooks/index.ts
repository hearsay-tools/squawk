/**
 * The bundled webhooks feature (spec 2026-11-30-task-file-store-and-bundled-webhooks-reports,
 * Decision 5, hearsay-tools/squawk#4569): registers its CLI command (`webhook`), launch part
 * (`webhooks`, order 20), project and workspace HTTP route bundles, server lifecycle hook, and
 * `webhooks` capability solely through `SquawkPluginApi`. Nothing outside this folder imports it.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { destinations, setNotification } from './routes.ts';
import type { CockpitTaskActionDefinition, SquawkPluginApi } from '@hearsay-tools/squawk/plugin';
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
  api.registerCockpitComponent({
    id: 'webhooks-handoff', place: 'task-dialog', title: 'Hand off', entryPath, exportName: 'HandoffDialog',
    ...(!source && existsSync(stylePath) ? { stylePath } : {}),
  });
  api.registerCockpitTaskAction({
    id: 'webhooks', order: 10, actions,
    handlers: {
      'stop-notify': async (project, run) => {
        if (!setNotification(project, run.id, false)) throw new Error('Task not found');
      },
    },
  });
  api.registerCockpitSettingsField({ id: 'webhooks', section: 'project-general', order: 10, kind: 'component', componentId: 'webhooks' });
}

function destination(url: string) {
  try {
    const parsed = new URL(url);
    return parsed.host + parsed.pathname.replace(/\/$/, '');
  } catch { return ''; }
}

function singleLine(text: string, limit: number) {
  return [...text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')].slice(0, limit).join('').trim();
}

const requestKind = 'request' as const;
const actions: CockpitTaskActionDefinition['actions'] = async (project, run) => {
  const note = run.notify === true;
  const stop = note ? [{
    id: 'handoff-stop', order: 20, label: 'Stop notifying', icon: 'bell-off',
    action: { kind: requestKind, actionId: 'stop-notify', successToast: 'Stopped notifying the webhook' },
  }] : [];
  const targets = await destinations(project);
  if (!targets.length) return stop;
  const names = targets.map(target => target.name);
  const summary = names.length <= 2 ? names.join(' and ')
    : `${names[0]}, ${names[1]} and ${names.length === 3 ? names[2] : `${names.length - 2} more`}`;
  const meta = singleLine(summary, 80) || 'Task webhook';
  const lines = targets.map(t => singleLine(`${t.name}: ${destination(t.url)}`, 240));
  const metaTitle = singleLine(lines.join('; '), 240);
  const tooltip = [...lines.join('\n')].slice(0, 240).join('');
  return [{
    id: note ? 'handoff-note' : 'handoff', order: 10, icon: 'send', meta, metaTitle,
    label: note ? 'Send a note…' : 'Hand off to webhook…',
    action: {
      kind: 'dialog', componentId: 'webhooks-handoff', dialogSlot: 'handoff-dialog',
      title: note ? `Send a note to the webhook${names.length > 1 ? 's' : ''}` : 'Hand off to webhook',
      payload: { mode: note ? 'note' : 'handoff', names: summary, multiple: names.length > 1, destinations: tooltip },
    },
  }, ...stop];
};
