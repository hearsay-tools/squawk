import type { CapabilityDefinition } from '@hearsay-tools/squawk/plugin';

/** `/api/v1/health` `capabilities.webhooks` evaluator (`true` when the bundled webhooks feature is loaded). */
export const webhooksCapability: CapabilityDefinition = {
  name: 'webhooks',
  evaluate: () => true,
};
