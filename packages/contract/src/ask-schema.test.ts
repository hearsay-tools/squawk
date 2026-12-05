import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from './wait-factories.testkit.ts';
import { describe, expect, it } from 'vitest';
import { ASK_LIMITS, askRequestSchema } from './ask-schema.ts';
import { humanWaitEntrySchema } from './waits.ts';
import { squawkAskRequestSchema } from './wait-tools.ts';

const questions = [{ header: 'Choice', question: 'Which module?', options: [{ label: 'Parser' }, { label: 'Runner' }] }];

it('preserves option-only questions and keeps existing questions unchanged', () => {
  expect(askRequestSchema.parse({ questions }).questions[0]).not.toHaveProperty('allowFreeText');
  const native = [{ ...questions[0], allowFreeText: false }];
  expect(askRequestSchema.parse({ questions: native }).questions).toEqual(native);
});

// hearsay-tools/cezarion#1458: the tool requires context; every stored shape keeps asks without it.
describe('ask context', () => {
  it('keeps context optional in the stored ask shape', () => {
    expect(askRequestSchema.parse({ questions })).toEqual({ questions });
    expect(askRequestSchema.parse({ context: '## Draft', questions })).toEqual({ context: '## Draft', questions });
    expect(askRequestSchema.safeParse({ context: '', questions }).success).toBe(false);
    expect(askRequestSchema.safeParse({ context: 'a'.repeat(ASK_LIMITS.context + 1), questions }).success).toBe(false);
  });

  it('requires context in the squawk_ask input', () => {
    const missing = squawkAskRequestSchema.safeParse({ questions });
    expect(missing.success).toBe(false);
    expect(missing.error?.issues.map(issue => issue.path)).toEqual([['context']]);
    expect(squawkAskRequestSchema.safeParse({ context: 'a'.repeat(ASK_LIMITS.context), questions }).success).toBe(true);
  });

  it('stores context on a human wait, and parses a wait recorded without it', () => {
    const wait = { id: '00000000-0000-4000-8000-000000000001', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask,
      registeredAt: '2026-10-22T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 't', questions };
    expect(humanWaitEntrySchema.parse(wait)).toEqual(wait);
    expect(humanWaitEntrySchema.parse({ ...wait, context: '## Draft' })).toMatchObject({ context: '## Draft' });
  });
});
