import './cli-command.testkit.ts';
import './launch-part.testkit.ts';

// Registers the webhooks parts that the shared testkits seal before a test boots the runtime
// (`cli-boot.testkit.ts`, `built-in-launch-parts.testkit.ts`), so the boot's bundled-feature load
// registers the same objects again instead of failing on a sealed registry.
