import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';
import { robustnessParts } from './ui-mapper-robustness.testkit.ts';

const wrappers = BUILT_IN_RUNNER_IDS.flatMap(runner => robustnessParts(runner).map(part => ({ runner, part })));
it.each(wrappers)('$runner owns its UI mapper robustness wrapper for $part', ({ runner, part }) => {
  const name = part === 'hostile' ? 'ui-mapper-robustness.test.ts' : `ui-mapper-robustness-mutations-${part}.test.ts`;
  const wrapper = join(import.meta.dirname, '..', 'runners', runner, name);
  // A missing file fails with its full path. The call pins this runner, its partition and its own
  // mapper row, imported statically so a mapper change re-runs the wrapper.
  const source = readFileSync(wrapper, 'utf8');
  expect(source).toContain(`describeUiMapperRobustness('${runner}', ${JSON.stringify(part)}, uiMapperRow)`);
  expect(source).toContain("import { uiMapperRow } from './ui-mapper-row.testkit.ts';");
});
