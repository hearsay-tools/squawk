import type { CapabilityDefinition } from '@hearsay-tools/squawk/plugin';

/** `/api/v1/health` `capabilities.reports` evaluator (`true` when the bundled reports feature is loaded). */
export const reportsCapability: CapabilityDefinition = {
  name: 'reports',
  evaluate: () => true,
};
