import '../built-in-wait-kinds.testkit.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { codexRunner } from '../runners/codex/definition.ts';
import { piRunner } from '../runners/pi/definition.ts';
import { Home } from '../home/home.ts';
import { useTestHome } from '../home/test-home.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { STEP_KIND } from '@open-mercato/cezar-contract/test-factories.testkit';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RunStore } from '../runs/store.ts';
import { agentAccountsPath } from '../paths.ts';
import { mergeWriteAgentAccounts } from '../workspace/agent-accounts.ts';
import { registerProject } from '../workspace/projects.ts';
import type { RunManager } from './run.ts';
import { buildChildEnv } from '../core/agent-env.ts';
import { writeWorkerIdentity } from '../core/execution-identity.ts';
import { agentEnvForStep } from './run/launch-context.ts';
import { isTrustedAccountHome } from '../workspace/agent-profiles.ts';
import { selectDelegationExecutionSettings } from './run/execution-settings.ts';

sealTestRunners(claudeRunner, codexRunner, piRunner);

/**
 * Which agent account a STEP spawns under (spec 2026-07-29-agent-profiles).
 *
 * Exercised at the `agentEnvForStep` seam rather than through a real run: the point under test is
 * the resolution order and the exact variable handed to the child, and a full dry-run would prove
 * neither (the mock CLI does not echo its environment).
 */
