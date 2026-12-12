import './ci-wait-rerun-probes.testkit.ts';
import '../features/pull-requests/boot.testkit.ts';
import '../features/github/built-in-forges.testkit.ts';
import { vi } from 'vitest';
import { GithubCiClient } from '../features/github/ci-wait/github.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../runners/fixture/fixture-runner.testkit.ts';
import { fixtureRunner } from '../runners/fixture/definition.testkit.ts';
import { registerGroup } from './ci-wait-rerun-parity.testkit.ts';

sealTestRunners(fixtureRunner);

function spyGithubCiClient(options: { command: { file: string; args: string[] }; env: NodeJS.ProcessEnv }): () => void {
  const github = new GithubCiClient(options);
  const resolve = github.resolve.bind(github);
  const watch = github.watch.bind(github);
  const observe = github.observe.bind(github);
  const workflowRuns = github.workflowRuns.bind(github);
  const spies = [
    vi.spyOn(GithubCiClient.prototype, 'resolve').mockImplementation(resolve),
    vi.spyOn(GithubCiClient.prototype, 'watch').mockImplementation(watch),
    vi.spyOn(GithubCiClient.prototype, 'observe').mockImplementation(observe),
    vi.spyOn(GithubCiClient.prototype, 'workflowRuns').mockImplementation(workflowRuns),
  ];
  return () => { for (const spy of spies) spy.mockRestore(); };
}

registerGroup('fresh', spyGithubCiClient);
registerGroup('recovered', spyGithubCiClient);
