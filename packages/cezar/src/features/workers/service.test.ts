import { onRemovalRelease } from '../../runs/removal-release-probe.testkit.ts';
import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { codexRunner } from '../../runners/codex/definition.ts';
import { opencodeRunner } from '../../runners/opencode/definition.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { RUN_STATUS, STEP_KIND } from '@open-mercato/cezar-contract/test-factories.testkit';
import { scopeFixtureProcesses } from '../../task-scope/process-scope.testkit.ts';
import { setRunStatus, runIds } from '../../runs/run-store.testkit.ts';
import { syncBuiltinESMExports } from 'node:module';
import '../../core/created-runners.testkit.ts';
import { FakeRunManager } from '../../server/fake-run-manager.testkit.ts';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { workerSpawnRequestSchema } from "@open-mercato/cezar-contract/delegation";
import { agentInputSchema } from "@open-mercato/cezar-contract/agent-input";
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import { workerWorkflowHash, readWorkerIdentity } from '../../core/execution-identity.ts';
import { QUICK_TASK_WORKFLOW, skillTaskSteps } from '../../workflows/types.ts';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunStore } from '../../runs/store.ts';
import { mergeWriteAgentAccounts } from '../../workspace/agent-accounts.ts';
import type { Caller } from '../../core/session-credentials.ts';

import { fixture } from "./service.testkit.ts";
import { scheduledDestroyAttempts, workerCleanupInternals } from "./service.testkit.ts";
import { ensureOwnedWorkspace } from "../../workspaces/workspace.ts";
import { TaskSessionClient as DelegationService } from '../../server/task-session-client.testkit.ts';
import { workerCleanups } from '../../workspaces/task-cleanup.ts';
import { fixedSkillCatalog } from '../../core/runner-skill-fixture.testkit.ts';
import { onRunWrite, waitForRunWrite } from '../../runs/lifecycle-listeners.testkit.ts';
import { signalPipe } from './signal-pipe.testkit.ts';

sealTestRunners(claudeRunner, codexRunner, opencodeRunner);

