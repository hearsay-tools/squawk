import '../built-in-wait-kinds.testkit.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { scanScriptGhPrView, scriptGhPrViewProblems } from './script-gh-pr-view.ts';

const tempDirs: string[] = [];

function seedRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'script-gh-pr-view-'));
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

describe('scanScriptGhPrView', () => {
  it('flags bare gh pr view and branch-name selectors in JS/TS scripts', () => {
    const cases: Array<[string, string]> = [
      ['scripts/a.mjs', `execFileSync('gh', ['pr', 'view', '--json', 'state,labels']);`],
      ['scripts/b.mjs', `execFileSync('gh', ['pr', 'view', '--repo', 'hearsay-tools/squawk', '--json', 'body']);`],
      ['scripts/c.mjs', `execFileSync('gh', ['pr', 'view', '--repo=hearsay-tools/squawk', '--json=body']);`],
      ['scripts/d.mjs', `execFileSync('gh', ['pr', 'view', branch, '--repo', 'hearsay-tools/squawk']);`],
      ['scripts/e.mjs', `execFileSync('gh', ['pr', 'view', String(headRefName), '--json', 'labels']);`],
      ['scripts/f.mjs', `execFileSync('gh', ['pr', 'view', 'feature/foo', '--repo', 'hearsay-tools/squawk']);`],
      ['scripts/g.mjs', `execFileSync('gh', ['pr', 'view', pushedBranch(io, local), '--json', 'body']);`],
      ['scripts/h.mjs', `gh('pr', 'view', '--json', 'state');`],
      ['scripts/i.mjs', `execSync('gh pr view --json labels');`],
      ['scripts/j.mjs', 'execSync(`gh pr view ${branch} --repo hearsay-tools/squawk`);'],
      ['scripts/k.mjs', `spawnSync('sh', ['-c', 'gh pr view --repo hearsay-tools/squawk --json labels']);`],
      ['scripts/l.mjs', `const cmd = 'gh pr view --json body'; execSync(cmd);`],
      ['scripts/m.mjs', `const target = currentBranch; execFileSync('gh', ['pr', 'view', target, '--repo', repo]);`],
      ['scripts/n.mjs', `execSync('gh pr view ' + branch + ' --json labels');`],
    ];
    for (const [file, source] of cases) {
      const findings = scanScriptGhPrView(file, source);
      expect(findings, `${file}: ${source}`).toHaveLength(1);
      expect(findings[0]?.message).toContain('readOpenPullRequest');
    }
  });

  it('allows explicit PR numbers, PR URLs, comments, non-exec strings and gh pr list in JS/TS scripts', () => {
    const cases: Array<[string, string]> = [
      ['scripts/ok-var.mjs', `run('gh', ['pr', 'view', pr, '--repo', repo, '--json', 'state']);`],
      ['scripts/ok-str.cjs', `gh(['pr', 'view', String(pr), '--repo', fullName, '--json', 'body,labels']);`],
      ['scripts/ok-num.mjs', `execFileSync('gh', ['pr', 'view', '5235', '--repo', 'hearsay-tools/squawk']);`],
      ['scripts/ok-int.mjs', `execFileSync('gh', ['pr', 'view', 5235, '--repo', 'hearsay-tools/squawk']);`],
      ['scripts/ok-url.mjs', `execFileSync('gh', ['pr', 'view', 'https://github.com/hearsay-tools/squawk/pull/5235']);`],
      ['scripts/ok-flag-first.mjs', `execFileSync('gh', ['pr', 'view', '--repo', repo, prNumber, '--json', 'body']);`],
      ['scripts/ok-exec-pr.mjs', 'execSync(`gh pr view ${prNumber} --repo hearsay-tools/squawk --json body`);'],
      ['scripts/ok-list.mjs', `execFileSync('gh', ['pr', 'list', '--head', branch, '--state', 'open', '--repo', 'hearsay-tools/squawk']);`],
      ['scripts/ok-comment.mjs', `// gh pr view <branch> reads a numeric name as a PR number\nconst msg = 'avoid gh pr view --json labels';`],
      ['scripts/ok-mock.mjs', `if (args[0] === 'pr' && args[1] === 'view') out(found);`],
    ];
    for (const [file, source] of cases) {
      expect(scanScriptGhPrView(file, source), `${file}: ${source}`).toEqual([]);
    }
  });

  it('flags bare gh pr view and branch variables in shell scripts while allowing explicit PR numbers and comments', () => {
    const sh = [
      '# gh pr view --json state',
      'gh pr view 5235 --repo hearsay-tools/squawk --json state',
      'gh pr view "$PR_NUMBER" --repo hearsay-tools/squawk --json state',
      'gh pr view --json state,labels',
      'gh pr view "$branch" --repo hearsay-tools/squawk --json state',
      'gh pr view feature/foo --repo hearsay-tools/squawk',
      'gh pr view \\',
      '  --json state',
    ].join('\n');
    expect(scanScriptGhPrView('.ai/scripts/check.sh', sh).map((f) => f.line)).toEqual([4, 5, 6, 7]);
  });
});

describe('scriptGhPrViewProblems', () => {
  it('scans scripts/, .github/scripts/, and .ai/scripts/ while skipping tests, fixtures, and packages/', () => {
    const root = seedRepo({
      'scripts/bad.mjs': `execFileSync('gh', ['pr', 'view', '--json', 'labels']);\n`,
      '.github/scripts/bad.cjs': `execSync('gh pr view --repo hearsay-tools/squawk');\n`,
      '.ai/scripts/bad.sh': `gh pr view --json body\n`,
      'scripts/bad.test.mjs': `execFileSync('gh', ['pr', 'view', '--json', 'labels']);\n`,
      '.github/scripts/fixtures/bad.cjs': `execFileSync('gh', ['pr', 'view', '--json', 'labels']);\n`,
      'packages/cezar/src/features/github/github.ts': `execFileSync('gh', ['pr', 'view', branch]);\n`,
    });
    const problems = scriptGhPrViewProblems(root, [
      'scripts/bad.mjs',
      '.github/scripts/bad.cjs',
      '.ai/scripts/bad.sh',
      'scripts/bad.test.mjs',
      '.github/scripts/fixtures/bad.cjs',
      'packages/cezar/src/features/github/github.ts',
      'scripts/missing.mjs',
    ]);
    expect(problems).toEqual([
      expect.stringMatching(/^scripts\/bad\.mjs:1:0 script-gh-pr-view: /),
      expect.stringMatching(/^\.github\/scripts\/bad\.cjs:1:0 script-gh-pr-view: /),
      expect.stringMatching(/^\.ai\/scripts\/bad\.sh:1:0 script-gh-pr-view: /),
    ]);
  });

  it('passes on the current repository scripts', () => {
    expect(scriptGhPrViewProblems()).toEqual([]);
  });
});
