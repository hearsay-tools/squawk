// A full, unsharded inventory prevents an empty PR selection from becoming a pass.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { relative, isAbsolute, join, matchesGlob, posix } from 'node:path';
import { gzipSync, gunzipSync } from 'node:zlib';
import { VITEST_TEST } from './test-inputs.mjs';

const firstLine = error => String(error?.stderr || error?.message || error).split('\n').find(line => line.trim())?.trim().slice(0, 200) ?? 'unknown error';

// The import-graph tests of the changed source plus the declared readers, or
// the reason the selection cannot stand and the full suite runs.
export function unitFiles(selection, run = execFileSync) {
  if (selection.mode !== 'changed') return { reason: selection.reason };
  let graph = [];
  if (selection.sources.length) {
    try {
      const rows = JSON.parse(run('npm', ['exec', '--no', '--', 'vitest', 'list', '--filesOnly', '--json',
        '--project', 'server', '--project', 'contract', '--project', 'api-client', '--project', 'web',
        `--changed=${selection.base}`], { cwd: selection.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }));
      graph = rows.map(row => relative(selection.cwd, row.file));
    } catch (error) {
      return { reason: `Vitest inventory failed: ${firstLine(error)}` };
    }
    const outside = graph.find(file => isAbsolute(file) || file.startsWith('..') || !/^(?:packages|plugins)\//.test(file));
    if (outside !== undefined) return { reason: `Vitest inventory listed a file outside packages/ and plugins/: ${outside}` };
  }
  const files = [...new Set([...graph, ...selection.tests])];
  return files.length ? { files } : { reason: 'Vitest selection matched no test file' };
}

// One Actions job output, passed as one Linux environment string (limit 128 KiB).
// Compress the paths: even this repository's current test names exceed 120 KiB.
const OUTPUT_LIMIT = 96 * 1024;
const JSON_LIMIT = 512 * 1024;

// A checksum for transport errors, not a trust boundary. Both jobs run the same
// unprivileged PR code. Do not share commands, flags, working directories or a skip rule.
function checksum(selection, prBase, payload) {
  const { cwd, base, mode, files, sources, tests } = selection;
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  if (!/^[a-f0-9]{40}$/.test(prBase) || !base || git('status', '--porcelain', '--untracked-files=normal')) {
    throw new Error('PR inventory needs an immutable base and a clean checkout');
  }
  return createHash('sha256').update(JSON.stringify([
    git('rev-parse', 'HEAD'), prBase, base, mode, files, sources, tests, process.version, payload,
  ])).digest('hex');
}

function validTests(selection, files) {
  if (!Array.isArray(files)) return false;
  if (selection.mode === 'skip') return files.length === 0;
  const unique = new Set(files);
  return selection.mode === 'changed' && files.length > 0 && unique.size === files.length
    && selection.tests.every(test => unique.has(test))
    && files.every(file => typeof file === 'string' && posix.normalize(file) === file
      && matchesGlob(file, VITEST_TEST) && existsSync(join(selection.cwd, file)));
}

export function writeInventory(selection, prBase, run) {
  const { files, reason } = unitFiles(selection, run);
  const tests = selection.mode === 'skip' ? [] : files;
  if (!tests) return { inventory: 'full', reason };
  const json = JSON.stringify(tests);
  if (Buffer.byteLength(json) <= JSON_LIMIT) {
    if (!validTests(selection, tests)) return { inventory: 'full', reason: 'Invalid Vitest inventory' };
    const payload = gzipSync(json).toString('base64url');
    const inventory = `${checksum(selection, prBase, payload)}.${payload}`;
    if (inventory.length <= OUTPUT_LIMIT) return { inventory, reason: `${tests.length} selected files` };
  }
  return { inventory: 'full', reason: 'Vitest inventory too large to share' };
}

export function readInventory(selection, prBase, inventory) {
  // Only a matrix-wide decision can switch to sharding the full suite. Reject
  // local damage or input drift: one full shard cannot replace a selected shard.
  if (inventory === 'full') return { reason: selection.mode === 'full' ? selection.reason : 'No shared Vitest inventory' };
  if (!inventory || inventory.length > OUTPUT_LIMIT) throw new Error('Missing or oversized Vitest inventory');
  const [digest, payload, extra] = inventory.split('.');
  if (!payload || extra !== undefined || checksum(selection, prBase, payload) !== digest) {
    throw new Error('Vitest inventory does not match this checkout or selection');
  }
  const files = JSON.parse(gunzipSync(Buffer.from(payload, 'base64url'), { maxOutputLength: JSON_LIMIT }));
  if (!validTests(selection, files)) throw new Error('Invalid shared Vitest inventory');
  return { files };
}
