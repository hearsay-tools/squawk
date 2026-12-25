import '../../features/pull-requests/boot.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { describeHarnessParity } from '../../core/harness-parity-run.cells.testkit.ts';
import { DevinRunner } from './devin-runner.ts';
import { onlyRunner, useRunners } from '../../core/runners-under-test.testkit.ts';
import { devinRunner } from './definition.ts';

useRunners(onlyRunner(devinRunner, () => new DevinRunner()));
sealTestRunners();

describeHarnessParity({ runner: devinRunner, part: 'run' });
