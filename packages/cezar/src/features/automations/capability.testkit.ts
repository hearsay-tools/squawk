import { capabilitiesSealed, registerCapability, sealCapabilities } from '../../core/capability-registry.ts';
import { automationsCapability } from './capability.ts';

// Registers the bundled automations capability and seals the capability registry, as boot does.
// Import it before `core-registries.testkit.ts` in a test that reads `capabilities.automations`.
if (!capabilitiesSealed()) {
  registerCapability(automationsCapability);
  sealCapabilities();
}
