import { beforeEach, vi } from 'vitest';
import '../../features/pull-requests/boot.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { onlyRunners, useRunners } from '../../core/runners-under-test.testkit.ts';
import { describeSessionBrief } from '../../workflows/session-brief-cells.testkit.ts';
import { FixtureAdapter } from '../fixture/fixture-adapter.testkit.ts';
import { fixtureRunner } from '../fixture/definition.testkit.ts';
import { OpencodeServerRunner } from './opencode-server-runner.ts';
import { opencodeRunner } from './definition.ts';

// The fixture runner is the other runner of a task that changes its runner.
useRunners(onlyRunners([[opencodeRunner, () => new OpencodeServerRunner()], [fixtureRunner, () => new FixtureAdapter()]]));
sealTestRunners();

// The provider row needs a refusal before the model writes; the mock streams a text part first without this.
beforeEach(() => { vi.stubEnv('HSQ_MOCK_OPENCODE_SILENT_FAILURE', '1'); });
describeSessionBrief('opencode');
