import { registerLaunchPart } from '../../core/launch-registry.ts';
import { automationsLaunchPart } from './launch-part.ts';

// Registers the bundled automations launch part. Import it before `built-in-launch-parts.testkit.ts`
// (or `built-in-run-slots.testkit.ts`), which seals the launch-part registry, in a test that checks
// the automations part of the launch prompt.
registerLaunchPart(automationsLaunchPart);
