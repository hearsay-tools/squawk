import '../../features/automations/agent-tools.testkit.ts';
import '../../features/preview/agent-tools.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { describeHarnessParity } from '../../core/harness-parity-session.cells.testkit.ts';
import { previewHarness } from '../../features/preview/harness-parity.testkit.ts';
import { PiRunner } from './pi-runner.ts';
import { onlyRunner, useRunners } from '../../core/runners-under-test.testkit.ts';
import { piRunner } from './definition.ts';

useRunners(onlyRunner(piRunner, () => new PiRunner()));
sealTestRunners();

describeHarnessParity({ runner: piRunner, part: 'session', preview: previewHarness });
