/**
 * The bundled workers feature (spec 2026-12-03-task-actors Decision 4):
 * - task-spawn gate (`workers:spawn`, with worker workspace planner/context/port)
 * - session `task_start` tool
 * - thin `hsq worker` CLI over `/runs*`
 * - `workers` capability (for cockpit gating)
 * - `workers` launch prompt part (`order: 20`)
 *
 * Registers solely through `SquawkPluginApi`; nothing outside this folder imports it.
 */
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { CliCommandDefinition, SquawkPluginApi } from '@hearsay-tools/squawk/plugin';
import { sessionTaskStartAgentTool } from '../../task-cli/task-tools.ts';
import { workersLaunchPart } from './launch-part.ts';
import { workersCapability, workersTaskSpawnGate } from './task-spawn.ts';

/** `hsq worker`: thin CLI over the task API (`/runs*`). */
export const workerCliCommand: CliCommandDefinition = {
  name: 'worker',
  usage: ["  hsq worker                manage owned workers (see: worker --help)"],
  parseMode: 'subcommand',
  homeMode: 'none',
  runtimeMode: argv => argv.length === 0 || argv.some(arg => arg === '--help' || arg === '-h') || argv[0] === 'help' || argv[0] === 'spawn',
  load: async () => (await import('./cli.ts')).runWorkerCommand,
};

export default function setup(api: SquawkPluginApi): void {
  api.registerCliCommand(workerCliCommand);
  api.registerTaskSpawnGate(workersTaskSpawnGate);
  api.registerAgentTool(sessionTaskStartAgentTool);
  api.registerCapability(workersCapability);
  api.registerLaunchPart(workersLaunchPart);
  const source = import.meta.url.endsWith('.ts');
  const entryPath = fileURLToPath(new URL(source ? './screen-src/components.tsx' : './components.mjs', import.meta.url));
  const stylePath = fileURLToPath(new URL('./components.css', import.meta.url));
  api.registerCockpitComponent({
    id: 'workers-settings',
    place: 'settings-section',
    title: 'Workers',
    entryPath,
    exportName: 'WorkersSettingsSection',
    ...(!source && existsSync(stylePath) ? { stylePath } : {}),
  });
  api.registerCockpitSettingsSection({
    id: 'workers',
    scope: 'project',
    order: 10,
    title: 'Workers',
    description: 'Default worker access and delegation limits for new tasks in this project.',
    icon: 'network',
    kind: 'component',
    componentId: 'workers-settings',
  });
}