describe('delegation service durable authority', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { scopeFixtureProcesses(); f = fixture(workerCleanups()); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); syncBuiltinESMExports(); vi.unstubAllEnvs(); });
  const input = () => ({ task: 'do work', baseline: 'parent-head', requestId: randomUUID() });
  /** The manager a project replacement registers over the same store. */
  const replacementManagerFor = (fixture: { store: RunStore; root: string }) => new FakeRunManager(fixture.store, fixture.root, { home: testHome(), createRunner: () => { throw new Error('FakeRunManager starts no runner'); } });
  it('accepts one durable owned creation, no resource before admission, replay survives moving HEAD and restart', async () => {
    const request = input();
    const [a, b] = await Promise.all([f.service.spawn(f.caller, request), f.service.spawn(f.caller, request)]);
    expect(a).toEqual(b); expect(a.baselineSha).toBe(f.sha);
    const worker = f.store.getRun(a.workerId)!;
    expect(worker).toMatchObject({ status: RUN_STATUS.queued, runner: 'claude', model: 'opus', effort: 'high', delegation: { role: 'worker', permissions: ['spawn', 'inspect', 'steer', 'stop', 'destroy', 'diff', 'wait'], spawnGrant: { kinds: ['shared'], live: 1 }, parentRunId: f.parent.id } });
    if (worker.delegation?.role !== 'worker') throw Error('worker');
    expect(existsSync(worker.delegation.workspace.path)).toBe(false);
    const proof = f.store.taskExecutions.readTaskExecution(worker.id);
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '--allow-empty', '-qm', 'moved'], { cwd: f.root });
    expect(await f.service.spawn(f.caller, request)).toEqual(a);
    expect(f.store.taskExecutions.readTaskExecution(worker.id)).toEqual(proof);
    const reopened = RunStore.open(join(f.root, '.ai/squawk'), { keepLive: true });
    expect(reopened.getRun(f.parent.id)?.delegation).toMatchObject({ receipts: [{ workerId: a.workerId }] });
    expect(reopened.getRun(a.workerId)?.delegation).toEqual(worker.delegation); reopened.persistence.flush();
    await expect(f.service.spawn(f.caller, { ...request, task: 'different' })).rejects.toMatchObject({ code: 'incompatible_state' });
  });
  it('accepts explicit same-backend context/model and hashes caller choices', async () => {
    const request = { ...input(), backend: 'claude' as const, model: ' sonnet ', context: { text: 'Only inspect the parser' } };
    const accepted = await f.service.spawn(f.caller, request);
    expect(f.store.getRun(accepted.workerId)).toMatchObject({ runner: 'claude', model: 'sonnet', effort: 'high' });
    expect(f.store.getRun(accepted.workerId)?.task).toContain('Only inspect the parser');
    expect(await f.service.inspect(f.caller, { workerId: accepted.workerId })).toMatchObject({ backend: 'claude', model: 'sonnet' });
    expect(await f.service.spawn(f.caller, { ...request, model: 'sonnet' })).toEqual(accepted);
    for (const changed of [{ context: { text: 'changed' } }, { backend: 'codex' as const }, { model: 'opus' }, { effort: 'low' }]) {
      await expect(f.service.spawn(f.caller, { ...request, ...changed })).rejects.toMatchObject({ code: 'incompatible_state' });
    }
    const legacy = input(); await f.service.spawn(f.caller, legacy);
    expect(f.store.getRun(f.parent.id)?.delegation).toMatchObject({ receipts: expect.arrayContaining([
      expect.objectContaining({ requestId: legacy.requestId, requestHash: expect.stringMatching(/^[0-9a-f]{64}$/) }),
    ]) });
  });
  it('switches backend without carrying parent provider model, effort, account, or widening empty grants', async () => {
    vi.mocked(f.manager.delegationExecutionSettings).mockReturnValue({ cwd: f.root, runner: 'claude', model: 'opus', effort: 'high', agentProfile: 'default', allowedTools: [], bashAllowlist: [], accountBinding: { provider: 'claude', profileId: 'default', homePath: f.root, claudeLayout: { kind: 'relocated' } } });
    vi.stubEnv('CODEX_HOME', f.root);
    const { workerId } = await f.service.spawn(f.caller, { ...input(), backend: 'codex' });
    expect(f.store.getRun(workerId)).toMatchObject({ runner: 'codex', agentProfile: 'default' });
    expect(f.store.getRun(workerId)?.model).toBeUndefined(); expect(f.store.getRun(workerId)?.effort).toBeUndefined();
    expect(readWorkerIdentity(f.store.taskExecutions, workerId)).toMatchObject({ account: { provider: 'codex', homePath: f.root }, grants: { allowedTools: [], bashAllowlist: [] } });
  });
  it('applies explicit spawn effort, hashes the normalized pin, and refuses unknown or locked values', async () => {
    const same = { ...input(), effort: ' LOW ' };
    const accepted = await f.service.spawn(f.caller, same);
    expect(f.store.getRun(accepted.workerId)).toMatchObject({ runner: 'claude', effort: 'low' });
    expect(await f.service.spawn(f.caller, { ...same, effort: 'low' })).toEqual(accepted);
    await expect(f.service.spawn(f.caller, { ...same, effort: 'high' })).rejects.toMatchObject({ code: 'incompatible_state' });
    vi.stubEnv('CODEX_HOME', f.root);
    const mixed = { ...input(), backend: 'codex' as const, effort: 'max' };
    const pinned = await f.service.spawn(f.caller, mixed);
    expect(f.store.getRun(pinned.workerId)).toMatchObject({ runner: 'codex', effort: 'max' });
    await expect(f.service.spawn(f.caller, { ...input(), effort: 'nope' })).rejects.toMatchObject({ code: 'invalid_input' });
    vi.stubEnv('HSQ_AGENT_MODELS_LOCKED', '1');
    await expect(f.service.spawn(f.caller, { ...input(), backend: 'codex', effort: 'high' })).rejects.toMatchObject({ code: 'invalid_input' });
    expect(f.store.queries.listRuns().some(run => run.effort === 'nope')).toBe(false);
  });
  it('rejects incompatible selections, unavailable accepted accounts, and model locks before acceptance', async () => {
    vi.stubEnv('CODEX_HOME', f.root);
    for (const selection of [{ backend: 'codex' as const, model: 'opus' }, { backend: 'opencode' as const, model: 'bare-model' }]) {
      await expect(f.service.spawn(f.caller, { ...input(), ...selection })).rejects.toMatchObject({ code: 'invalid_input' });
    }
    vi.stubEnv('CODEX_HOME', join(f.root, 'absent'));
    await expect(f.service.spawn(f.caller, { ...input(), backend: 'codex' })).rejects.toMatchObject({ code: 'invalid_input' });
    vi.stubEnv('HSQ_AGENT_MODELS_LOCKED', '1');
    await expect(f.service.spawn(f.caller, { ...input(), model: 'sonnet' })).rejects.toMatchObject({ code: 'invalid_input' });
    expect(f.store.queries.listRuns()).toHaveLength(1);
  });
  describe('explicit skill on spawn (#778)', () => {
    beforeEach(() => {
      f.manager.setSkillCatalog(fixedSkillCatalog([{ id: 'worker-skill', name: 'Worker skill', scope: 'repo', path: join(f.root, '.agents/skills/worker-skill/SKILL.md') }]));
    });
    it('spawns a worker on a named skill', async () => {
      const { workerId } = await f.service.spawn(f.caller, { ...input(), skill: 'worker-skill' });
      const worker = f.store.getRun(workerId)!;
      expect(worker.workflowDef).toMatchObject({ name: '(planned)', steps: [{
        ...skillTaskSteps('worker-skill')[0], runner: 'claude', agentProfile: 'default', model: 'opus', effort: 'high',
      }] });
      expect(worker.steps.map(step => step.id)).toEqual(['task']);
      expect(readWorkerIdentity(f.store.taskExecutions, workerId)).toMatchObject({ workflowHash: workerWorkflowHash(worker.workflowDef!) });
    });
    it('rejects an unknown or ambiguous skill at spawn without leaking catalog paths', async () => {
      f.manager.setSkillCatalog(fixedSkillCatalog([
        { id: 'worker-skill', name: 'Worker skill', scope: 'repo', path: join(f.root, '.agents/skills/worker-skill/SKILL.md') },
        { id: 'private-user-skill', name: 'Private', scope: 'user', path: '/home/secret-user/.claude/skills/private-user-skill/SKILL.md' },
        { id: 'dup-skill', name: 'Dup 1', scope: 'other', path: '/opt/system/skills/dup-1/SKILL.md' },
        { id: 'dup-skill', name: 'Dup 2', scope: 'other', path: '/home/secret-user/.claude/skills/dup-2/SKILL.md' },
      ]));
      const missingErr = await f.service.spawn(f.caller, { ...input(), skill: 'missing' }).catch(error => error);
      expect(missingErr).toBeInstanceOf(DelegationPolicyError);
      expect(missingErr).toMatchObject({ code: 'invalid_input', message: 'claude account "default" skill "missing" is missing' });
      expect(missingErr.message).not.toContain(f.root);
      expect(missingErr.message).not.toContain('/home/secret-user');
      expect(missingErr.message).not.toContain('/opt/system');
      expect(missingErr.message).not.toContain('worker-skill');

      const ambiguousErr = await f.service.spawn(f.caller, { ...input(), skill: 'dup-skill' }).catch(error => error);
      expect(ambiguousErr).toBeInstanceOf(DelegationPolicyError);
      expect(ambiguousErr).toMatchObject({ code: 'invalid_input', message: 'claude account "default" skill "dup-skill" is ambiguous' });
      expect(ambiguousErr.message).not.toContain('/opt/system');
      expect(ambiguousErr.message).not.toContain('/home/secret-user');
      expect(f.store.queries.listRuns()).toHaveLength(1);
    });
    it('reports an unavailable skill catalog as a retryable unavailable_transport error instead of invalid_input', async () => {
      vi.spyOn(f.manager, 'runnerSkills').mockResolvedValue({
        runner: 'claude',
        source: 'unavailable',
        reason: 'claude skill discovery is temporarily unavailable',
        problems: [],
        skills: [],
      });
      await expect(f.service.spawn(f.caller, { ...input(), skill: 'worker-skill' })).rejects.toMatchObject({
        code: 'unavailable_transport',
        message: 'claude skill discovery is temporarily unavailable',
      });
      expect(f.store.queries.listRuns()).toHaveLength(1);
    });
    it('validates skills for a shared-workspace worker against the parent worktree directory, not project root', async () => {
      const hostPath = join(f.root, '.ai/squawk/worktrees/parent-wt');
      execFileSync('git', ['worktree', 'add', '-q', '-b', 'parent-skill-wt', hostPath], { cwd: f.root });
      const host = realpathSync(hostPath);
      f.store.updateRun(f.parent.id, { worktreePath: host, branch: 'parent-skill-wt' });
      vi.mocked(f.manager.delegationExecutionSettings).mockReturnValue({
        cwd: host,
        runner: 'claude',
        model: 'opus',
        effort: 'high',
        agentProfile: 'default',
        accountBinding: { provider: 'claude', profileId: 'default', homePath: f.root, claudeLayout: { kind: 'relocated' } },
      });
      const query = vi.spyOn(f.manager, 'runnerSkills').mockImplementation(async selected => ({
        runner: selected.runner,
        source: 'live',
        problems: [],
        skills: selected.cwd === host
          ? [{ id: 'worktree-only-skill', name: 'Worktree skill', scope: 'repo', path: join(host, '.agents/skills/worktree-only-skill/SKILL.md') }]
          : [{ id: 'root-only-skill', name: 'Root skill', scope: 'repo', path: join(f.root, '.agents/skills/root-only-skill/SKILL.md') }],
      }));
      await expect(f.service.spawn(f.caller, { task: 'shared', workspace: 'shared', requestId: randomUUID(), skill: 'root-only-skill' }))
        .rejects.toMatchObject({ code: 'invalid_input', message: 'claude account "default" skill "root-only-skill" is missing' });
      const { workerId } = await f.service.spawn(f.caller, { task: 'shared', workspace: 'shared', requestId: randomUUID(), skill: 'worktree-only-skill' });
      expect(query).toHaveBeenCalledWith(expect.objectContaining({ runner: 'claude', cwd: host }));
      expect(f.store.getRun(workerId)?.delegation).toMatchObject({ role: 'worker', workspace: { kind: 'shared', path: host } });
    });
    it('checks the selected worker runner and account list before creating a worker', async () => {
      const workerHome = join(f.root, 'worker-codex-home'); mkdirSync(workerHome);
      vi.stubEnv('CODEX_HOME', workerHome);
      const query = vi.spyOn(f.manager, 'runnerSkills').mockImplementation(async selected => {
        expect(f.store.queries.listRuns()).toHaveLength(1);
        expect(selected).toEqual({ runner: 'codex', cwd: f.root, accountHome: workerHome });
        return { runner: 'codex', source: 'live', problems: [], skills: [{ id: 'worker-skill', name: 'Worker skill', scope: 'user', path: join(workerHome, 'skills/worker-skill/SKILL.md') }] };
      });
      const { workerId } = await f.service.spawn(f.caller, { ...input(), backend: 'codex', skill: 'worker-skill' });
      expect(query).toHaveBeenCalledOnce();
      expect(f.store.getRun(workerId)).toMatchObject({ runner: 'codex', agentProfile: 'default' });
      expect(readWorkerIdentity(f.store.taskExecutions, workerId)).toMatchObject({ account: { provider: 'codex', homePath: workerHome } });
    });
    it('rejects skill with workflow in the spawn contract', () => {
      const result = workerSpawnRequestSchema.safeParse({ ...input(), skill: 'worker-skill', workflow: 'review' });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues).toEqual(expect.arrayContaining([
        expect.objectContaining({ message: '--skill and --workflow cannot be used together' }),
      ]));
    });
    it('trims the skill name in the spawn contract', () => {
      expect(workerSpawnRequestSchema.parse({ ...input(), skill: ' worker-skill ' })).toHaveProperty('skill', 'worker-skill');
    });
    it.each(['', '   ', 'x'.repeat(201)])('rejects invalid skill names in the spawn contract %j', skill => {
      const result = workerSpawnRequestSchema.safeParse({ ...input(), skill });
      expect(result.success).toBe(false);
      if (!result.success) expect(result.error.issues[0]?.path).toEqual(['skill']);
    });
    it('binds skill into the request hash', async () => {
      const request = { ...input(), skill: 'worker-skill' };
      const accepted = await f.service.spawn(f.caller, request);
      expect(await f.service.spawn(f.caller, { ...request, skill: ' worker-skill ' })).toEqual(accepted);
      for (const skill of ['changed', undefined]) {
        await expect(f.service.spawn(f.caller, { ...request, skill })).rejects.toMatchObject({ code: 'incompatible_state', message: 'Request ID payload conflict' });
      }
    });
  });
  describe('catalog workflow on spawn (#451)', () => {
    const catalog = (name: string, yaml: string) => {
      const dir = join(f.root, '.ai/squawk/workflows'); mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${name}.yaml`), yaml);
    };
    const review = () => catalog('review', [
      'name: review', 'steps:',
      '  - id: inspect', '    name: Inspect', '    prompt: "Review: {{task}}"',
      '  - id: verify', '    command: npm test', '    onFail: { retry: inspect, max: 1 }',
    ].join('\n'));
    it('runs the resolved catalog steps, filling only unset agent fields from the spawn selection', async () => {
      review();
      const { workerId } = await f.service.spawn(f.caller, { ...input(), workflow: 'review' });
      const worker = f.store.getRun(workerId)!;
      expect(worker.workflow).toBe('review');
      expect(worker.steps.map(step => ({ id: step.id, kind: step.kind, name: step.name }))).toEqual([
        { id: 'inspect', kind: STEP_KIND.agent, name: 'Inspect' }, { id: 'verify', kind: STEP_KIND.check, name: 'verify' },
      ]);
      expect(worker.workflowDef).toMatchObject({ name: 'review', source: 'file', steps: [
        { id: 'inspect', prompt: 'Review: {{task}}', runner: 'claude', model: 'opus' },
        { id: 'verify', command: 'npm test', onFail: { retry: 'inspect', max: 1 } },
      ] });
      expect(worker.workflowDef!.steps[1]).not.toHaveProperty('runner');
      expect(worker.workflowDef!.steps[1]).not.toHaveProperty('model');
      expect(worker).toMatchObject({ runner: 'claude', model: 'opus', effort: 'high' });
    });
    it('keeps an authored step runner and model, and adopts the chain runner as the worker identity', async () => {
      vi.stubEnv('CODEX_HOME', f.root);
      catalog('codex-review', ['name: codex-review', 'steps:', '  - id: inspect', '    prompt: "{{task}}"', '    runner: codex'].join('\n'));
      const { workerId } = await f.service.spawn(f.caller, { ...input(), workflow: 'codex-review' });
      expect(f.store.getRun(workerId)).toMatchObject({ runner: 'codex', workflowDef: { steps: [{ runner: 'codex' }] } });
      expect(readWorkerIdentity(f.store.taskExecutions, workerId)).toMatchObject({ account: { provider: 'codex' } });
    });
    it('rejects an unknown workflow name with invalid_input, creating nothing', async () => {
      await expect(f.service.spawn(f.caller, { ...input(), workflow: 'nope' })).rejects.toMatchObject({ code: 'invalid_input', message: expect.stringContaining('nope') });
      expect(f.store.queries.listRuns()).toHaveLength(1); expect(f.parent.delegation).toMatchObject({ receipts: [] });
    });
    describe('per-step worker identity (#452)', () => {
      it('accepts a mixed-runner chain, pinning one identity entry per agent step and the first step at run level', async () => {
        vi.stubEnv('CODEX_HOME', f.root);
        catalog('mixed', ['name: mixed', 'steps:',
          '  - id: implement', '    prompt: "{{task}}"', '    runner: codex',
          '  - id: verify', '    command: "true"',
          '  - id: review', '    prompt: "{{task}}"', '    runner: claude'].join('\n'));
        const { workerId } = await f.service.spawn(f.caller, { ...input(), workflow: 'mixed' });
        const worker = f.store.getRun(workerId)!;
        // Run-level columns keep the first agent step's values; codex never inherits the parent's claude model or effort.
        expect(worker).toMatchObject({ runner: 'codex', agentProfile: 'default', workflow: 'mixed' });
        expect(worker.model).toBeUndefined(); expect(worker.effort).toBeUndefined();
        expect(worker.workflowDef!.steps).toMatchObject([
          { id: 'implement', runner: 'codex', agentProfile: 'default' },
          { id: 'verify', command: 'true' },
          { id: 'review', runner: 'claude', model: 'opus', effort: 'high', agentProfile: 'default' },
        ]);
        expect(worker.workflowDef!.steps[1]).not.toHaveProperty('runner');
        expect(worker.workflowDef!.steps[1]).not.toHaveProperty('agentProfile');
        expect(readWorkerIdentity(f.store.taskExecutions, workerId)).toMatchObject({ kind: 'accepted', account: { provider: 'codex', homePath: f.root }, grants: {}, steps: [
          { stepId: 'implement', account: { provider: 'codex', profileId: 'default', homePath: f.root }, grants: {} },
          { stepId: 'review', account: { provider: 'claude', profileId: 'default', homePath: f.root }, model: 'opus', effort: 'high', grants: {} },
        ] });
        expect(readWorkerIdentity(f.store.taskExecutions, workerId)).not.toHaveProperty('model');
      });
      it('lets --backend fill only the steps that leave runner unset', async () => {
        vi.stubEnv('CODEX_HOME', f.root);
        catalog('partly', ['name: partly', 'steps:', '  - id: a', '    prompt: "{{task}}"', '    runner: claude', '  - id: b', '    prompt: "{{task}}"'].join('\n'));
        const { workerId } = await f.service.spawn(f.caller, { ...input(), workflow: 'partly', backend: 'codex' });
        expect(f.store.getRun(workerId)).toMatchObject({ runner: 'claude', model: 'opus', workflowDef: { steps: [{ id: 'a', runner: 'claude' }, { id: 'b', runner: 'codex' }] } });
        expect(readWorkerIdentity(f.store.taskExecutions, workerId)).toMatchObject({ steps: [{ stepId: 'a', account: { provider: 'claude' } }, { stepId: 'b', account: { provider: 'codex' } }] });
      });
      it('narrows a step\'s authored tools to the parent\'s grants and never widens them', async () => {
        vi.mocked(f.manager.delegationExecutionSettings).mockReturnValue({ cwd: f.root, runner: 'claude', model: 'opus', effort: 'high', agentProfile: 'default',
          allowedTools: ['Read', 'Edit', 'Bash'], bashAllowlist: ['git status', 'git diff'], accountBinding: { provider: 'claude', profileId: 'default', homePath: f.root, claudeLayout: { kind: 'relocated' } } });
        catalog('tools', ['name: tools', 'steps:',
          '  - id: narrow', '    prompt: "{{task}}"', '    allowedTools: [WebFetch, Read, Bash]', '    bashAllowlist: ["git diff", "rm -rf"]',
          '  - id: inherit', '    prompt: "{{task}}"'].join('\n'));
        const { workerId } = await f.service.spawn(f.caller, { ...input(), workflow: 'tools' });
        const narrow = { allowedTools: ['Read', 'Bash'], bashAllowlist: ['git diff'] };
        const inherit = { allowedTools: ['Read', 'Edit', 'Bash'], bashAllowlist: ['git status', 'git diff'] };
        expect(readWorkerIdentity(f.store.taskExecutions, workerId)).toMatchObject({ grants: narrow, steps: [{ stepId: 'narrow', grants: narrow }, { stepId: 'inherit', grants: inherit }] });
        expect(f.store.getRun(workerId)?.workflowDef?.steps).toMatchObject([{ id: 'narrow', ...narrow }, { id: 'inherit', ...inherit }]);
      });
      it('resolves a YAML agentProfile per step and refuses an account the registry does not know', async () => {
        const work = join(f.root, 'codex-work'); mkdirSync(work);
        await mergeWriteAgentAccounts(store => { store.accounts = [{ id: 'work', provider: 'codex', configDir: work, label: 'Work', addedAt: '' }]; }, testHome());
        catalog('profiled', ['name: profiled', 'steps:', '  - id: a', '    prompt: "{{task}}"', '    runner: codex', '    agentProfile: work'].join('\n'));
        const { workerId } = await f.service.spawn(f.caller, { ...input(), workflow: 'profiled' });
        expect(f.store.getRun(workerId)).toMatchObject({ runner: 'codex', agentProfile: 'work', workflowDef: { steps: [{ id: 'a', runner: 'codex', agentProfile: 'work' }] } });
        expect(readWorkerIdentity(f.store.taskExecutions, workerId)).toMatchObject({ account: { provider: 'codex', profileId: 'work', homePath: work }, steps: [{ stepId: 'a', account: { profileId: 'work', homePath: work } }] });
        catalog('unknown-account', ['name: unknown-account', 'steps:', '  - id: a', '    prompt: "{{task}}"', '    runner: codex', '    agentProfile: nope'].join('\n'));
        await expect(f.service.spawn(f.caller, { ...input(), workflow: 'unknown-account' })).rejects.toMatchObject({ code: 'invalid_input', message: expect.stringContaining('nope') });
        expect(f.store.queries.listRuns()).toHaveLength(2);
      });
      it('applies the model lock per step', async () => {
        // A parent with no pin of its own: only the authored step model can trip the lock.
        vi.mocked(f.manager.delegationExecutionSettings).mockReturnValue({ cwd: f.root, runner: 'claude', agentProfile: 'default', accountBinding: { provider: 'claude', profileId: 'default', homePath: f.root, claudeLayout: { kind: 'relocated' } } });
        catalog('plain', ['name: plain', 'steps:', '  - id: a', '    prompt: "{{task}}"'].join('\n'));
        catalog('pinned', ['name: pinned', 'steps:', '  - id: a', '    prompt: "{{task}}"', '  - id: b', '    prompt: "{{task}}"', '    model: sonnet'].join('\n'));
        vi.stubEnv('HSQ_AGENT_MODELS_LOCKED', '1');
        await expect(f.service.spawn(f.caller, { ...input(), workflow: 'plain' })).resolves.toMatchObject({ workerId: expect.any(String) });
        await expect(f.service.spawn(f.caller, { ...input(), workflow: 'pinned' })).rejects.toMatchObject({ code: 'invalid_input' });
        expect(f.store.queries.listRuns()).toHaveLength(2);
      });
    });
    it('hashes the workflow name into the retry identity', async () => {
      review();
      const request = { ...input(), workflow: 'review' };
      const accepted = await f.service.spawn(f.caller, request);
      expect(await f.service.spawn(f.caller, request)).toEqual(accepted);
      await expect(f.service.spawn(f.caller, { ...input(), requestId: request.requestId })).rejects.toMatchObject({ code: 'incompatible_state' });
      await expect(f.service.spawn(f.caller, { ...request, workflow: 'quick-task' })).rejects.toMatchObject({ code: 'incompatible_state' });
      const plain = input(); await f.service.spawn(f.caller, plain);
      expect(f.store.getRun(f.parent.id)?.delegation).toMatchObject({ receipts: expect.arrayContaining([
        expect.objectContaining({ requestId: plain.requestId, requestHash: createHash('sha256').update(JSON.stringify({ task: plain.task, baseline: plain.baseline, workflow: 'quick-task' })).digest('hex') }),
      ]) });
    });
    it('without a workflow keeps the built-in quick-task definition even when the catalog shadows the name', async () => {
      catalog('quick-task', ['name: quick-task', 'steps:', '  - id: shadow', '    prompt: "{{task}}"'].join('\n'));
      const { workerId } = await f.service.spawn(f.caller, input());
      expect(f.store.getRun(workerId)).toMatchObject({ workflow: 'quick-task', workflowDef: { ...QUICK_TASK_WORKFLOW, steps: [{ ...QUICK_TASK_WORKFLOW.steps[0]!, runner: 'claude', model: 'opus' }] } });
      expect(f.store.getRun(workerId)!.steps.map(step => step.id)).toEqual(['task']);
      const explicit = await f.service.spawn(f.caller, { ...input(), workflow: 'quick-task' });
      expect(f.store.getRun(explicit.workerId)!.steps.map(step => step.id)).toEqual(['task']);
    });
  });
  it('publishes concrete private identity before worker events/enqueue and never rewrites it on replay', async () => {
    const request = input(); let publishedIdentity: unknown;
    onRunWrite(f.store.lifecycle, run => { if (run.delegation?.role === 'worker') publishedIdentity = readWorkerIdentity(f.store.taskExecutions, run.id); });
    const worker = await f.service.spawn(f.caller, request);
    const account = { provider: 'claude', profileId: 'default', homePath: f.root, claudeLayout: { kind: 'relocated' } };
    expect(publishedIdentity).toEqual({ kind: 'accepted', grants: {}, account, model: 'opus', effort: 'high',
      steps: [{ stepId: 'task', account, grants: {}, model: 'opus', effort: 'high' }] });
    const path = join(f.root, '.ai/squawk/runs', `${worker.workerId}.identity.json`);
    const before = readFileSync(path, 'utf8');
    vi.mocked(f.manager.delegationExecutionSettings).mockReturnValue({ cwd: f.root, runner: 'claude', agentProfile: 'other', accountBinding: { provider: 'claude', profileId: 'other', homePath: '/different', claudeLayout: { kind: 'relocated' } } });
    expect(await f.service.spawn(f.caller, request)).toEqual(worker); expect(readFileSync(path, 'utf8')).toBe(before);
    expect(JSON.stringify(f.store.queries.listRuns()) + JSON.stringify(f.store.eventLog.readEvents(worker.workerId))).not.toContain('homePath');
  });
  it('cannot accept a worker without a concrete account binding', async () => {
    vi.mocked(f.manager.delegationExecutionSettings).mockReturnValue({ cwd: f.root, runner: 'claude', agentProfile: 'default' });
    await expect(f.service.spawn(f.caller, input())).rejects.toThrow();
    expect(f.store.queries.listRuns()).toHaveLength(1); expect(f.parent.delegation).toMatchObject({ receipts: [] });
  });
  it('publishes neither receipt nor worker when private identity cannot be written', async () => {
    f.store.persistence.flush();
    const writer = f.store.taskExecutions;
    const write = writer.writeWorkerIdentity.bind(writer);
    vi.spyOn(writer, 'writeWorkerIdentity').mockImplementation((id, identity) => {
      mkdirSync(join(f.root, '.ai/squawk/runs', `${id}.identity.json`), { recursive: true });
      write(id, identity);
    });
    await expect(f.service.spawn(f.caller, input())).rejects.toThrow();
    expect(f.store.queries.listRuns()).toHaveLength(1); expect(f.parent.delegation).toMatchObject({ receipts: [] });
    f.store.close(); // a restart: the old store must not still own the parent's family
    const reopened = RunStore.open(join(f.root, '.ai/squawk'), { keepLive: true });
    expect(reopened.queries.listRuns()).toHaveLength(1); expect(reopened.getRun(f.parent.id)?.delegation).toMatchObject({ receipts: [] }); reopened.persistence.flush();
  });
  it('authorizes before replay and rejects copied caller, wrong project, and worker credentials', async () => {
    const request = input(); const worker = await f.service.spawn(f.caller, request);
    for (const caller of [{ ...f.caller } as Caller, f.credentials.authenticate(f.credentials.issue('elsewhere', f.parent.id, 'new'))!]) {
      await expect(f.service.spawn(caller, request)).rejects.toMatchObject({ code: 'denied_scope' });
    }
    // hearsay-tools/squawk#3819: a worker's request ID is its own, so the root's request replays nothing for it;
    // this worker is queued, and one that runs is refused the isolated kind.
    const asWorker = f.credentials.authenticate(f.credentials.issue('project', worker.workerId, 'new'))!;
    await expect(f.service.spawn(asWorker, request)).rejects.toMatchObject({ code: 'incompatible_state' });
    setRunStatus(f.store, worker.workerId, RUN_STATUS.running);
    await expect(f.service.spawn(asWorker, { ...request, workspace: 'isolated' })).rejects.toMatchObject({ code: 'denied_scope' });
  });
  it('blocks spawn/steer/wait during parent Finish, keeping inspect/stop/cleanup usable', async () => {
    const request = input(); const { workerId } = await f.service.spawn(f.caller, request);
    const parent = f.store.getRun(f.parent.id)!;
    if (parent.delegation?.role !== 'root') throw Error('parent');
    f.store.commitDelegation([{ id: parent.id, delegation: { ...parent.delegation, finishRequestedAt: new Date().toISOString() } }]);
    await expect(f.service.spawn(f.caller, request)).rejects.toMatchObject({ code: 'incompatible_state' });
    await expect(f.service.steer(f.caller, { workerId }, { text: 'hello' })).rejects.toMatchObject({ code: 'incompatible_state' });
    await expect(f.service.wait(f.caller, { workerIds: [workerId], timeoutSeconds: 600 })).rejects.toMatchObject({ code: 'incompatible_state' });
    expect(await f.service.inspect(f.caller, { workerId })).toMatchObject({ workerId });
    expect(await f.service.stop(f.caller, { workerId })).toEqual({ workerId, state: 'terminated' });
    expect(await f.service.destroy(f.caller, { workerId })).toEqual({ workerId, state: 'complete', remaining: [] });
  });
  it('serializes cleanup, preserves tombstone/history, and permits inspection and human retry with workers off', async () => {
    const { workerId } = await f.service.spawn(f.caller, input());
    f.store.eventLog.appendEvent(workerId, { type: 'note', message: 'history retained' });
    const result = await Promise.all([f.service.destroy(f.caller, { workerId }), f.service.destroy(f.caller, { workerId })]);
    expect(result).toEqual([{ workerId, state: 'complete', remaining: [] }, { workerId, state: 'complete', remaining: [] }]);
    expect(f.store.getRun(workerId)?.delegation).toMatchObject({ destroy: { phase: 'complete', remaining: [] } });
    expect(f.store.eventLog.readEvents(workerId).some(e => e.message === 'history retained')).toBe(true);
    f.store.updateRun(f.parent.id, { allowWorkers: false, allowMessaging: false });
    expect(await f.service.inspect(f.caller, { workerId })).toMatchObject({ workerId });
    expect(await f.service.destroyForHuman('project', workerId)).toEqual({ workerId, state: 'complete', remaining: [] });
  });
  it('does not clean unknown termination; durably records exact remaining resources', async () => {
    const { workerId } = await f.service.spawn(f.caller, input());
    f.store.taskExecutions.commitTaskExecutionStart(workerId, { subject: 'worker' }); // restart provenance: process result not known
    vi.spyOn(f.manager, 'awaitRunTermination').mockResolvedValue(false);
    expect(await f.service.destroy(f.caller, { workerId })).toMatchObject({ state: 'incomplete', remaining: ['process', 'worktree', 'branch'] });
    expect(f.store.getRun(workerId)?.delegation).toMatchObject({ destroy: { phase: 'incomplete', remaining: ['process', 'worktree', 'branch'] } });
  });
  it("runs the removal releases of a destroyed worker before its checkout is removed (#781 final review)", async () => {
    const { workerId } = await f.service.spawn(f.caller, input());
    f.store.taskExecutions.commitTaskExecutionStart(workerId, { subject: 'worker' });
    const workspace = await ensureOwnedWorkspace(f.root, f.store.getRun(workerId)!);
    setRunStatus(f.store, workerId, RUN_STATUS.review, { worktreePath: workspace.path, branch: workspace.branch });
    expect(f.store.taskExecutions.commitTaskExecutionComplete(workerId, f.store.taskExecutions.readTaskExecution(workerId)!.generation)).toBe(true);
    const released: Array<{ runId: string; checkoutExisted: boolean }> = [];
    const reset = onRemovalRelease(async ({ runId }) => { released.push({ runId, checkoutExisted: existsSync(workspace.path) }); });
    try {
      expect(await f.service.destroy(f.caller, { workerId })).toMatchObject({ state: 'complete', remaining: [] });
    } finally {
      reset();
    }
    expect(released).toEqual([{ runId: workerId, checkoutExisted: true }]);
    expect(existsSync(workspace.path)).toBe(false);
  });

  it('retries a persisted incomplete destroy after termination becomes proven', async () => {
    await f.close();
    f = fixture(workerCleanups({ backoff: { fastMs: 50, fastCount: 100, capMs: 50 } }));
    const { workerId } = await f.service.spawn(f.caller, input());
    f.store.taskExecutions.commitTaskExecutionStart(workerId, { subject: 'worker' });
    const worker = f.store.getRun(workerId)!;
    const workspace = await ensureOwnedWorkspace(f.root, worker);
    setRunStatus(f.store, workerId, RUN_STATUS.review, { worktreePath: workspace.path, branch: workspace.branch });
    const termination = vi.spyOn(f.manager, 'awaitRunTermination').mockResolvedValue(false);
    expect(await f.service.destroy(f.caller, { workerId })).toMatchObject({ state: 'incomplete', remaining: ['process', 'worktree', 'branch'] });
    expect(f.store.getRun(workerId)?.delegation).toMatchObject({ destroy: { phase: 'incomplete' } });
    termination.mockRestore();
    // Recovery supplied the real process proof. The accepted destroy intent must finish itself.
    const generation = f.store.taskExecutions.readTaskExecution(workerId)?.generation;
    expect(generation).toBeDefined();
    expect(f.store.taskExecutions.commitTaskExecutionComplete(workerId, generation!)).toBe(true);
    await waitForRunWrite(f.store.lifecycle, () => expect(f.store.getRun(workerId)?.delegation).toMatchObject({ destroy: { phase: 'complete', remaining: [] } }));
  });
  it('resumes a persisted destroy after recovery and cancels pending retries on detach', async () => {
    const { workerId } = await f.service.spawn(f.caller, input());
    const worker = f.store.getRun(workerId)!;
    const generation = f.store.taskExecutions.commitTaskExecutionStart(workerId, { subject: 'worker' });
    const workspace = await ensureOwnedWorkspace(f.root, worker);
    setRunStatus(f.store, workerId, RUN_STATUS.review, { worktreePath: workspace.path, branch: workspace.branch });
    expect(f.store.taskExecutions.commitTaskExecutionComplete(workerId, generation)).toBe(true);
    const current = f.store.getRun(workerId)!;
    if (current.delegation?.role !== 'worker') throw Error('worker');
    f.store.commitDelegation([{ id: workerId, delegation: { ...current.delegation, destroy: {
      requestedAt: new Date().toISOString(), phase: 'incomplete', remaining: ['worktree', 'branch'],
    } } }]);

    const restarted = new DelegationService(workerCleanups({ backoff: { fastMs: 50, fastCount: 100, capMs: 50 } }));
    const cleanups = () => [...workerCleanupInternals(restarted)];
    const detach = restarted.registerProject({ home: testHome(), id: 'project', root: f.root, store: f.store, manager: f.manager });
    restarted.armDestroyRetries('project');
    const [armed] = cleanups();
    expect(armed?.destroyRetryTimers.get('project')?.has(workerId)).toBe(true);
    detach();
    // The detach disarms the retry before its first tick, and leaves no cleanup to arm another.
    expect(armed?.destroyRetryTimers.size).toBe(0);
    expect(cleanups()).toEqual([]);
    expect(f.store.getRun(workerId)?.delegation).toMatchObject({ destroy: { phase: 'incomplete' } });
    expect(existsSync(workspace.path)).toBe(true);

    const stale = restarted.registerProject({ home: testHome(), id: 'project', root: f.root, store: f.store, manager: f.manager });
    restarted.armDestroyRetries('project');
    const [staleCleanup] = cleanups();
    expect(staleCleanup?.destroyRetryTimers.get('project')?.has(workerId)).toBe(true);
    const replacementManager = replacementManagerFor(f);
    const replaced = restarted.registerProject({ home: testHome(), id: 'project', root: f.root, store: f.store, manager: replacementManager });
    // The replacement disarms the replaced registration's retry before its first tick.
    expect(staleCleanup?.destroyRetryTimers.size).toBe(0);
    const [replacement] = cleanups();
    expect(replacement).not.toBe(staleCleanup);
    stale(); // a stale detach must not detach the replacement
    expect(cleanups()).toEqual([replacement]);
    expect(f.store.getRun(workerId)?.delegation).toMatchObject({ destroy: { phase: 'incomplete' } });
    replaced();
    replacementManager.dispose();

    const attach = restarted.registerProject({ home: testHome(), id: 'project', root: f.root, store: f.store, manager: f.manager });
    restarted.armDestroyRetries('project');
    await waitForRunWrite(f.store.lifecycle, () => expect(f.store.getRun(workerId)?.delegation).toMatchObject({ destroy: { phase: 'complete', remaining: [] } }));
    expect(existsSync(workspace.path)).toBe(false);
    attach();
  });
  it.each([false, true])('revokes an in-flight retry after project replacement when termination resolves %s', async terminated => {
    await f.close();
    f = fixture(workerCleanups({ backoff: { fastMs: 50, fastCount: 100, capMs: 50 } }));
    const { workerId } = await f.service.spawn(f.caller, input());
    const worker = f.store.getRun(workerId)!;
    const generation = f.store.taskExecutions.commitTaskExecutionStart(workerId, { subject: 'worker' });
    const workspace = await ensureOwnedWorkspace(f.root, worker);
    setRunStatus(f.store, workerId, RUN_STATUS.review, { worktreePath: workspace.path, branch: workspace.branch });
    expect(f.store.taskExecutions.commitTaskExecutionComplete(workerId, generation)).toBe(true);
    const current = f.store.getRun(workerId)!;
    if (current.delegation?.role !== 'worker') throw Error('worker');
    f.store.commitDelegation([{ id: workerId, delegation: { ...current.delegation, destroy: {
      requestedAt: new Date().toISOString(), phase: 'incomplete', remaining: ['worktree', 'branch'],
    } } }]);
    let release!: (value: boolean) => void;
    const held = new Promise<boolean>(resolve => { release = resolve; });
    const termination = vi.spyOn(f.manager, 'awaitRunTermination').mockReturnValue(held);
    const attempts = scheduledDestroyAttempts(f.service);
    f.service.armDestroyRetries('project');
    // bound: the scheduled attempt must reach its held termination before replacement.
    await vi.waitFor(() => expect(termination).toHaveBeenCalledOnce(), { timeout: 10_000 });
    const replacementManager = replacementManagerFor(f);
    const detachReplacement = f.service.registerProject({ home: testHome(), id: 'project', root: f.root, store: f.store, manager: replacementManager });
    const writes = vi.spyOn(f.store, 'commitDelegation');
    const results = vi.spyOn(f.store.taskResults, 'commit');
    const events = vi.spyOn(f.store.eventLog, 'appendEvent');
    release(terminated);
    // Await the attempt itself so every write it could make precedes the absence checks.
    await attempts[0];
    expect(writes).not.toHaveBeenCalled();
    expect(results).not.toHaveBeenCalled();
    expect(events).not.toHaveBeenCalled();
    expect(f.store.getRun(workerId)?.delegation).toMatchObject({ destroy: { phase: 'terminating' } });
    expect(existsSync(workspace.path)).toBe(true);
    detachReplacement();
    replacementManager.dispose();
  });
  it('revokes cleanup inside Git preflight before an old project removes owned resources', async () => {
    const { workerId } = await f.service.spawn(f.caller, input());
    const worker = f.store.getRun(workerId)!;
    const generation = f.store.taskExecutions.commitTaskExecutionStart(workerId, { subject: 'worker' });
    const workspace = await ensureOwnedWorkspace(f.root, worker);
    setRunStatus(f.store, workerId, RUN_STATUS.review, { worktreePath: workspace.path, branch: workspace.branch });
    expect(f.store.taskExecutions.commitTaskExecutionComplete(workerId, generation)).toBe(true);

    const bin = join(f.root, 'git-shim');
    const armed = join(bin, 'armed');
    const blocked = join(bin, 'blocked');
    const reached = signalPipe();
    const release = join(bin, 'release');
    mkdirSync(bin);
    const wrapper = join(bin, 'git');
    writeFileSync(wrapper, [
      '#!/bin/sh',
      'if [ -e "$TEST_OWNED_GIT_ARMED" ] && [ "$1" = "worktree" ] && [ "$2" = "list" ] && [ ! -e "$TEST_OWNED_GIT_BLOCKED" ]; then',
      '  : > "$TEST_OWNED_GIT_BLOCKED"',
      '  echo blocked > "$TEST_OWNED_GIT_REACHED"',
      '  while [ ! -e "$TEST_OWNED_GIT_RELEASE" ]; do sleep 0.01; done',
      'fi',
      'exec "$TEST_OWNED_REAL_GIT" "$@"',
    ].join('\n'));
    chmodSync(wrapper, 0o755);
    vi.stubEnv('TEST_OWNED_REAL_GIT', execFileSync('which', ['git'], { encoding: 'utf8' }).trim());
    vi.stubEnv('TEST_OWNED_GIT_ARMED', armed);
    vi.stubEnv('TEST_OWNED_GIT_BLOCKED', blocked);
    vi.stubEnv('TEST_OWNED_GIT_REACHED', reached.path);
    vi.stubEnv('TEST_OWNED_GIT_RELEASE', release);
    vi.stubEnv('PATH', `${bin}:${process.env.PATH}`);
    const originalCommit = f.store.taskResults.commit.bind(f.store.taskResults);
    const results = vi.spyOn(f.store.taskResults, 'commit').mockImplementation((runId, value, diff, opts) => {
      const committed = originalCommit(runId, value, diff, opts);
      writeFileSync(armed, '');
      return committed;
    });

    const destroying = f.service.destroy(f.caller, { workerId });
    void destroying.catch(() => {});
    let detachReplacement: (() => void) | undefined;
    let replacementManager: FakeRunManager | undefined;
    try {
      await reached.written;
      replacementManager = replacementManagerFor(f);
      detachReplacement = f.service.registerProject({ home: testHome(), id: 'project', root: f.root, store: f.store, manager: replacementManager });
      const oldResults = results.mock.calls.length;
      const writes = vi.spyOn(f.store, 'commitDelegation');
      const events = vi.spyOn(f.store.eventLog, 'appendEvent');
      writeFileSync(release, '');
      await expect(destroying).rejects.toMatchObject({ code: 'denied_scope' });
      expect(writes).not.toHaveBeenCalled();
      expect(events).not.toHaveBeenCalled();
      expect(results).toHaveBeenCalledTimes(oldResults);
      expect(existsSync(workspace.path)).toBe(true);
      expect(execFileSync('git', ['branch', '--list', workspace.branch], { cwd: f.root, encoding: 'utf8' }).trim()).not.toBe('');
    } finally {
      writeFileSync(release, '');
      detachReplacement?.();
      replacementManager?.dispose();
    }
  });
  it('retains already-cleaned resources across an incomplete termination retry', async () => {
    const { workerId } = await f.service.spawn(f.caller, input());
    const worker = f.store.getRun(workerId)!;
    if (worker.delegation?.role !== 'worker') throw Error('worker');
    f.store.commitDelegation([{ id: workerId, delegation: { ...worker.delegation, destroy: { requestedAt: new Date().toISOString(), phase: 'incomplete', remaining: ['branch'] } } }]);
    vi.spyOn(f.manager, 'awaitRunTermination').mockResolvedValue(false);
    expect(await f.service.destroy(f.caller, { workerId })).toMatchObject({ state: 'incomplete', remaining: ['process', 'branch'] });
  });
  it('replays a spawn-only authority without requiring an unrelated inspect grant', async () => {
    const request = input(); const result = await f.service.spawn(f.caller, request);
    const parent = f.store.getRun(f.parent.id)!;
    if (parent.delegation?.role !== 'root') throw Error('parent');
    f.store.commitDelegation([{ id: parent.id, delegation: { ...parent.delegation, permissions: ['spawn'] } }]);
    expect(await f.service.spawn(f.caller, request)).toEqual(result);
  });
  // Exercise 33+ real durable creations; this is not a 5s filesystem throughput assertion.
  it('frees capacity only after verified destroy; worker 33 spawns and replay survives (#816)', { timeout: 60_000 }, async () => {
    const first = input(); const result = await f.service.spawn(f.caller, first);
    for (let n = 1; n < 32; n++) await f.service.spawn(f.caller, input());
    await expect(f.service.spawn(f.caller, input())).rejects.toMatchObject({ code: 'capacity_limit', message: expect.stringContaining('32 outstanding workers') });
    expect(await f.service.destroy(f.caller, { workerId: result.workerId })).toMatchObject({ state: 'complete' });
    const thirtyThird = await f.service.spawn(f.caller, input());
    expect(thirtyThird.workerId).not.toBe(result.workerId);
    await expect(f.service.spawn(f.caller, input())).rejects.toMatchObject({ code: 'capacity_limit' });
    expect(await f.service.spawn(f.caller, first)).toEqual(result);
    // Every run, the destroyed worker included: it is settled, so no longer in memory (#779).
    expect(runIds(f.store)).toHaveLength(34);
  });
  it('keeps capacity during incomplete cleanup and releases it once when a retry completes (#816)', { timeout: 60_000 }, async () => {
    const { workerId } = await f.service.spawn(f.caller, input());
    for (let n = 1; n < 32; n++) await f.service.spawn(f.caller, input());
    const termination = vi.spyOn(f.manager, 'awaitRunTermination').mockResolvedValue(false);
    expect(await f.service.destroy(f.caller, { workerId })).toMatchObject({ state: 'incomplete' });
    await expect(f.service.spawn(f.caller, input())).rejects.toMatchObject({ code: 'capacity_limit' });
    termination.mockRestore();
    expect(await f.service.destroy(f.caller, { workerId })).toMatchObject({ state: 'complete' });
    expect(await f.service.destroy(f.caller, { workerId })).toMatchObject({ state: 'complete' });
    await f.service.spawn(f.caller, input());
    await expect(f.service.spawn(f.caller, input())).rejects.toMatchObject({ code: 'capacity_limit' });
  });
  it('admits exactly one of two concurrent spawns at 31 outstanding (#816)', { timeout: 60_000 }, async () => {
    for (let n = 0; n < 31; n++) await f.service.spawn(f.caller, input());
    const settled = await Promise.allSettled([f.service.spawn(f.caller, input()), f.service.spawn(f.caller, input())]);
    expect(settled.filter(entry => entry.status === 'fulfilled')).toHaveLength(1);
    expect(settled.find(entry => entry.status === 'rejected')).toMatchObject({ reason: { code: 'capacity_limit' } });
  });
  it('queues attributed steering and denies the 33rd undelivered message', async () => {
    const { workerId } = await f.service.spawn(f.caller, input());
    for (let n = 0; n < 32; n++) expect(await f.service.steer(f.caller, { workerId }, { text: `/skill note ${n}` })).toEqual({ workerId, state: 'queued' });
    await expect(f.service.steer(f.caller, { workerId }, { text: 'excess' })).rejects.toMatchObject({ code: 'capacity_limit' });
    expect(f.store.getRun(workerId)?.agentInputs?.[0]).toMatchObject({ source: agentInputSchema.shape.source.enum.agent, parentRunId: f.parent.id, text: '/skill note 0' });
  });
  it('rejects generated credentials in agent task/steering text before persistence or delivery', async () => {
    f.store.redaction.registerSessionSecret(f.token);
    await expect(f.service.spawn(f.caller, { ...input(), task: `use ${f.token}` })).rejects.toMatchObject({ code: 'invalid_input' });
    expect(f.store.queries.listRuns()).toHaveLength(1);
    const { workerId } = await f.service.spawn(f.caller, input());
    await expect(f.service.steer(f.caller, { workerId }, { text: `use ${f.token}` })).rejects.toMatchObject({ code: 'invalid_input' });
    expect(JSON.stringify(f.store.queries.listRuns()) + JSON.stringify(f.store.eventLog.readEvents(workerId))).not.toContain(f.token);
    expect(f.store.getRun(workerId)?.agentInputs ?? []).toEqual([]);
  });
  it('does not reveal absent or unrelated workers for any targeted operation', async () => {
    const unrelated = f.store.createRun({ title: 'other', task: 'other', workflow: 'quick-task', steps: [] });
    for (const workerId of [randomUUID(), unrelated.id]) {
      for (const op of ['inspect', 'stop', 'destroy', 'diff'] as const) await expect(f.service[op](f.caller, { workerId })).rejects.toMatchObject({ code: 'denied_scope', message: 'Worker scope denied' });
      await expect(f.service.steer(f.caller, { workerId }, { text: 'hello' })).rejects.toMatchObject({ code: 'denied_scope' });
      await expect(f.service.wait(f.caller, { workerIds: [workerId], timeoutSeconds: 600 })).rejects.toMatchObject({ code: 'denied_scope' });
    }
  });
});

// Real Git, real holder processes and real retry ticks: waits of a few seconds are the cadence under test.
