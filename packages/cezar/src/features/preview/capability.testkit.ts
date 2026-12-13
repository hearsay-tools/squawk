import { registerCapability } from '../../core/capability-registry.ts';
import { previewCapability } from './index.ts';

// Registers the bundled Preview capability under its reserved owner, as boot does. Import it before
// any testkit that seals the capability registry (`features/automations/capability.testkit.ts`,
// `core-registries.testkit.ts`), in a test that reads `capabilities.preview`. A registry sealed
// without it fails here; one that already holds it is unchanged.
registerCapability(previewCapability, 'preview');
