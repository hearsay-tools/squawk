import { join } from 'node:path';
import { gitSync } from '../git-command.ts';
import type { AstRule } from './ast-rule.ts';
import { featurePath } from './screen-source.ts';

/**
 * Every tracked source file and directory under `packages/<pkg>/src/` and in a plugin package uses `kebab-case`.
 * Fixtures folders (`__fixtures__`), `README.md`, and font license files (`*LICENSE.txt`) are
 * excluded. Oxlint's `cez/kebab-filenames` checks the files oxlint reads, so Squeal's edit-time lint shows a bad
 * name at once (hearsay-tools/squawk#5077); the repository pass checks every other tracked path.
 */
const repo = join(import.meta.dirname, '../../../..');
const SRC_FILE = /^packages\/[^/]+\/src\/([\s\S]+)$/;
const KEBAB_SEGMENT = /^[a-z0-9][a-z0-9.-]*$/;
const ALLOWED_SEGMENTS = new Set(['__fixtures__', 'README.md', 'LICENSE']);
const ALLOWED_SUFFIX = /LICENSE\.txt$/;

/** The source extensions oxlint reads with the repository's configuration. */
export const OXLINT_READS = /\.(?:[cm]?[jt]s|[jt]sx)$/;

/** The problem with one path, without the path, or undefined when every segment is kebab-case. */
function kebabProblem(path: string): string | undefined {
  const match = SRC_FILE.exec(featurePath(path));
  if (!match) return undefined;
  const bad = match[1]!.split('/').find((seg) => !ALLOWED_SEGMENTS.has(seg) && !ALLOWED_SUFFIX.test(seg) && !KEBAB_SEGMENT.test(seg));
  return bad === undefined ? undefined : `"${bad}" must use kebab-case (lowercase letters, digits, hyphens and dots)`;
}

/** Each path with a segment that is not kebab-case. `skipOxlintReads` leaves out the paths `cez/kebab-filenames` checked. */
export function invalidKebabPaths(paths: readonly string[], skipOxlintReads = false): string[] {
  return paths.flatMap((path) => {
    const problem = skipOxlintReads && OXLINT_READS.test(path) ? undefined : kebabProblem(path);
    return problem === undefined ? [] : [`${path}:1 kebab-filenames: ${problem}`];
  }).sort();
}

export function kebabFilenameProblems(root = repo, skipOxlintReads = false): string[] {
  const listed = gitSync(['ls-files', '-z', '--', 'packages', 'plugins'], { cwd: root, maxBuffer: 16 << 20 });
  return invalidKebabPaths(listed.split('\0').filter(Boolean), skipOxlintReads);
}

export const kebabFilenames: AstRule = {
  name: 'kebab-filenames',
  description: 'Every source file and directory under packages/<pkg>/src/ uses kebab-case.',
  applies: (file) => SRC_FILE.test(file) && OXLINT_READS.test(file),
  create: (report, { file }) => ({
    Program(program) {
      const problem = kebabProblem(file);
      if (problem !== undefined) report(program, problem, { line: 1, column: 0 });
    },
  }),
};
