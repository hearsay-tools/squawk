/**
 * The bundled automations feature (spec 2026-11-28-server-slots-and-bundled-automations,
 * hearsay-tools/squawk#4444): registers its CLI command (`automation`), project and workspace HTTP
 * route bundles, server lifecycle hook, `automations` capability, 3 agent tools, and launch part
 * solely through `SquawkPluginApi`. Nothing outside this folder imports it.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SquawkPluginApi } from '@hearsay-tools/squawk/plugin';
import { cockpitTaskTargetSchema } from '@hearsay-tools/squawk/plugin/contract/cockpit-items';
import { automationsEnabled } from './enabled.ts';
import { automationAgentTools } from './agent-tools.ts';
import { automationsCapability } from './capability.ts';
import { automationCliCommand } from './cli-command.ts';
import { automationsLaunchPart } from './launch-part.ts';
import { AutomationStore } from './store.ts';
import {
  automationChecksHttpRoute,
  automationsHttpRoute,
  automationsServerHook,
} from './server-plugin.ts';

function cleanRowLabelText(value: string, max: number): string {
  const clean = value.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').trim();
  const chars = [...clean];
  if (chars.length <= max) return clean;
  return `${chars.slice(0, max - 1).join('').trimEnd()}…`;
}

export {
  automationAgentTools,
  automationChecksHttpRoute,
  automationCliCommand,
  automationsCapability,
  automationsHttpRoute,
  automationsLaunchPart,
  automationsServerHook,
};

export default function setup(api: SquawkPluginApi): void {
  api.registerCliCommand(automationCliCommand);
  api.registerHttpRoute(automationsHttpRoute);
  api.registerHttpRoute(automationChecksHttpRoute);
  api.registerServerHook(automationsServerHook);
  api.registerCapability(automationsCapability);
  for (const tool of automationAgentTools) api.registerAgentTool(tool);
  api.registerLaunchPart(automationsLaunchPart);
  const source = import.meta.url.endsWith('.ts');
  const directory = fileURLToPath(new URL('.', import.meta.url));
  const entryPath = join(directory, source ? 'screen-src/index.tsx' : 'screen.mjs');
  const stylePath = join(directory, 'style.css');
  api.registerCockpitScreen({
    id: 'automations',
    scope: 'project',
    route: '/automations',
    title: 'Automations',
    entryPath,
    ...(!source && existsSync(stylePath) ? { stylePath } : {}),
    subRoutes: [
      { path: 'new', title: 'New automation' },
      { path: ':automationId', title: 'Edit automation', checkEntity: true },
      { path: ':automationId/log', checkEntity: true },
    ],
    entityExists(project, params, env) {
      if (!automationsEnabled(env)) return null;
      const id = params.automationId;
      return typeof id === 'string' && id.length > 0 ? AutomationStore.readNames(project.dataDir).has(id) : false;
    },
    workspaceEvents: ['automation-change'],
  });
  api.registerCockpitNavigation({
    id: 'automations', label: 'Automations', icon: 'zap', scope: 'project', order: 50, mobile: 'secondary',
    target: { kind: 'page', path: '/automations' }, enabled: automationsEnabled,
  });
  api.registerCockpitPageAction({
    id: 'github-setup-automations',
    page: '/github',
    label: 'Set up automations',
    order: 10,
    target: { kind: 'page', path: '/automations/new' },
    enabled: automationsEnabled,
  });
  api.registerCockpitTaskFilter({
    id: 'automations',
    label: 'Automations',
    emptyText: 'No automation started a task here.',
    order: 10,
    enabled: automationsEnabled,
    matches: (run) => run.automationId !== undefined,
  });
  api.registerCockpitTaskRowLabel({
    id: 'automation',
    order: 10,
    enabled: automationsEnabled,
    prepare(project) {
      const names = AutomationStore.readNames(project.dataDir);
      return (run) => {
        if (!run.automationId) return null;
        const raw = names.get(run.automationId) ?? run.automationId;
        const text = cleanRowLabelText(raw, 80);
        if (!text) return null;
        return {
          text,
          icon: 'zap',
          title: cleanRowLabelText(`Automation: ${raw}`, 160),
          sidebarMark: true,
          searchText: cleanRowLabelText(raw, 160),
        };
      };
    },
  });
  api.registerCockpitTaskLine({
    id: 'automation-origin',
    render({ automationId }, env) {
      if (!automationId) return null;
      const target = { kind: 'page', path: `/automations/${automationId}/log` } as const;
      if (!automationsEnabled(env) || !cockpitTaskTargetSchema.safeParse(target).success) {
        return { text: 'Launched by Automation' };
      }
      return { text: 'Launched by', link: { label: 'Automation', target } };
    },
  });
}
