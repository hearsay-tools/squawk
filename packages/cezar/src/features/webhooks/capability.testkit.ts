import { capabilitiesSealed, registerCapability, sealCapabilities } from '../../core/capability-registry.ts';
import { webhooksCapability } from './capability.ts';

// Registers the bundled webhooks capability and seals the capability registry, as boot does.
// Import it before `core-registries.testkit.ts` in a test that reads `capabilities.webhooks`.
if (!capabilitiesSealed()) {
  registerCapability(webhooksCapability);
  sealCapabilities();
}

import { createCockpitPlaces, prepareCockpitPlaces, sealCockpitPlaces } from '../../core/cockpit-places/index.ts';
import { notifyOption } from './new-task-option.ts';

if (!createCockpitPlaces().sealed) {
  prepareCockpitPlaces({ cockpitNewTaskOptions: [notifyOption] }, { bundledFeature: 'webhooks' })();
  sealCockpitPlaces();
}
