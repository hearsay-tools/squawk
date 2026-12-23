import type { CliCommandDefinition } from '@hearsay-tools/squawk/plugin';

/** `hsq webhook`: the deliveries of one task, and reports to the webhooks open to agents. */
export const webhooksCliCommand: CliCommandDefinition = {
  name: 'webhook',
  usage: ['  hsq webhook               start or stop the webhook deliveries of a task; send to the webhooks open to agents (see: webhook --help)'],
  parseMode: 'subcommand',
  homeMode: 'none',
  runtimeMode: 'none',
  load: async () => (await import('./cli.ts')).runWebhookCommand,
};
