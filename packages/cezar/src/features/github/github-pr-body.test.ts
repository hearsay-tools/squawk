import { describe, expect, it } from 'vitest';
import { buildPrBody } from '../../server/draft-pr.ts';

const FOOTER = `\n\n---\n\n🤖 made with Squawk`;

describe('buildPrBody', () => {
  it("takes the task and the branch's commit subjects", () => {
    expect(buildPrBody('  Ship it \n', ['feat: ship', 'test: cover it']))
      .toBe(`## Goal\n\nShip it\n\n## Commits\n\n- feat: ship\n- test: cover it${FOOTER}`);
  });

  it('leaves out an empty commit list', () => {
    expect(buildPrBody('the task', [])).toBe(`## Goal\n\nthe task${FOOTER}`);
  });
});
