import { registerLaunchPart } from '../../core/launch-registry.ts';
import { webhooksLaunchPart } from './launch-part.ts';

// Registers the bundled webhooks launch part. Import it before `built-in-launch-parts.testkit.ts`
// (or `built-in-run-slots.testkit.ts`), which seals the launch-part registry, in a test that checks
// the webhooks part of the launch prompt.
registerLaunchPart(webhooksLaunchPart);
