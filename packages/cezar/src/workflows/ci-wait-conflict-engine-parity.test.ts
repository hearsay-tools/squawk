import '../features/pull-requests/boot.testkit.ts';
import { CiWatcherSupervisor } from '../features/pull-requests/supervisor.ts';
import { GithubCiClient } from '../features/github/ci-wait/github.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../runners/fixture/fixture-runner.testkit.ts';
import { fixtureRunner } from '../runners/fixture/definition.testkit.ts';
import { registerGroup } from './ci-wait-conflict-parity.testkit.ts';

sealTestRunners(fixtureRunner);

const createGithubClient = (options: { command: { file: string; args: string[] } }) => new GithubCiClient(options);

registerGroup('fresh', createGithubClient, port => new CiWatcherSupervisor({ port }));
registerGroup('continued', createGithubClient, port => new CiWatcherSupervisor({ port }));
registerGroup('recovered', createGithubClient, port => new CiWatcherSupervisor({ port }));
