import './ci-wait/tools.testkit.ts';
import { registerBuiltInCliCommands, sealBuiltInCliCommands } from './built-in-cli-commands.ts';

// The shipped core command table, sealed. A test that dispatches or lists a bundled feature's
// command imports that feature's testkit first (`features/automations/cli-command.testkit.ts`,
// `features/jobs/jobs.testkit.ts`, `features/mcp/cli-command.testkit.ts`,
// `features/workers/task-spawn.testkit.ts`, `features/conversations/conversations.testkit.ts`).
// A later `bootRuntime()` loads the bundled features again; registering a command after the seal
// fails, so a test that boots the runtime imports the testkits of the features it boots.
registerBuiltInCliCommands();
sealBuiltInCliCommands();
