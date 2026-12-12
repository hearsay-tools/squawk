import '../../features/automations/agent-tools.testkit.ts';
import '../../features/preview/agent-tools.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { describeHarnessParity } from '../../core/harness-parity-session.cells.testkit.ts';
import { previewHarness } from '../../features/preview/harness-parity.testkit.ts';
import { OpencodeServerRunner } from './opencode-server-runner.ts';
import { onlyRunner, useRunners } from '../../core/runners-under-test.testkit.ts';
import { opencodeRunner } from './definition.ts';

useRunners(onlyRunner(opencodeRunner, () => new OpencodeServerRunner()));
sealTestRunners();

describeHarnessParity({ runner: opencodeRunner, part: 'session', preview: previewHarness });
