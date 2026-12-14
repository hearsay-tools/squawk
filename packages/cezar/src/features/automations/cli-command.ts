import type { CliCommandDefinition } from '@hearsay-tools/squawk/plugin';

/** `hsq automation`: create and manage automations from a task. */
export const automationCliCommand: CliCommandDefinition = {
  name: 'automation',
  usage: ['  cez automation            create and manage automations from a task (see: automation --help)'],
  parseMode: 'subcommand',
  homeMode: 'none',
  runtimeMode: 'none',
  load: async () => (await import('./automation-cli.ts')).runAutomationCommand,
};
