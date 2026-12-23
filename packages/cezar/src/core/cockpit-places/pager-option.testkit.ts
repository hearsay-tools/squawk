import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCockpitPlaces, prepareCockpitPlaces, sealCockpitPlaces, type CockpitNewTaskOptionDefinition } from './index.ts';

const pagerFile = (root: string) => join(root, '.pager');

export const NO_PAGER_MESSAGE = 'this project has no pager';

/** Makes the `pager` option usable in the project at `root`. */
export function addPager(root: string): void {
  writeFileSync(pagerFile(root), '');
}

const pagerOption: CockpitNewTaskOptionDefinition = {
  id: 'pager', group: 'run', order: 10,
  describe: () => ({ kind: 'toggle', label: 'Page me', defaultValue: false }),
  validate: ({ root }, value) => value && !existsSync(pagerFile(root)) ? { error: NO_PAGER_MESSAGE } : undefined,
};

// Registers the `pager` new-task option and seals the Cockpit Places, as boot does with the option
// of a plugin. A project without a pager refuses the option.
if (!createCockpitPlaces().sealed) {
  prepareCockpitPlaces({ cockpitNewTaskOptions: [pagerOption] })();
  sealCockpitPlaces();
}
