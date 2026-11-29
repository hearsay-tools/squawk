import { registerBuiltInCliCommands } from '../../built-in-cli-commands.ts';
import { registerCliCommand } from '../../core/cli-registry.ts';
import { mcpCliCommand } from './index.ts';

// Registers `hsq mcp` after the built-in commands, as boot does. Import it before
// `cli-boot.testkit.ts`, which seals the command table, in a test that dispatches or lists the
// `mcp` command.
registerBuiltInCliCommands();
registerCliCommand(mcpCliCommand);
