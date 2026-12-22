import '../../features/pull-requests/boot.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { onlyRunners, useRunners } from '../../core/runners-under-test.testkit.ts';
import { describeSessionBrief } from '../../workflows/session-brief-cells.testkit.ts';
import { FixtureAdapter } from '../fixture/fixture-adapter.testkit.ts';
import { fixtureRunner } from '../fixture/definition.testkit.ts';
import { OmpRunner } from './omp-runner.ts';
import { ompRunner } from './definition.ts';

// The fixture runner is the other runner of a task that changes its runner.
useRunners(onlyRunners([[ompRunner, () => new OmpRunner()], [fixtureRunner, () => new FixtureAdapter()]]));
sealTestRunners();

describeSessionBrief('omp');
