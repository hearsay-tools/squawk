import { capabilitiesSealed, registerCapability, sealCapabilities } from './core/capability-registry.ts';
import { automationsCapability } from './features/automations/capability.ts';

if (!capabilitiesSealed()) {
  registerCapability(automationsCapability);
  sealCapabilities();
}
