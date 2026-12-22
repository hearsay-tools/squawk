import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { gitPseudorefUpdateProblems, scanGitPseudorefUpdate } from './git-pseudoref-update.ts';

const tempDirs: string[] = [];

function seedRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'git-pseudoref-update-'));
  tempDirs.push(root);
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  return root;
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('scanGitPseudorefUpdate', () => {
  it('flags argv arrays, helper calls, stdin transactions, and shell commands targeting FETCH_HEAD or MERGE_HEAD', () => {
    const cases: Array<[string, string]> = [
      ['.github/scripts/mutants-file.test.cjs', `run(scratch, 'update-ref', '-d', 'FETCH_HEAD');`],
      ['packages/cezar/src/sample.test.ts', `execFileSync('git', ['update-ref', 'FETCH_HEAD', sha]);`],
      ['packages/cezar/src/sample.test.ts', `runGit(['-C', dir, 'update-ref', '--no-deref', '-d', 'MERGE_HEAD'], { cwd: dir });`],
      ['packages/cezar/src/sample.test.ts', `const ref = 'FETCH_HEAD'; runGit(['update-ref', '-d', ref]);`],
      ['packages/cezar/src/sample.test.ts', `runGit(['update-ref', '--stdin'], { cwd: dir, input: 'delete FETCH_HEAD\\n' });`],
      ['packages/cezar/src/sample.test.ts', `runGit(['update-ref', '-z', '--stdin'], { cwd: dir, input: 'delete FETCH_HEAD\\0' });`],
      ['packages/cezar/src/sample.test.ts', 'git(dir, ["update-ref", "--stdin"], undefined, `update MERGE_HEAD ${sha}\\n`);'],
      ['scripts/cleanup.mjs', `execSync('git update-ref -d FETCH_HEAD');`],
      ['scripts/cleanup.mjs', `execSync("printf 'delete FETCH_HEAD\\\\n' | git update-ref --stdin");`],
      ['scripts/cleanup.mjs', `spawnSync('sh', ['-c', 'git update-ref -d MERGE_HEAD']);`],
    ];
    for (const [file, source] of cases) {
      const findings = scanGitPseudorefUpdate(file, source);
      expect(findings, `${file}: ${source}`).toHaveLength(1);
      expect(findings[0]?.message).toContain('pseudoref');
    }
  });

  it('allows normal refs, root refs, comments, and non-pseudoref file writes', () => {
    const cases: Array<[string, string]> = [
      ['packages/cezar/src/ok.test.ts', `runGit(['update-ref', 'refs/heads/main', sha]);`],
      ['packages/cezar/src/ok.test.ts', `runGit(['update-ref', '-d', 'refs/heads/FETCH_HEAD']);`],
      ['packages/cezar/src/ok.test.ts', `runGit(['update-ref', 'CHERRY_PICK_HEAD', sha]);`],
      ['packages/cezar/src/ok.test.ts', `runGit(['update-ref', '-d', 'REVERT_HEAD']);`],
      ['packages/cezar/src/ok.test.ts', `runGit(['update-ref', 'ORIG_HEAD', sha]);`],
      ['packages/cezar/src/ok.test.ts', `runGit(['update-ref', '--stdin'], { cwd: dir, input: 'delete refs/heads/topic\\n' });`],
      ['packages/cezar/src/ok.test.ts', `// git update-ref -d FETCH_HEAD fails on Git 2.56\nconst note = 'FETCH_HEAD';`],
      ['packages/cezar/src/ok.test.ts', `for (const ref of ['MERGE_HEAD', 'CHERRY_PICK_HEAD']) { if (ref === 'MERGE_HEAD') rmSync(join(dir, '.git', ref)); else git('update-ref', '-d', ref); }`],
    ];
    for (const [file, source] of cases) {
      expect(scanGitPseudorefUpdate(file, source), `${file}: ${source}`).toEqual([]);
    }
  });

  it('flags shell scripts using update-ref on pseudorefs while allowing comments and normal refs', () => {
    const sh = [
      '# git update-ref -d FETCH_HEAD',
      'git update-ref refs/heads/main "$SHA"',
      'printf "delete refs/heads/topic\\n" | git update-ref --stdin',
      'git update-ref -d FETCH_HEAD',
      'git update-ref \\',
      '  MERGE_HEAD "$SHA"',
      'printf \'delete FETCH_HEAD\\n\' | git update-ref --stdin',
    ].join('\n');
    expect(scanGitPseudorefUpdate('.ai/scripts/check.sh', sh).map((f) => f.line)).toEqual([4, 5, 7]);
  });
});

describe('gitPseudorefUpdateProblems', () => {
  it('scans packages, plugins, scripts, .github/scripts, and .ai/scripts while skipping fixtures, self, and missing files', () => {
    const root = seedRepo({
      'packages/cezar/src/bad.test.ts': `runGit(['update-ref', '-d', 'FETCH_HEAD']);\n`,
      '.github/scripts/bad.test.cjs': `run(dir, 'update-ref', '-d', 'MERGE_HEAD');\n`,
      '.ai/scripts/bad.sh': `git update-ref -d FETCH_HEAD\n`,
      'packages/cezar/src/lint/git-pseudoref-update.test.ts': `runGit(['update-ref', '-d', 'FETCH_HEAD']);\n`,
      '.github/scripts/fixtures/bad.cjs': `run(dir, 'update-ref', '-d', 'FETCH_HEAD');\n`,
      'docs/notes.md': `git update-ref -d FETCH_HEAD\n`,
    });
    const problems = gitPseudorefUpdateProblems(root, [
      'packages/cezar/src/bad.test.ts',
      '.github/scripts/bad.test.cjs',
      '.ai/scripts/bad.sh',
      'packages/cezar/src/lint/git-pseudoref-update.test.ts',
      '.github/scripts/fixtures/bad.cjs',
      'docs/notes.md',
      'scripts/missing.mjs',
    ]);
    expect(problems).toEqual([
      expect.stringMatching(/^packages\/cezar\/src\/bad\.test\.ts:1:0 git-pseudoref-update:/),
      expect.stringMatching(/^\.github\/scripts\/bad\.test\.cjs:1:0 git-pseudoref-update:/),
      expect.stringMatching(/^\.ai\/scripts\/bad\.sh:1:0 git-pseudoref-update:/),
    ]);
  });
});
