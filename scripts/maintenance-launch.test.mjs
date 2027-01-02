import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { admission, protectedFiles } from './maintenance/admission.mjs';
import { recoveryFiles } from './maintenance/recovery.mjs';
import { writerFiles } from './maintenance/packages.mjs';
import { sites } from './maintenance/sites.mjs';
import { parseSource } from './maintenance/source.mjs';

const child = 'plugin-marketplace/manage/child-process.ts';
const read = file => readFileSync(new URL(`../packages/cezar/src/${file}`, import.meta.url), 'utf8');
function fixture(imports, launch) {
  return `
import { ${imports} } from '../../detached-process.ts';
import { squawkInvocation } from '../../home/squawk-command.ts';
export async function runPluginCommand(args, timeoutMs, stop, options = {}) {
  const [file, ...entry] = options.invocation ?? squawkInvocation();
  let started;
  try {
    ${launch}
  } catch { return { kind: 'not-started' }; }
  const { child } = started;
}`;
}

const split = fixture('spawnOwnedGroup, startOwnedGroup', `
    const argv = [...entry, ...args];
    const env = options.env ?? process.env;
    const launch = { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
      ...(options.readStart ? { readStart: options.readStart } : {}) };
    started = process.platform === 'win32' ? spawnOwnedGroup(file!, argv, launch)
      : await startOwnedGroup(file!, argv, { ...launch, requireStart: true });`);

const files = new Set([...Object.keys(sites).map(key => key.split(':')[1]), ...writerFiles, ...recoveryFiles, ...protectedFiles]);
files.delete(child);
const rest = [...files].map(file => parseSource(file, read(file)));
const check = text => admission([...rest, parseSource(child, text)]);

test('Windows dispatch preserves the admission inventory and all gap IDs', () => {
  assert.deepEqual(check(split), check(read(child)));
});

function rejectNamespaceDecoy(text) {
  const decoy = text.replace('export async function', `
    export async function runPluginCommand() { return { kind: 'not-started' }; }
    namespace Decoy { export async function`);
  assert.throws(() => check(`${decoy} }`), /package dispatch changed/);
}

function reject(text, changes) {
  assert.doesNotThrow(() => check(text));
  for (const [before, after] of changes) {
    const changed = text.replace(before, after);
    assert.notEqual(changed, text, before);
    assert.throws(() => check(changed), /package dispatch changed|admission site/, after);
  }
}

test('the executable and argument list must reach both reviewed launchers', () => {
  rejectNamespaceDecoy(split);
  reject(split, [
    ['../../detached-process.ts', './other.ts'],
    ['../../home/squawk-command.ts', './other.ts'],
    ['spawnOwnedGroup,', 'other as spawnOwnedGroup,'],
    ['startOwnedGroup }', 'type startOwnedGroup }'],
    ['[file, ...entry]', '[file, skipped, ...entry]'],
    ['...entry, ...args', '...args, ...entry'],
    ["=== 'win32'", "!== 'win32'"],
    ['spawnOwnedGroup(file!', 'spawnOwnedGroup(other'],
    ['argv, launch', 'entry, launch'],
    ['spawnOwnedGroup(file!', 'startOwnedGroup(file!'],
    ['await startOwnedGroup', 'startOwnedGroup'],
    ['await startOwnedGroup', 'await spawnOwnedGroup'],
    ['startOwnedGroup(file!', 'startOwnedGroup(other'],
    ['argv, { ...launch', 'args, { ...launch'],
    ['requireStart: true', 'requireStart: false'],
    ['const argv', 'return; const argv'],
  ]);
});

test('the single-launch form still requires the imported, awaited command and inline arguments', () => {
  const inline = fixture('startOwnedGroup', `
    started = await startOwnedGroup(file!, [...entry, ...args], {
      env: options.env ?? process.env, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true,
      requireStart: process.platform !== 'win32',
      ...(options.readStart ? { readStart: options.readStart } : {}),
    });`);
  rejectNamespaceDecoy(inline);
  reject(inline, [
    ['startOwnedGroup }', 'other as startOwnedGroup }'],
    ['await startOwnedGroup', 'startOwnedGroup'],
    ['file!', 'other'],
    ['...entry, ...args', '...args'],
  ]);
});

test('later declarations cannot shadow imports used in the launch prefix', () => {
  const end = 'const { child } = started;';
  reject(split, [
    [end, `${end} function spawnOwnedGroup() {}`],
    [end, `${end} const startOwnedGroup = other;`],
    [end, `${end} if (false) { var { invoke: squawkInvocation } = other; }`],
    [end, `${end} class process {}`],
  ]);
  assert.doesNotThrow(() => check(split.replace(end, `${end} function nested() { var startOwnedGroup; }`)));
});

test('the platform test must read the global process, not a module binding', () => {
  for (const binding of [
    "const process = { platform: 'win32', env: {} };",
    'export const { process } = other;',
    "import { replacement as process } from './other.ts';",
    'if (true) { var process = other; }',
  ]) {
    assert.throws(() => check(binding + split), /package dispatch changed/, binding);
  }
  assert.doesNotThrow(() => check('function unrelated(process) {}' + split));
});
