import type { CliCommandDefinition } from '@hearsay-tools/squawk/plugin';

/** `hsq webhook`: list and send reports to project webhooks open to agents. */
export const webhooksCliCommand: CliCommandDefinition = {
  name: 'webhook',
  usage: ['  hsq webhook               list and send to the project webhooks open to agents (see: webhook --help)'],
  parseMode: 'subcommand',
  homeMode: 'none',
  runtimeMode: 'none',
  load: async () => (await import('./cli.ts')).runWebhookCommand,
};
