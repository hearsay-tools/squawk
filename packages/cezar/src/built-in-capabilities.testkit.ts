import { registerBuiltInCapabilities } from './built-in-capabilities.ts';
import { capabilitiesSealed, sealCapabilities } from './core/capability-registry.ts';

if (!capabilitiesSealed()) {
  registerBuiltInCapabilities();
  sealCapabilities();
}
