import { registerBuiltInLaunchParts, sealBuiltInLaunchParts } from './built-in-launch-parts.ts';

// Importing this module registers and seals the shipped core launch parts (webhooks and
// artifacts), as each process entry does through boot. A test that checks a bundled feature's part
// imports that feature's testkit first (`features/automations/launch-part.testkit.ts`,
// `features/jobs/jobs.testkit.ts`). Import it before `core-registries.testkit.ts`, which seals an
// empty launch-parts registry.
registerBuiltInLaunchParts();
sealBuiltInLaunchParts();
