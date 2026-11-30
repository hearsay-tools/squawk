import type { CapabilityDefinition } from '../../plugin/index.ts';

/** `/api/v1/health` `capabilities.webhooks` evaluator (`true` when the bundled webhooks feature is loaded). */
export const webhooksCapability: CapabilityDefinition = {
  name: 'webhooks',
  evaluate: () => true,
};
