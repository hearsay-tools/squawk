import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseSource } from './maintenance/source.mjs';
import { packageWriters, writerFiles } from './maintenance/packages.mjs';
import { recoveryDispatch, recoveryFiles } from './maintenance/recovery.mjs';

function guard(inputs, check, changes) {
  const read = file => readFileSync(new URL(`../packages/cezar/src/${file}`, import.meta.url), 'utf8');
  const files = new Map(inputs.map(file => [file, parseSource(file, read(file))]));
  check(files);
  for (const [file, before, after] of changes) {
    const code = read(file);
    const broken = code.replace(before, after);
    assert.notEqual(code, broken, before);
    const variant = new Map(files).set(file, parseSource(file, broken));
    assert.throws(() => check(variant), /package|maintenance/i, before);
  }
}

test('pending package sites still require exclusion before work and release after completion', () => {
  const cli = 'plugin/installer.ts';
  const manage = 'plugin-marketplace/manage/management.ts';
  const helper = 'core/maintenance-packages.ts';
  guard(writerFiles, packageWriters, [
    [helper, 'const permit = file', 'return restore(); const permit = file'],
    [helper, 'const activity = ticket', 'return { release() {} }; const activity = ticket'],
    [helper, 'activity.acquire(gate);', 'void gate;'],
    [cli, 'beginPackageActivity(home)', 'bypass(home)'],
    [cli, 'return await operation()', 'return operation()'],
    [cli, 'privateDirectory(home.installedPlugins);', 'activity.release(); privateDirectory(home.installedPlugins);'],
    [manage, 'beginPackageActivity(this.options.home)', 'bypass(this.options.home)'],
    [manage, '.finally(activity.release)', '.finally(noop)'],
    [manage, 'this.operation = operation;', 'activity.release(); this.operation = operation;'],
  ]);
  const backup = 'workspace/backup-cli.ts';
  guard(recoveryFiles, recoveryDispatch, [
    [backup, '() => store.restoreFile', 'store.restoreFile'],
    [backup, '() => store.restoreRecovery', 'store.restoreRecovery'],
  ]);
});
