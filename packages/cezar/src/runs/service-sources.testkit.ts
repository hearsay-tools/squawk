import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Every non-test source file under `dir`, testkits included; the guard tests scan these. */
export function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'fixtures' ? [] : sourceFiles(path);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

/** Every test file under `dir`. */
export function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'fixtures' || entry.name === 'node_modules' ? [] : testFiles(path);
    return entry.name.endsWith('.test.ts') ? [path] : [];
  });
}

/** An escape that can spell part of a name: `\u…`, the only escape an identifier takes. */
export const NAME_ESCAPE = /\\u/;

/**
 * An escape that can spell part of a string: every escape but `\b`, `\f`, `\n`, `\r`, `\t`,
 * `\v`, `\0`, `\\` and an escaped quote, which add no letter. It matches `\u…`, `\x…`, an identity
 * escape such as `\d`, and a line continuation.
 */
export const STRING_ESCAPE = /\\[^bfnrtv0\\'"`]/;

/**
 * Whether `text` can hold a match for every one of `patterns`: a guard parses only such a file.
 * A name or string written with an escape reads differently in the text than in the syntax tree,
 * so a file where `escape` matches is always kept.
 */
export const mayHold = (text: string, escape: RegExp, ...patterns: readonly RegExp[]): boolean =>
  escape.test(text) || patterns.every((pattern) => pattern.test(text));
