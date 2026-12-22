import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { codexRunner } from '../runners/codex/definition.ts';

sealTestRunners(codexRunner);
import { describe, expect, it } from 'vitest';
import { STEP_KIND, STEP_STATUS, makeRunRecord, makeStepState } from '@open-mercato/cezar-contract/test-factories.testkit';
import { opening, sessionAffinity } from './continuation-admission.ts';
import { RESTART_CONTINUATION_PROMPT, SAVED_RESTART_CONTINUATION_PROMPT } from './run/constants.ts';

// hearsay-tools/squawk#3337: a provider-error retry of a mixed-runner root keeps the held step's runner.
describe('sessionAffinity', () => {
  const step = makeStepState({ id: 'review', kind: STEP_KIND.agent, status: STEP_STATUS.failed, sessionId: 'claude-session', backend: 'claude' });
  const run = makeRunRecord({ runner: 'codex', steps: [step] });

  it('resumes the held step on its own runner for a provider retry', () => {
    expect(sessionAffinity(run, { retryRunner: 'claude' }, undefined, step, false)).toEqual({ originalRunner: 'claude', targetRunner: 'claude', resume: true });
  });

  it('resumes on the held step\'s own account for a provider retry', () => {
    const owned = makeStepState({ ...step, profileId: 'work-account' });
    const pinned = { ...run, agentProfile: 'personal', steps: [owned] };
    expect(sessionAffinity(pinned, { retryRunner: 'claude' }, undefined, owned, false)).toMatchObject({ targetRunner: 'claude', resume: true });
    expect(sessionAffinity(pinned, {}, undefined, owned, false)).toMatchObject({ resume: false });
  });

  it('keeps the run runner for any other Continue', () => {
    expect(sessionAffinity(run, {}, undefined, step, false)).toEqual({ originalRunner: 'codex', targetRunner: 'codex', resume: false });
  });
});

// hearsay-tools/squawk#5693: a run can hold the restart text that a build with the handoff file saved.
describe.each([['this build', RESTART_CONTINUATION_PROMPT], ['a build with the handoff file', SAVED_RESTART_CONTINUATION_PROMPT]])('the restart text of %s', (_build, text) => {
  const message = { id: 'continue-1', text, createdAt: new Date(0).toISOString() };

  it('becomes restart evidence when Squawk wrote it', () => {
    const evidence = { prompt: 'Continue.', resumeContext: { restarted: true } };
    expect(opening(message, { ...message, origin: 'lifecycle' }, false, undefined, {}, undefined)).toEqual(evidence);
    expect(opening(message, undefined, true, undefined, {}, undefined)).toEqual(evidence);
  });

  it('stays verbatim when a person wrote it', () => {
    const verbatim = { prompt: text, resumeContext: undefined };
    expect(opening(message, { ...message, origin: 'human' }, true, undefined, {}, undefined)).toEqual(verbatim);
    expect(opening(message, undefined, false, undefined, {}, undefined)).toEqual(verbatim);
  });
});
