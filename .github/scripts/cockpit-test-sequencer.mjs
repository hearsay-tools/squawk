import { hash } from 'node:crypto';
import { relative } from 'node:path';
import { readFileSync } from 'node:fs';
import { parseCLI } from 'vitest/node';
import CiTestSequencer from './ci-test-sequencer.mjs';

const manifest = JSON.parse(
  readFileSync(new URL('../cockpit-test-durations.json', import.meta.url), 'utf8'),
);

/** Capture file ordering before Vitest normalizes shuffle to the tests-only flag. */
export function fileShuffleRequested(argv = process.argv.slice(2)) {
  const { options } = parseCLI(['vitest', ...argv], { allowUnknownOptions: true });
  const shuffle = options.sequence?.shuffle;
  return typeof shuffle === 'object' ? shuffle.files === true : shuffle === true;
}

/** Spec file names from `COCKPIT_E2E_ORDER` (comma-separated), in the order given. */
export function listedOrder(value = process.env.COCKPIT_E2E_ORDER) {
  return String(value ?? '').split(',').map(name => name.trim()).filter(Boolean);
}

// Browser config.root is packages/web/e2e, so these keys are spec filenames.
// Keep duration-based shard membership. Opt-in shuffle also orders files by a
// seeded hash, independent of Vitest's previous-result cache and discovery order.
export default class CockpitTestSequencer extends CiTestSequencer {
  durations = manifest.durationsMs;
  shuffleFiles = false;

  async sort(specifications) {
    const sorted = await this.sortUnlisted(specifications);
    const order = listedOrder();
    if (!order.length) return sorted;
    // repeat-e2e.yml runs its preceding specs before the repeated one, in the given order.
    const rank = specification => {
      const index = order.indexOf(relative(this.ctx.config.root, specification.moduleId).replaceAll('\\', '/'));
      return index === -1 ? order.length : index;
    };
    return sorted.map((specification, index) => ({ specification, index }))
      .sort((a, b) => rank(a.specification) - rank(b.specification) || a.index - b.index)
      .map(entry => entry.specification);
  }

  async sortUnlisted(specifications) {
    const { sequence } = this.ctx.config;
    if (!this.shuffleFiles) return super.sort(specifications);
    return specifications.map(specification => ({
      specification,
      key: hash('sha256', `${sequence.seed}\0${relative(this.ctx.config.root, specification.moduleId)}`),
    })).sort((a, b) => a.key.localeCompare(b.key)).map(entry => entry.specification);
  }
}
