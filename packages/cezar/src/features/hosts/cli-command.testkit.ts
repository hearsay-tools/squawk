import { registerBuiltInCliCommands } from '../../built-in-cli-commands.ts';
import { registerCliCommand } from '../../core/cli-registry.ts';
import { hostCliCommand } from './index.ts';

// Registers `hsq host` after the built-in commands, as boot does. Import it before
// `cli-boot.testkit.ts`, which seals the command table, in any test that boots the runtime or
// dispatches/lists the `host` command.
registerBuiltInCliCommands();
registerCliCommand(hostCliCommand);
