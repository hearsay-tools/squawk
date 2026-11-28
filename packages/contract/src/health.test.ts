import { describe, expect, it } from 'vitest';
import { forgeInfoSchema } from './health.ts';

/** Health `forge.kind` is an open forge id (hearsay-tools/squawk#4471); GitHub keeps its bytes. */
describe('forgeInfoSchema', () => {
  it.each([
    [{ kind: 'github' }],
    [{ kind: 'github', available: true }],
    [{ kind: 'github', available: false, reason: 'gh not found' }],
  ])('sends the same bytes for %j', (forge) => {
    expect(JSON.stringify(forgeInfoSchema.parse(forge))).toBe(JSON.stringify(forge));
  });

  it('accepts a plugin forge id and refuses an empty one', () => {
    expect(forgeInfoSchema.parse({ kind: 'gitea', available: true }).kind).toBe('gitea');
    expect(forgeInfoSchema.safeParse({ kind: '' }).success).toBe(false);
  });
});
