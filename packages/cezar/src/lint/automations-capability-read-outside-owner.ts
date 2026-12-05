import { createCapabilityReadRule } from './capability-read-outside-owner.ts';
import type { AstRule } from './ast-rule.ts';

// automations-capability-read-outside-owner (hearsay-tools/squawk#3774).
const MESSAGE =
  'Ask the automations availability owner, packages/web/src/lib/capabilities.ts, instead of reading ' +
  '`capabilities.automations`: `useAutomationsAvailable()` in a component, ' +
  '`automationsAvailable(health)` where a health payload is already in hand, ' +
  '`useAutomationsAvailability()` where "not known yet" needs its own state ' +
  '(hearsay-tools/squawk#1401). A second reading drifts: the sidebar tab and the Tasks-page origin ' +
  'filter showed Automations while the nav hid it.';

/** Named member receivers only, without destructuring, computed keys, casts or parentheses. */
export const automationsCapabilityReadOutsideOwner: AstRule = createCapabilityReadRule({
  name: 'automations-capability-read-outside-owner',
  description: 'Ask the automations availability owner (hearsay-tools/squawk#1401)',
  capabilities: ['automations'],
  message: MESSAGE,
});
