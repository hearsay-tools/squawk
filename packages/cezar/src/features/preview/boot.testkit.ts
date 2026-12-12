import './agent-tools.testkit.ts';
import './launch-part.testkit.ts';
import { registerCapability } from '../../core/capability-registry.ts';
import { registerRunSlots } from '../../runs/removal-slots.ts';
import { previewCapability, previewRemovalRelease } from './index.ts';

// Registers the Preview parts that the shared testkits seal before a test boots the runtime
// (`ci-wait/tools.testkit.ts`, `built-in-launch-parts.testkit.ts`, `built-in-run-slots.testkit.ts`),
// so the boot's bundled-feature load registers the same objects again instead of failing on a
// sealed registry. Import it before those shared testkits. It registers no server hook, so a test
// that seals the server hooks first (`core-registries.testkit.ts`) cannot boot the runtime.
registerCapability(previewCapability, 'preview');
registerRunSlots({ releases: [previewRemovalRelease] });
