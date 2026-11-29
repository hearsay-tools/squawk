import { registerBuiltInCliCommands } from '../../built-in-cli-commands.ts';
import { registerCliCommand } from '../../core/cli-registry.ts';
import { automationCliCommand } from './cli-command.ts';

// Registers `hsq automation` after the built-in commands, as boot does. Import it before
// `cli-boot.testkit.ts`, which seals the command table, in a test that dispatches or lists the
// `automation` command. Import it before the jobs and MCP testkits to keep boot's feature order.
registerBuiltInCliCommands();
registerCliCommand(automationCliCommand);
