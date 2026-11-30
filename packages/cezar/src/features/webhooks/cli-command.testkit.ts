import { registerBuiltInCliCommands } from '../../built-in-cli-commands.ts';
import { registerCliCommand } from '../../core/cli-registry.ts';
import { webhooksCliCommand } from './cli-command.ts';

// Registers `hsq webhook` after the built-in commands, as boot does. Import it before
// `cli-boot.testkit.ts`, which seals the command table, in a test that dispatches or lists the
// `webhook` command.
registerBuiltInCliCommands();
registerCliCommand(webhooksCliCommand);
