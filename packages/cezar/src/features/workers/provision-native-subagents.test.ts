import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { fixtureRunner } from '../../runners/fixture/definition.testkit.ts';
import type { LaunchPartContext } from '../../core/launch-registry.ts';
import { coreSessionCredentialLaunchPart } from '../../core/session-credential-launch-part.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { launchRunSnapshot } from '../../workflows/run/launch-context.ts';
import { fixture } from './service.testkit.ts';
import { DEFAULT_GRANTS } from '../../runs/task-rights.ts';
import { conversationsLaunchPart } from '../conversations/launch-part.ts';
import { workersLaunchPart } from './launch-part.ts';

const noSubagentsRunner = {
  ...fixtureRunner,
  id: 'no-subagents-fixture',
  accounts: { ...fixtureRunner.accounts, homeSlot: 'noSubagentsFixture' },
  facts: { ...fixtureRunner.facts, nativeSubagents: 'none' as const, childWork: 'none' as const },
};

sealTestRunners(fixtureRunner, noSubagentsRunner);

describe('delegation:instructions nativeSubagents guidance', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { f = fixture(); });
  afterEach(async () => { await f?.close(); });

  const provision = async (runId: string, runner: string) => {
    const context: LaunchPartContext = {
      runId,
      dataDir: f.root,
      repoRoot: f.root,
      home: testHome(),
      cockpit: undefined,
      env: Object.freeze({}),
      runner,
      projectId: 'project',
      session: {
        url: 'http://127.0.0.1:12345/api/v1/delegation',
        issueCredential: (projectId, id, generation) => f.credentials.issue(projectId, id, generation),
        revokeCredential: (id, generation) => f.credentials.revoke(id, generation),
        registerSessionSecret: token => f.store.redaction.registerSessionSecret(token),
      },
      run: launchRunSnapshot(f.store, runId),
      ensureRootDelegation: () => {
        if (!f.store.getRun(runId)?.delegation) f.store.commitDelegation([{ id: runId, delegation: { role: 'root', permissions: [...DEFAULT_GRANTS.root.operate], receipts: [] } }]);
      },
    };
    const credential = await coreSessionCredentialLaunchPart.contribute(context);
    const enriched = { ...context, env: Object.freeze({ ...context.env, ...credential?.env }) };
    const workers = await workersLaunchPart.contribute(enriched);
    const conversations = await conversationsLaunchPart.contribute(enriched);
    return { instructions: [workers?.prompt, conversations?.prompt].filter(Boolean).join('\n\n') };
  };

  it('omits native subagent recommendations when the active runner declares nativeSubagents: none', async () => {
    const { workerId } = await f.service.spawn(f.caller, { task: 'worker', baseline: 'HEAD', requestId: randomUUID() });

    const rootWorkersOn = (await provision(f.parent.id, noSubagentsRunner.id)).instructions;
    expect(rootWorkersOn).not.toContain('Use native subagents');
    expect(rootWorkersOn).not.toContain('Native subagents need no');
    expect(rootWorkersOn).not.toContain('You may message your own native subagents');
    expect(rootWorkersOn).toContain('Use Squawk workers for work that needs its own worktree');
    expect(rootWorkersOn).toContain('Reach another Squawk task only through');

    const offRun = f.store.createRun({ title: 'off', task: 'off', workflow: 'quick-task', steps: [], allowWorkers: false, allowMessaging: true });
    const rootWorkersOff = (await provision(offRun.id, noSubagentsRunner.id)).instructions;
    expect(rootWorkersOff).not.toContain('Use native subagents');
    expect(rootWorkersOff).not.toContain('You may message your own native subagents');
    expect(rootWorkersOff).toContain('Reach another Squawk task only through');

    const bothOffRun = f.store.createRun({ title: 'both-off', task: 'both-off', workflow: 'quick-task', steps: [], allowWorkers: false, allowMessaging: false });
    const bothOff = (await provision(bothOffRun.id, noSubagentsRunner.id)).instructions;
    expect(bothOff).not.toContain('You may use native subagents');
    expect(bothOff).toContain('No agent channel to another task exists: tell the user instead.');

    const worker = (await provision(workerId, noSubagentsRunner.id)).instructions;
    expect(worker).not.toContain('You may use native subagents');
    expect(worker).not.toContain('You may message your own native subagents');
    expect(worker).toContain('Reach another Squawk task only through');
  });

  it('keeps native subagent recommendations when the active runner enables them', async () => {
    const enabled = (await provision(f.parent.id, fixtureRunner.id)).instructions;
    expect(enabled).toContain('Use native subagents for work that needs no separate worktree');
    expect(enabled).toContain("You may message your own native subagents with your runner's tools.");
  });
});
