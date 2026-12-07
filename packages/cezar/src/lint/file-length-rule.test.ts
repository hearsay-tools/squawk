import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkRule } from './ast-rule.testkit.ts';
import { fileLength, LIMIT, PINS, readPins } from './file-length.ts';
import { repoRoot } from './source-rule.ts';

/** `cez/file-length` reports the file an edit grows, at edit time (hearsay-tools/squawk#5077). */
const source = (lines: number): string => 'x;\n'.repeat(lines);
const unpinned = 'packages/cezar/src/probe/long-file.ts';
const [pinned, pin] = Object.entries(readPins(join(repoRoot, PINS)).pins).find(([path]) => fileLength.applies(path))!;

describe('cez/file-length', () => {
  it('passes a file at the limit and reports the first line over it', () => {
    expect(checkRule(fileLength, unpinned, source(LIMIT))).toEqual([]);
    expect(checkRule(fileLength, unpinned, source(LIMIT + 1))).toEqual([{
      line: LIMIT + 1,
      message: `${LIMIT + 1} lines, over the limit of ${LIMIT}. Make room by a verbatim move of whole functions to a sibling module; never join lines or squeeze statements to fit. Do not add a pin for the file`,
    }]);
  });

  it('passes a pinned file at its pin and reports the first line past the pin', () => {
    expect(checkRule(fileLength, pinned, source(pin))).toEqual([]);
    expect(checkRule(fileLength, pinned, source(pin + 2))).toEqual([{
      line: pin + 1,
      message: `${pin + 2} lines, pinned at ${pin}. Make room by a verbatim move of whole functions to a sibling module; never join lines or squeeze statements to fit. Then npm run lint lowers the pin`,
    }]);
  });

  it('counts newlines as wc -l does', () => {
    expect(checkRule(fileLength, unpinned, `${source(LIMIT)}x;`)).toEqual([]);
  });

  it('reads the counted sources under packages/ only', () => {
    const outside = ['packages/cezar/src/a.test.ts', 'packages/cezar/src/a.testkit.ts', 'packages/web/e2e/a.e2e.ts', 'packages/cezar/test/a.ts', 'packages/cezar/src/__fixtures__/a.ts', 'scripts/a.ts', 'packages/web/src/a.css'];
    expect(outside.filter((path) => fileLength.applies(path))).toEqual([]);
    expect(['packages/cezar/src/a.ts', 'packages/web/src/a.tsx', 'packages/cezar/scripts/a.mjs'].every((path) => fileLength.applies(path))).toBe(true);
  });
});
