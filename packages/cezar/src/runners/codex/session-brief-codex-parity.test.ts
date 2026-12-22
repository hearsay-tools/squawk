import { vi } from 'vitest';
import '../../features/pull-requests/boot.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { onlyRunners, useRunners } from '../../core/runners-under-test.testkit.ts';
import { describeSessionBrief } from '../../workflows/session-brief-cells.testkit.ts';
import { FixtureAdapter } from '../fixture/fixture-adapter.testkit.ts';
import { fixtureRunner } from '../fixture/definition.testkit.ts';
import { CodexAppServerRunner } from './codex-app-server-runner.ts';
import { codexRunner } from './definition.ts';

// The fixture runner is the other runner of a task that changes its runner.
useRunners(onlyRunners([[codexRunner, () => new CodexAppServerRunner()], [fixtureRunner, () => new FixtureAdapter()]]));
sealTestRunners();

describeSessionBrief('codex', () => {
  vi.stubEnv('HSQ_ENV_PASSTHROUGH', 'MOCK_CODEX_REJECT_RESUME');
  vi.stubEnv('MOCK_CODEX_REJECT_RESUME', '1');
});
