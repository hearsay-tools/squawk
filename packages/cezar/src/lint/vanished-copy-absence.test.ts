import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { gitSync } from '../git-command.ts';
import { repositoryAdvisories } from './run.ts';
import {
  formatVanishedCopyAbsenceAdvisory,
  isInstructionalCopyNeedle,
  isTestFilePath,
  scanVanishedCopyAbsence,
  scanVanishedCopyAbsenceCorpus,
} from './vanished-copy-absence.ts';

const tempDirs: string[] = [];

function createTempRepo(files: Record<string, string>, ignored: Record<string, string> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'vanished-copy-'));
  tempDirs.push(root);
  gitSync(['init', '-q'], { cwd: root });
  writeFileSync(join(root, '.gitignore'), '.ai/squawk/worktrees/\nignored/\n');
  for (const [rel, content] of Object.entries({ ...files, ...ignored })) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), content);
  }
  gitSync(['add', '.gitignore', ...Object.keys(files)], { cwd: root });
  return root;
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('isTestFilePath', () => {
  it('matches test, spec, e2e, and testkit files and rejects production sources', () => {
    expect(isTestFilePath('packages/cezar/src/a.test.ts')).toBe(true);
    expect(isTestFilePath('packages/web/src/b.spec.tsx')).toBe(true);
    expect(isTestFilePath('packages/web/e2e/smoke.e2e.ts')).toBe(true);
    expect(isTestFilePath('packages/cezar/src/helper.testkit.ts')).toBe(true);
    expect(isTestFilePath('packages/cezar/src/a.ts')).toBe(false);
    expect(isTestFilePath('packages/web/src/routes/task-thread.tsx')).toBe(false);
  });
});

describe('isInstructionalCopyNeedle', () => {
  it('accepts multi-word phrases, 2-word Title Case labels, and sentence-ended phrases', () => {
    expect(isInstructionalCopyNeedle('Cezar tells your parent', 'Cezar tells your parent')).toBe(true);
    expect(isInstructionalCopyNeedle('Waiting on 1 worker', 'Waiting on 1 worker')).toBe(true);
    expect(isInstructionalCopyNeedle('Mark Unread', 'Mark Unread')).toBe(true);
    expect(isInstructionalCopyNeedle('Task done.', 'Task done.')).toBe(true);
  });

  it('skips short non-phrases, HTML tags, entities, attributes, URLs, scripts, and hex escapes', () => {
    expect(isInstructionalCopyNeedle('single', 'single')).toBe(false);
    expect(isInstructionalCopyNeedle('two words', 'two words')).toBe(false);
    expect(isInstructionalCopyNeedle('<span>Waiting for workers</span>', '<span>Waiting for workers</span>')).toBe(false);
    expect(isInstructionalCopyNeedle('Press &nbsp; to continue', 'Press &nbsp; to continue')).toBe(false);
    expect(isInstructionalCopyNeedle('data-slot="Waiting for workers"', 'data-slot="Waiting for workers"')).toBe(false);
    expect(isInstructionalCopyNeedle('aria-label="Waiting for workers"', 'aria-label="Waiting for workers"')).toBe(false);
    expect(isInstructionalCopyNeedle('https://example.com/some path here', 'https://example.com/some path here')).toBe(false);
    expect(isInstructionalCopyNeedle('javascript:alert(1) with words', 'javascript:alert(1) with words')).toBe(false);
    expect(isInstructionalCopyNeedle('Waiting for \u00a0 worker', 'Waiting for \\u00a0 worker')).toBe(false);
    expect(isInstructionalCopyNeedle('Waiting for \x20 worker', 'Waiting for \\x20 worker')).toBe(false);
  });
});

