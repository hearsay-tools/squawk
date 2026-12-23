import { makeRunRecord, makeStepState } from '@open-mercato/cezar-contract/test-factories.testkit';
import { expect, it } from 'vitest';
import { runnersSealed } from '../core/runner-registry.ts';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { antigravityRunner } from '../runners/antigravity/definition.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { withUsage } from './task-projections.ts';

const run = (backend: string) => makeRunRecord({ runner: backend, steps: [makeStepState({ sessionId: 'sess-1', backend })] });

it('leaves out what only a runner answers until the runner registry is sealed', () => {
  expect(runnersSealed()).toBe(false);
  for (const backend of ['claude', 'antigravity']) {
    const shown = withUsage(run(backend), null);
    expect(shown).toMatchObject({ runner: backend, finishBlocked: null });
    expect(shown).not.toHaveProperty('cliResumeCommand');
    expect(shown).not.toHaveProperty('cliHandoff');
  }

  sealTestRunners(claudeRunner, antigravityRunner);
  const claude = withUsage(run('claude'));
  expect(claude.cliResumeCommand).toContain('--resume sess-1');
  expect(claude).not.toHaveProperty('cliHandoff');
  const antigravity = withUsage(run('antigravity'));
  expect(antigravity.cliHandoff).toBe(false);
  expect(antigravity).not.toHaveProperty('cliResumeCommand');
});