describe('RunManager agent-profile resolution', () => {
  const savedHome = process.env.HSQ_HOME;
  let home: string;
  let repoRoot: string;
  let store: RunStore;

  const resolveStepEnv = (runId: string, backend: Parameters<typeof agentEnvForStep>[3], options?: Parameters<typeof agentEnvForStep>[4]) => {
    const context = { home: testHome(), store, repoRoot, dataDir: join(repoRoot, '.ai/squawk') };
    return agentEnvForStep(context, undefined, runId, backend, options);
  };

  beforeEach(async () => {
    home = mkdtempSync(join(realpathSync(tmpdir()), 'cez-profile-wiring-home-'));
    repoRoot = mkdtempSync(join(realpathSync(tmpdir()), 'cez-profile-wiring-repo-'));
    useTestHome(home ? Home.sandbox(home) : undefined);
    vi.stubEnv('HOME', home);
    vi.stubEnv('CODEX_HOME', join(home, 'codex'));
    vi.stubEnv('PI_CODING_AGENT_DIR', join(home, 'pi'));
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude'));
    store = RunStore.open(join(repoRoot, '.ai/squawk'));
    await registerProject(repoRoot, undefined, testHome());
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    store.persistence.flush();
    for (const dir of [home, repoRoot]) rmSync(dir, { recursive: true, force: true });
    if (savedHome === undefined) useTestHome(undefined);
    else useTestHome(savedHome ? Home.sandbox(savedHome) : undefined);
  });

  const addAccount = async (id: string, provider: 'claude' | 'codex' | 'pi', dir: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'settings.json'), '{}', 'utf8');
    await mergeWriteAgentAccounts((store) => {
      store.accounts.push({ id, provider, configDir: dir, label: id, addedAt: '' });
    }, testHome());
  };

  const selectAccount = async (provider: 'claude' | 'codex' | 'pi', id: string) => {
    await mergeWriteAgentAccounts((store) => {
      const root = realpathSync(repoRoot);
      store.selections[root] = { ...store.selections[root], [provider]: id };
    }, testHome());
  };

  const newRun = (over: Parameters<RunManager['startRun']>[1] = { task: 't' }) =>
    store.createRun({
      title: 't',
      workflow: 'quick-task',
      task: over.task,
      runner: over.runner,
      agentProfile: over.agentProfile,
      steps: [{ id: 'work', name: 'work', kind: STEP_KIND.agent }],
    });

  it('adds NOTHING for the default account — the zero-config env is untouched', async () => {
    const run = newRun();
    const { env, profileId } = await resolveStepEnv(run.id, 'claude');
    expect(profileId).toBe('default');
    // The base run env only: the notes folder plus the task-scoped temp directory (#785). Launch parts (artifacts) add theirs at launch. No ACCOUNT
    // variable, which is this test's subject.
    expect(Object.keys(env).sort()).toEqual([
      'HSQ_TASK_DIR',
      'HSQ_TASK_ID',
      'TEMP',
      'TMP',
      'TMPDIR',
    ]);
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(env.CODEX_HOME).toBeUndefined();
  });

  it('points the CLI at the project\'s account and reports the id to record', async () => {
    await addAccount('work', 'claude', join(home, 'claude-klaudiusz'));
    await selectAccount('claude', 'work');
    const run = newRun();
    const { env, profileId } = await resolveStepEnv(run.id, 'claude');
    expect(profileId).toBe('work');
    expect(env.CLAUDE_CONFIG_DIR).toBe(join(home, 'claude-klaudiusz'));
    // The run's own variables still ride along — the account is additive, not a replacement.
    expect(env.HSQ_TASK_ID).toBe(run.id);
  });

  it('resolves each step of a MIXED-backend workflow against its own provider', async () => {
    await addAccount('work', 'claude', join(home, 'claude-klaudiusz'));
    await addAccount('cx', 'codex', join(home, 'codex-klaudiusz'));
    await selectAccount('claude', 'work');
    await selectAccount('codex', 'cx');
    const run = newRun();

    const claudeStep = await resolveStepEnv(run.id, 'claude');
    const codexStep = await resolveStepEnv(run.id, 'codex');

    expect(claudeStep.env).toMatchObject({ CLAUDE_CONFIG_DIR: join(home, 'claude-klaudiusz') });
    expect(claudeStep.env.CODEX_HOME).toBeUndefined();
    expect(codexStep.env).toMatchObject({ CODEX_HOME: join(home, 'codex-klaudiusz') });
    expect(codexStep.env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it('lets the composer override the project — but only for the run\'s OWN runner', async () => {
    await addAccount('work', 'claude', join(home, 'claude-klaudiusz'));
    await addAccount('client', 'claude', join(home, 'claude-client'));
    await addAccount('cx', 'codex', join(home, 'codex-klaudiusz'));
    await selectAccount('claude', 'work');
    await selectAccount('codex', 'cx');
    const run = newRun({ task: 't', runner: 'claude', agentProfile: 'client' });

    // The run's runner takes the override…
    expect((await resolveStepEnv(run.id, 'claude')).profileId).toBe('client');
    // …a step on a different backend does not: "use my other Claude login" says nothing about
    // which Codex account a mixed workflow should bill.
    expect((await resolveStepEnv(run.id, 'codex')).profileId).toBe('cx');
  });

  it('a RECORDED step profile wins over everything — resume must not follow a changed default', async () => {
    await addAccount('work', 'claude', join(home, 'claude-klaudiusz'));
    const run = newRun();
    // The project has since been switched to the personal account, but the session this
    // continuation resumes lives in the work account's own `sessions/` folder.
    const resolved = await resolveStepEnv(run.id, 'claude', { recordedProfileId: 'work' });
    expect(resolved.profileId).toBe('work');
    expect(resolved.env.CLAUDE_CONFIG_DIR).toBe(join(home, 'claude-klaudiusz'));
  });

  it('fails closed when the project root is unknown and for linked account homes', async () => {
    const outside = join(home, 'outside'); mkdirSync(outside, { recursive: true });
    expect(isTrustedAccountHome(outside, undefined)).toBe(false);
    const link = join(home, 'linked'); symlinkSync(outside, link, 'dir');
    expect(isTrustedAccountHome(link, repoRoot)).toBe(false);
  });

  it('does not trust an account home inside the project checkout', async () => {
    const projectAccount = join(repoRoot, 'account');
    await addAccount('project', 'codex', projectAccount);
    await selectAccount('codex', 'project');
    const resolved = await resolveStepEnv(newRun().id, 'codex');
    expect(resolved.profileId).toBe('project');
    expect(resolved.env.CODEX_HOME).toBe(projectAccount);
    expect(resolved.accountHome).toBeUndefined();
  });

  it('keeps the worker CLI pin but denies discovery on Continue after a case-only account path change', async () => {
    const pinned = join(home, 'codex-work');
    const alternate = join(home, 'Codex-work');
    await addAccount('work', 'codex', pinned);
    // These spellings may refer to one directory or two. Both must be usable independently.
    mkdirSync(alternate, { recursive: true });
    await selectAccount('codex', 'work');
    const parent = newRun({ task: 'parent', runner: 'codex' });
    const profile = await resolveStepEnv(parent.id, 'codex');
    const settings = { cwd: repoRoot, runner: 'codex', agentProfile: profile.profileId, accountBinding: profile.accountBinding };
    const delegated = await selectDelegationExecutionSettings(repoRoot, settings, {}, undefined, testHome(), async () => ({}));
    const account = delegated.accountBinding!;
    expect(account).toMatchObject({ profileId: 'work', homePath: pinned, providerDiscoveryHome: pinned });
    const run = newRun({ task: 'worker', runner: 'codex', agentProfile: 'work' });
    store.updateRun(run.id, { delegation: { role: 'worker', permissions: [], parentRunId: parent.id,
      workspace: { kind: 'shared', baselineSha: 'a'.repeat(40), ownerRunId: run.id, hostRunId: parent.id, resourceId: run.id, path: repoRoot } } });
    writeWorkerIdentity(store.taskExecutions, run.id, { kind: 'accepted', account, grants: {} });
    const resume = () => resolveStepEnv(run.id, 'codex', { phase: 'continue', recordedProfileId: 'work' });
    expect(await resume()).toMatchObject({ profileId: 'work', accountHome: pinned, env: { CODEX_HOME: pinned } });

    await mergeWriteAgentAccounts(state => {
      state.accounts.find(row => row.id === 'work')!.configDir = alternate;
    }, testHome());
    expect(await resolveStepEnv(parent.id, 'codex')).toMatchObject({
      profileId: 'work', accountHome: alternate, env: { CODEX_HOME: alternate },
    });
    const continued = await resume();
    expect(continued.profileId).toBe('work');
    expect(continued.env.CODEX_HOME).toBe(pinned);
    expect(continued.accountHome).toBeUndefined();
  });

  it('does not restore the default trusted home for an invalid named selection', async () => {
    await selectAccount('codex', 'missing');
    const resolved = await resolveStepEnv(newRun().id, 'codex');
    expect(resolved.profileId).toBe('default');
    expect(resolved.accountHome).toBeUndefined();
  });

  it.each(['default', 'named', 'missing', 'linked', 'legacy'] as const)(
    'retains only trusted %s discovery on delegation and Continue', async kind => {
      const native = join(home, 'pi');
      const physical = join(home, 'physical');
      const link = join(home, 'linked');
      mkdirSync(native);
      mkdirSync(physical);
      if (kind === 'linked') symlinkSync(physical, link, 'dir');
      if (kind === 'named' || kind === 'linked') await addAccount(kind, 'pi', kind === 'linked' ? link : physical);
      const selected = kind === 'legacy' ? 'default' : kind;
      const parent = newRun({ task: 'parent', runner: 'pi', agentProfile: selected });
      const profile = await resolveStepEnv(parent.id, 'pi');
      const settings = { cwd: repoRoot, runner: 'pi', agentProfile: profile.profileId, accountBinding: profile.accountBinding };
      const delegated = await selectDelegationExecutionSettings(repoRoot, settings, {}, undefined, testHome(), async () => ({}));
      const account: NonNullable<typeof delegated.accountBinding> = kind === 'legacy' ? { provider: 'pi', profileId: 'default' } : delegated.accountBinding!;
      if (kind === 'linked') expect(account.homePath).toBe(physical);
      if (kind === 'default') expect(account.homePath).toBeUndefined();
      const run = newRun({ task: 'worker', runner: 'pi', agentProfile: account.profileId });
      store.updateRun(run.id, { delegation: { role: 'worker', permissions: [], parentRunId: parent.id,
        workspace: { kind: 'shared', baselineSha: 'a'.repeat(40), ownerRunId: run.id, hostRunId: parent.id, resourceId: run.id, path: repoRoot } } });
      writeWorkerIdentity(store.taskExecutions, run.id, { kind: 'accepted', account, grants: {} });
      const expected = kind === 'default' ? native : kind === 'named' ? physical : undefined;
      for (const phase of ['step-open', 'continue'] as const) {
        const result = await resolveStepEnv(run.id, 'pi', { phase, recordedProfileId: 'default' });
        expect(result.accountHome).toBe(expected);
        expect(result.env.PI_CODING_AGENT_DIR).toBe(account.homePath);
      }
      if (kind === 'default') {
        vi.stubEnv('PI_CODING_AGENT_DIR', physical);
        expect((await resolveStepEnv(run.id, 'pi', { phase: 'continue' })).accountHome).toBeUndefined();
      }
      await expect(selectDelegationExecutionSettings(repoRoot, settings, { agentProfile: 'unknown' }, undefined, testHome(), async () => ({})))
        .rejects.toThrow('Unknown pi account "unknown"');
    });

  it('degrades a deleted account to the default rather than failing the run', async () => {
    await addAccount('work', 'claude', join(home, 'claude-klaudiusz'));
    await selectAccount('claude', 'work');
    await mergeWriteAgentAccounts((store) => {
      store.accounts = [];
    }, testHome());
    const run = newRun();
    const { env, profileId } = await resolveStepEnv(run.id, 'claude');
    expect(profileId).toBe('default');
    expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
  });

  it('degrades to the default when the accounts file is unreadable', async () => {
    Home.seedBytes(testHome(), agentAccountsPath(testHome()), Buffer.from('{ not json'));
    const run = newRun();
    expect((await resolveStepEnv(run.id, 'claude')).profileId).toBe('default');
  });

  /** The pi rows own the variables that move pi's home, read from this process's env. */
  const agentVars = ['HOME', 'PI_CODING_AGENT_DIR'] as const;
  const ownAgentHome = () => {
    const saved = Object.fromEntries(agentVars.map((key) => [key, process.env[key]]));
    beforeEach(() => {
      for (const key of agentVars) delete process.env[key];
      process.env.HOME = home;
    });
    afterEach(() => {
      for (const key of agentVars) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    });
  };

  describe('pi accounts', () => {
    const provider = 'pi';
    const variable = 'PI_CODING_AGENT_DIR';
    const folder = () => join(home, 'pi-work', 'agent');

    ownAgentHome();

    it('adds NOTHING for the default account', async () => {
      const { env, profileId } = await resolveStepEnv(newRun().id, provider);
      expect(profileId).toBe('default');
      expect(env[variable]).toBeUndefined();
    });

    it('spawns the project\'s account under its own variable', async () => {
      await addAccount('work', provider, folder());
      await selectAccount(provider, 'work');
      const { env, profileId } = await resolveStepEnv(newRun().id, provider);
      expect(profileId).toBe('work');
      expect(env[variable]).toBe(folder());
    });

    it('keeps a Continue on the account the step recorded, whatever the project uses now', async () => {
      // A session only resumes inside the home that created it (pi: "No session found"), so the
      // recorded account must win.
      await addAccount('work', provider, folder());
      const resolved = await resolveStepEnv(newRun().id, provider, { recordedProfileId: 'work' });
      expect(resolved.profileId).toBe('work');
      expect(resolved.env[variable]).toBe(folder());
    });

    it('lets a host-exported value reach the default account, and a named account replace it', async () => {
      // `agent-env.ts` passes PI_* to pi, so a value the Squawk process carries reaches every
      // default session; a named account's `extraEnv` is applied after it.
      await addAccount('work', provider, folder());
      const source = { PATH: '/usr/bin', [variable]: '/host/pi-agent' } as NodeJS.ProcessEnv;
      const run = newRun();
      const asDefault = await resolveStepEnv(run.id, provider);
      expect(buildChildEnv({ backend: provider, source, extraEnv: asDefault.env })[variable]).toBe('/host/pi-agent');
      const asNamed = await resolveStepEnv(run.id, provider, { recordedProfileId: 'work' });
      expect(buildChildEnv({ backend: provider, source, extraEnv: asNamed.env })[variable]).toBe(folder());
    });
  });
});
