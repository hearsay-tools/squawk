import './built-in-completion-obligations.testkit.ts';
import { registerBuiltInLaunchParts, sealBuiltInLaunchParts } from './built-in-launch-parts.ts';

// Importing this module registers and seals the shipped built-in launch parts
// (`core:session-credential`, `delegation:instructions` and `artifacts`), as each process entry
// does through boot. A test that checks a bundled feature's part imports that feature's testkit
// first (`features/automations/launch-part.testkit.ts`, `features/webhooks/launch-part.testkit.ts`,
// `features/jobs/jobs.testkit.ts`). Import it before `core-registries.testkit.ts`, which seals
// only core launch parts.
registerBuiltInLaunchParts();
sealBuiltInLaunchParts();