describe('scanVanishedCopyAbsenceCorpus', () => {
  it('flags vanished instructional copy across toContain, toContainText, and toHaveTextContent', () => {
    const corpus = new Map<string, string>([
      ['packages/cezar/src/prompt.ts', 'export const prompt = "Squawk tells your parent what you wait on";\n'],
      ['packages/cezar/src/prompt.test.ts', [
        'expect(root).not.toContain("Cezar tells your parent");',
        'expect(el).not.toContainText("Retired banner copy");',
        'expect(node).not.toHaveTextContent("Obsolete empty state");',
      ].join('\n')],
    ]);
    expect(scanVanishedCopyAbsenceCorpus(corpus)).toEqual([
      { file: 'packages/cezar/src/prompt.test.ts', line: 1, column: 12, needle: 'Cezar tells your parent' },
      { file: 'packages/cezar/src/prompt.test.ts', line: 2, column: 10, needle: 'Retired banner copy' },
      { file: 'packages/cezar/src/prompt.test.ts', line: 3, column: 12, needle: 'Obsolete empty state' },
    ]);
  });

  it('passes when the asserted phrase exists in production code or elsewhere in the same test file', () => {
    const corpus = new Map<string, string>([
      ['packages/cezar/src/prompt.ts', 'export const workerPrompt = "Squawk tells your parent what you wait on";\n'],
      ['packages/cezar/src/prompt.test.ts', [
        'expect(root).not.toContain("Squawk tells your parent");',
        'const localPhrase = "Rendered only in sibling case";',
        'expect(a).toContain(localPhrase);',
        'expect(b).not.toContain("Rendered only in sibling case");',
      ].join('\n')],
    ]);
    expect(scanVanishedCopyAbsenceCorpus(corpus)).toEqual([]);
  });

  it('still flags when another test file only mentions the phrase inside .not.toContain', () => {
    const corpus = new Map<string, string>([
      ['packages/cezar/src/a.test.ts', 'expect(x).not.toContain("Ghost phrase across two tests");\n'],
      ['packages/cezar/src/b.test.ts', 'expect(y).not.toContain("Ghost phrase across two tests");\n'],
    ]);
    expect(scanVanishedCopyAbsenceCorpus(corpus)).toEqual([
      { file: 'packages/cezar/src/a.test.ts', line: 1, column: 9, needle: 'Ghost phrase across two tests' },
      { file: 'packages/cezar/src/b.test.ts', line: 1, column: 9, needle: 'Ghost phrase across two tests' },
    ]);
  });

  it('skips sibling template families sharing a 16-character prefix with a present assertion', () => {
    const corpus = new Map<string, string>([
      ['packages/web/src/view.test.tsx', [
        'expect(banner).toContain("Waiting for your approval on PR #1");',
        'expect(banner).not.toContain("Waiting for your approval on PR #2");',
      ].join('\n')],
    ]);
    expect(scanVanishedCopyAbsenceCorpus(corpus)).toEqual([]);
  });

  it('handles escaped quotes and ignores interpolated template literals', () => {
    const corpus = new Map<string, string>([
      ['packages/cezar/src/view.test.ts', [
        "expect(text).not.toContain('Parent\\'s retired prompt copy');",
        'expect(text).not.toContain(`Dynamic ${label} text here`);',
      ].join('\n')],
    ]);
    expect(scanVanishedCopyAbsenceCorpus(corpus)).toEqual([
      { file: 'packages/cezar/src/view.test.ts', line: 1, column: 12, needle: "Parent's retired prompt copy" },
    ]);
  });

  it('deduplicates repeated absence assertions for the same needle in one file', () => {
    const corpus = new Map<string, string>([
      ['packages/cezar/src/dup.test.ts', [
        'expect(a).not.toContain("Repeated vanished copy phrase");',
        'expect(b).not.toContain("Repeated vanished copy phrase");',
      ].join('\n')],
    ]);
    expect(scanVanishedCopyAbsenceCorpus(corpus)).toEqual([
      { file: 'packages/cezar/src/dup.test.ts', line: 1, column: 9, needle: 'Repeated vanished copy phrase' },
    ]);
  });

  it('does not scan non-test production files for absence assertions', () => {
    const prodAssertion = ['expect(x)', 'not', 'toContain("Not a test file at all");'].join('.');
    const corpus = new Map<string, string>([
      ['packages/cezar/src/prod.ts', `${prodAssertion}\n`],
    ]);
    expect(scanVanishedCopyAbsenceCorpus(corpus)).toEqual([]);
  });
});

describe('scanVanishedCopyAbsence (git ls-files integration)', () => {
  it('enumerates tracked files via git ls-files and skips gitignored worktrees', () => {
    const ignoredAssertion = ['expect(x)', 'not', 'toContain("Ignored worktree stale phrase");'].join('.');
    const root = createTempRepo(
      {
        'packages/cezar/src/live.ts': 'export const copy = "Live production copy line";\n',
        'packages/cezar/src/live.test.ts': [
          'expect(out).not.toContain("Live production copy line");',
          'expect(out).not.toContain("Vanished copy from old release");',
        ].join('\n'),
      },
      {
        '.ai/squawk/worktrees/w1/packages/cezar/src/worktree.test.ts': `${ignoredAssertion}\n`,
        'ignored/extra.ts': 'export const ghost = "Vanished copy from old release";\n',
      },
    );
    expect(scanVanishedCopyAbsence(root)).toEqual([
      { file: 'packages/cezar/src/live.test.ts', line: 2, column: 11, needle: 'Vanished copy from old release' },
    ]);
    expect(repositoryAdvisories(root)).toEqual([
      'note: vanished-copy-absence (advisory, 1 candidate):',
      '  packages/cezar/src/live.test.ts:2 "Vanished copy from old release"',
    ]);
  });
});

describe('formatVanishedCopyAbsenceAdvisory', () => {
  it('returns an empty list when no candidates exist and concise lines otherwise', () => {
    expect(formatVanishedCopyAbsenceAdvisory([])).toEqual([]);
    expect(formatVanishedCopyAbsenceAdvisory([
      { file: 'packages/cezar/src/a.test.ts', line: 42, column: 10, needle: 'Old copy phrase' },
    ])).toEqual([
      'note: vanished-copy-absence (advisory, 1 candidate):',
      '  packages/cezar/src/a.test.ts:42 "Old copy phrase"',
    ]);
  });
});
