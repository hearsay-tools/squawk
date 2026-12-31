import './ci-wait/tools.testkit.ts';
import { registerBuiltInCliCommands, sealBuiltInCliCommands } from './built-in-cli-commands.ts';

// The shipped core command table, sealed. A test that dispatches or lists a bundled feature's
// command imports that feature's testkit first (`features/automations/cli-command.testkit.ts`,
// `features/jobs/jobs.testkit.ts`, `features/mcp/cli-command.testkit.ts`,
// `features/workers/boot.testkit.ts`, `features/conversations/boot.testkit.ts`).
// If dispatch needs runners but not feature discovery, import `core-boot.testkit.ts` first.
// Tests of the shipped command table should instead let bootRuntime() register and seal it.
registerBuiltInCliCommands();
sealBuiltInCliCommands();
