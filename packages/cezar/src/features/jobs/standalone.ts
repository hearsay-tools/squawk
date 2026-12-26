import type { CliCommandDefinition } from '@hearsay-tools/squawk/plugin';

/** `hsq job`: it parses its own argv and needs no runtime. */
const jobCliCommand: CliCommandDefinition = {
  name: 'job', usage: ["  hsq job start <name> -- <cmd> run a long command that outlives the agent session (see: job --help)"],
  parseMode: 'subcommand', homeMode: 'none', runtimeMode: 'none',
  load: async () => (await import('./cli.ts')).runJobCommand,
};

export default jobCliCommand;
