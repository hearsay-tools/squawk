import { registerLaunchPart } from '../../core/launch-registry.ts';
import { previewLaunchParts } from './index.ts';

// Registers the bundled Preview launch part (the session's CDP address). Import it before
// `built-in-launch-parts.testkit.ts` (or `built-in-run-slots.testkit.ts`), which seals the
// launch-part registry, in a test that checks the Preview part of a launch.
for (const part of previewLaunchParts) registerLaunchPart(part);
