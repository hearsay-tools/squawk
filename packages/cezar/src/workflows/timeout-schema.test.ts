import { describe, expect, it } from 'vitest';
import { skillStackOf, skillsToSteps, workflowStepSchema } from './types.ts';

describe('authored workflow timeout policy', () => {
  it.each([0, 150, 7_200_000, 2_147_483_647])('preserves timeoutMs %i', timeoutMs => {
    expect(workflowStepSchema.parse({ id: 'work', skill: 'implement', timeoutMs })).toMatchObject({ timeoutMs });
  });
  it.each([-1, 0.5, 2_147_483_648, Infinity, NaN, '1000', null])('rejects unsafe timeoutMs %s', timeoutMs => {
    expect(workflowStepSchema.safeParse({ id: 'work', prompt: '{{task}}', timeoutMs }).success).toBe(false);
  });
  it('rejects a timeout on a shell check', () => {
    expect(workflowStepSchema.safeParse({ id: 'check', command: 'npm test', timeoutMs: 1000 }).success).toBe(false);
  });
  it.each([0, 150])('does not discard authored timeoutMs %i when saving a skill workflow', timeoutMs => {
    const step = workflowStepSchema.parse({ id: 'implement', skill: 'implement', prompt: '{{task}}', timeoutMs });
    expect(skillStackOf([step])).toBeNull();
  });
  it('skill shorthand introduces no authored limit', () => {
    const steps = skillsToSteps(['implement', 'verify']);
    expect(steps).toEqual([
      { id: 'implement', name: 'implement', skill: 'implement', prompt: '{{task}}' },
      { id: 'verify', name: 'verify', skill: 'verify', prompt: '{{task}}' },
    ]);
    expect(skillStackOf(steps)).toEqual(['implement', 'verify']);
  });
});

it('keeps a staged skill as a full step and treats a formerly unknown stage as absent', () => {
  const skill = { id: 'check', skill: 'check', prompt: '{{task}}' };
  const step = workflowStepSchema.parse({ ...skill, stage: 'verify' });
  expect(step.stage).toBe('verify');
  expect(skillStackOf([step])).toBeNull();
  expect(skillStackOf([workflowStepSchema.parse({ ...skill, stage: 'other' })])).toEqual(['check']);
});
