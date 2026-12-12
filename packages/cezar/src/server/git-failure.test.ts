import { describe, expect, it } from 'vitest';
import { formatGitFailure } from './git-failure.ts';

describe('formatGitFailure', () => {
  it('keeps the file list after an overwrite error while skipping preceding fetch progress', () => {
    const stderr = [
      'remote: Counting objects: 50%\rremote: Counting objects: 100% (5/5), done.',
      'From https://github.com/hearsay-tools/squawk',
      '   281e9e5..1eb3f81  main       -> origin/main',
      'error: Your local changes to the following files would be overwritten by merge:',
      '\tpackages/cezar/src/server/repo-pull.ts',
      '\tpackages/web/src/components/ui/toaster.tsx',
      'Please commit your changes or stash them before you merge.',
      'Aborting',
    ].join('\n');

    expect(formatGitFailure({ stderr })).toBe([
      'error: Your local changes to the following files would be overwritten by merge:',
      'packages/cezar/src/server/repo-pull.ts',
      'packages/web/src/components/ui/toaster.tsx',
      'Please commit your changes or stash them before you merge.',
      'Aborting',
    ].join('\n'));
  });

  it('skips pre-error hint lines and keeps the fatal line', () => {
    const stderr = [
      'hint: You have divergent branches and need to specify how to reconcile them.',
      'hint: You can do so by running one of the following commands sometime before',
      'fatal: Need to specify how to reconcile divergent branches.',
    ].join('\n');

    expect(formatGitFailure({ stderr })).toBe('fatal: Need to specify how to reconcile divergent branches.');
  });

  it('reads merge conflict lines from stdout when stderr only holds fetch output or is empty', () => {
    const stderr = 'From origin\n   281e9e5..1eb3f81  main       -> origin/main\n';
    const stdout = [
      'Auto-merging base.txt',
      'CONFLICT (content): Merge conflict in base.txt',
      'Automatic merge failed; fix conflicts and then commit the result.',
    ].join('\n');

    expect(formatGitFailure({ stderr, stdout })).toBe([
      'CONFLICT (content): Merge conflict in base.txt',
      'Automatic merge failed; fix conflicts and then commit the result.',
    ].join('\n'));
  });

  it('merges stdout conflict lines ahead of stderr rebase error output so conflicted files stay visible', () => {
    const stdout = [
      'Auto-merging base.txt',
      'CONFLICT (content): Merge conflict in base.txt',
    ].join('\n');
    const stderr = [
      'From origin',
      '   281e9e5..1eb3f81  main       -> origin/main',
      'Rebasing (1/1)\rerror: could not apply 4e186bc... local conflict',
      'hint: Resolve all conflicts manually, mark them as resolved with',
      'Could not apply 4e186bc... local conflict',
    ].join('\n');

    expect(formatGitFailure({ stderr, stdout })).toBe([
      'CONFLICT (content): Merge conflict in base.txt',
      'error: could not apply 4e186bc... local conflict',
      'hint: Resolve all conflicts manually, mark them as resolved with',
      'Could not apply 4e186bc... local conflict',
    ].join('\n'));
  });

  it('falls back through stderr, stdout, message, and the fallback label', () => {
    expect(formatGitFailure({ stderr: 'hook rejected\nmore detail' })).toBe('hook rejected\nmore detail');
    expect(formatGitFailure({ stderr: '', stdout: 'stdout detail' })).toBe('stdout detail');
    expect(formatGitFailure({ message: 'Command failed' })).toBe('Command failed');
    expect(formatGitFailure({}, { fallback: 'git checkout failed' })).toBe('git checkout failed');
  });

  it('truncates on line boundaries with a remaining-lines suffix instead of slicing a filename in half', () => {
    const stderr = [
      'error: Your local changes to the following files would be overwritten by merge:',
      'packages/cezar/src/server/file-01.ts',
      'packages/cezar/src/server/file-02.ts',
      'packages/cezar/src/server/file-03.ts',
      'packages/cezar/src/server/file-04.ts',
    ].join('\n');

    const result = formatGitFailure({ stderr }, { maxChars: 170 });
    expect(result.length).toBeLessThanOrEqual(170);
    expect(result).toBe([
      'error: Your local changes to the following files would be overwritten by merge:',
      'packages/cezar/src/server/file-01.ts',
      '… (+3 more lines)',
    ].join('\n'));
  });

  it('uses singular line wording when one trailing line is dropped and bounds an oversized first line', () => {
    const stderr = ['error: header line', 'file-1.ts', 'packages/cezar/src/server/very-long-file.ts'].join('\n');
    expect(formatGitFailure({ stderr }, { maxChars: 48 })).toBe('error: header line\nfile-1.ts\n… (+1 more line)');

    const oversized = formatGitFailure({ stderr: `error: ${'x'.repeat(80)}` }, { maxChars: 20 });
    expect(oversized.length).toBe(20);
    expect(oversized.endsWith('…')).toBe(true);
  });
});
