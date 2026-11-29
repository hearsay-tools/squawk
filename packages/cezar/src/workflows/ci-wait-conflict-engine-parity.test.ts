import { GithubCiClient } from '../features/github/ci-wait/github.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../runners/fixture/fixture-runner.testkit.ts';
import { fixtureRunner } from '../runners/fixture/definition.testkit.ts';
import { registerGroup } from './ci-wait-conflict-parity.testkit.ts';

sealTestRunners(fixtureRunner);

const createGithubClient = (options: { command: { file: string; args: string[] } }) => new GithubCiClient(options);

registerGroup('fresh', createGithubClient);
registerGroup('continued', createGithubClient);
registerGroup('recovered', createGithubClient);
