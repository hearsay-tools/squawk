import type { CapabilityDefinition } from '@hearsay-tools/squawk/plugin';
import { automationsEnabled } from './enabled.ts';

/** `/api/v1/health` `capabilities.automations` evaluator (`true` by default; `false` when `HSQ_AUTOMATIONS=0`). */
export const automationsCapability: CapabilityDefinition = {
  name: 'automations',
  evaluate: ({ env }) => automationsEnabled(env),
};
