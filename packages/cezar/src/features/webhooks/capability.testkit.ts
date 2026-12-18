import { capabilitiesSealed, registerCapability, sealCapabilities } from '../../core/capability-registry.ts';
import { webhooksCapability } from './capability.ts';

// Registers the bundled webhooks capability and seals the capability registry, as boot does.
// Import it before `core-registries.testkit.ts` in a test that reads `capabilities.webhooks`.
if (!capabilitiesSealed()) {
  registerCapability(webhooksCapability);
  sealCapabilities();
}

import { prepareNewTaskOptions } from '../../core/cockpit-new-task-options.ts';
import { cockpitItemsSealed, sealCockpitItems } from '../../core/cockpit-items.ts';
import { notifyOption } from './new-task-option.ts';

if (!cockpitItemsSealed()) {
  prepareNewTaskOptions([notifyOption], 'webhooks')();
  sealCockpitItems();
}
