import '../../features/workers/boot.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { describeHarnessParity } from '../../core/harness-parity-owned-workflows.cells.testkit.ts';
import { PiRunner } from './pi-runner.ts';
import { AntigravityRunner } from '../antigravity/antigravity-runner.ts';
import { onlyRunners, useRunners } from '../../core/runners-under-test.testkit.ts';
import { piRunner } from './definition.ts';
import { antigravityRunner } from '../antigravity/definition.ts';

// R14 runs a mixed-runner chain: its second step is the next runner in BUILT_IN_RUNNER_IDS.
useRunners(onlyRunners([[piRunner, () => new PiRunner()], [antigravityRunner, () => new AntigravityRunner()]]));
sealTestRunners();

describeHarnessParity({ runner: piRunner, part: 'owned-workflows' });
