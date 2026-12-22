import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DelegationPolicyError } from '../../core/delegation-error.ts';
import { fixture } from '../../features/workers/service.testkit.ts';
import { selectDelegationExecutionSettings } from './execution-settings.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { claudeRunner } from '../../runners/claude/definition.ts';
import { codexRunner } from '../../runners/codex/definition.ts';

sealTestRunners(claudeRunner, codexRunner);

describe('delegation execution settings boundary', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => {
    vi.stubEnv('HSQ_AGENT_MODELS_LOCKED', '0');
    f = fixture();
    vi.stubEnv('CLAUDE_CONFIG_DIR', f.root);
  });
  afterEach(async () => {
    await f.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('passes through a DelegationPolicyError from model validation unchanged', async () => {
    const error = new DelegationPolicyError('incompatible_state', 'catalog unavailable');
    await expect(f.manager.selectDelegationExecutionSettings(f.parent.id, {}, async () => {
      throw error;
    })).rejects.toBe(error);
  });

  it.each([
    { error: new Error('validation unavailable'), message: 'validation unavailable' },
    { error: 'unavailable', message: 'Worker execution selection is unavailable' },
  ])('maps other model validation failures to invalid_input: $message', async ({ error, message }) => {
    await expect(f.manager.selectDelegationExecutionSettings(f.parent.id, {}, async () => {
      throw error;
    })).rejects.toMatchObject({ code: 'invalid_input', message });
  });

  it('refuses a parent with no live session before resolving a selection', async () => {
    vi.mocked(f.manager.delegationExecutionSettings).mockRestore();
    const validate = vi.fn();
    await expect(f.manager.selectDelegationExecutionSettings(f.parent.id, {}, validate))
      .rejects.toMatchObject({ code: 'incompatible_state', message: 'Parent session settings unavailable' });
    expect(validate).not.toHaveBeenCalled();
  });

  it('uses an injected readModelSettings function when selecting cross-runner settings', async () => {
    vi.stubEnv('CODEX_HOME', f.root);
    const readModelSettings = vi.fn(async () => ({ model: 'gpt-5.1-codex', provider: 'openai' }));
    const parent = f.manager.delegationExecutionSettings(f.parent.id);
    const result = await selectDelegationExecutionSettings(
      f.root,
      parent,
      { backend: 'codex' },
      undefined,
      testHome(),
      readModelSettings,
    );
    expect(readModelSettings).toHaveBeenCalledWith('codex', f.root, expect.any(Object));
    expect(result.runner).toBe('codex');
    expect(result.model).toBe('gpt-5.1-codex');
    expect(result.modelIdentity).toBe('openai/gpt-5.1-codex');
  });

  it('strips parent runner extraTools on cross-runner delegation while preserving them on same-runner delegation', async () => {
    vi.stubEnv('CODEX_HOME', f.root);
    const readModelSettings = vi.fn(async (runner: string) => (
      runner === 'codex'
        ? { model: 'gpt-5.1-codex', provider: 'openai' }
        : { model: 'sonnet', provider: 'anthropic' }
    ));
    const parent = {
      ...f.manager.delegationExecutionSettings(f.parent.id),
      allowedTools: ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash', 'Artifact', 'ArtifactData'],
    };

    const sameRunner = await selectDelegationExecutionSettings(
      f.root,
      parent,
      { backend: 'claude' },
      undefined,
      testHome(),
      readModelSettings,
    );
    expect(sameRunner.allowedTools).toEqual(['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash', 'Artifact', 'ArtifactData']);

    const crossRunner = await selectDelegationExecutionSettings(
      f.root,
      parent,
      { backend: 'codex' },
      undefined,
      testHome(),
      readModelSettings,
    );
    expect(crossRunner.allowedTools).toEqual(['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash']);
  });
});
