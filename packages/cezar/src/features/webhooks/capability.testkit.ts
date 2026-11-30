import { capabilitiesSealed, registerCapability, sealCapabilities } from '../../core/capability-registry.ts';
import { webhooksCapability } from './capability.ts';

// Registers the bundled webhooks capability and seals the capability registry, as boot does.
// Import it before `core-registries.testkit.ts` in a test that reads `capabilities.webhooks`.
if (!capabilitiesSealed()) {
  registerCapability(webhooksCapability);
  sealCapabilities();
}
