import { join } from 'node:path';
import { gitSync } from '../git-command.ts';

/**
 * Every tracked source file and directory under `packages/<pkg>/src/` uses `kebab-case`
 * (`CONVENTIONS.md` / `AGENTS.md`). Fixtures folders (`__fixtures__`), `README.md`, and font
 * license files (`*LICENSE.txt`) are excluded.
 */
const repo = join(import.meta.dirname, '../../../..');
const SRC_FILE = /^packages\/[^/]+\/src\/(.+)$/;
const KEBAB_SEGMENT = /^[a-z0-9][a-z0-9.-]*$/;
const ALLOWED_SEGMENTS = new Set(['__fixtures__', 'README.md', 'LICENSE']);
const ALLOWED_SUFFIX = /LICENSE\.txt$/;

export function invalidKebabPaths(paths: readonly string[]): string[] {
  const problems: string[] = [];
  for (const path of paths) {
    const match = SRC_FILE.exec(path);
    if (!match) continue;
    const segments = match[1]!.split('/');
    const bad = segments.find((seg) => !ALLOWED_SEGMENTS.has(seg) && !ALLOWED_SUFFIX.test(seg) && !KEBAB_SEGMENT.test(seg));
    if (bad) {
      problems.push(`${path}:1 kebab-filenames: "${bad}" must use kebab-case (lowercase letters, digits, hyphens and dots) (AGENTS.md)`);
    }
  }
  return problems.sort();
}

export function kebabFilenameProblems(root = repo): string[] {
  const listed = gitSync(['ls-files', '-z', '--', 'packages'], { cwd: root, maxBuffer: 16 << 20 });
  return invalidKebabPaths(listed.split('\0').filter(Boolean));
}
