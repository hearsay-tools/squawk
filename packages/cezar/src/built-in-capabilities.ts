/**
 * Temporary shell registration for built-in feature capabilities until automations moves to
 * `features/automations/` in S4 (hearsay-tools/squawk#4444).
 */
import { automationsEnabled } from './automations/enabled.ts';
import { registerCapability, type CapabilityDefinition } from './core/capability-registry.ts';

export const automationsCapability: CapabilityDefinition = {
  name: 'automations',
  evaluate: ({ env }) => automationsEnabled(env),
};

export function registerBuiltInCapabilities(): void {
  registerCapability(automationsCapability);
}
