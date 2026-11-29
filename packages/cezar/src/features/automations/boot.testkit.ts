import './cli-command.testkit.ts';
import './agent-tools.testkit.ts';
import './launch-part.testkit.ts';

// Registers the automations parts that the shared testkits seal before a test boots the runtime
// (`cli-boot.testkit.ts`, `ci-wait/tools.testkit.ts`, `built-in-launch-parts.testkit.ts`), so the
// boot's bundled-feature load registers the same objects again instead of failing on a sealed
// registry. A test that boots the runtime imports it, then `features/jobs/jobs.testkit.ts` and
// `features/mcp/cli-command.testkit.ts`, before those shared testkits.
