import type { SquawkPlugin } from '@hearsay-tools/squawk/plugin';
import { devinRunner } from './definition.ts';

/** Where the devin runner sits among the bundled runners: lower comes first. `plugin/bundled-runners.ts` reads this line as text. */
export const displayOrder = 70;

/** The devin runner's plugin entry. Boot loads it through the plugin loader. */
const plugin: SquawkPlugin = (api) => {
  api.registerRunner(devinRunner);
};
export default plugin;
