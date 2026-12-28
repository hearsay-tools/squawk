import { describe, expect, it } from 'vitest';
import { pluginDigestSchema, pluginIdSchema, pluginOperationErrorCodeSchema, pluginOperationRequestSchema, type PluginOperationRequest } from '@open-mercato/cezar-contract/plugin-management';
import { PLUGIN_ERROR_CODES } from '../../plugin/command-error.ts';
import { PLUGIN_ID_PATTERN } from '../../plugin/manifest.ts';
import { PLUGIN_DIGEST_PATTERN } from '../../plugin/trust-store.ts';
import type { CommandEnd } from './child-process.ts';
import { commandArguments, commandTimeout, readOutcome } from './command.ts';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const REVIEW: PluginOperationRequest = { action: 'review-install', source: 'notes' };
const REVIEW_UPDATE: PluginOperationRequest = { action: 'review-update', id: 'notes' };
const INSTALL: PluginOperationRequest = { action: 'install', source: 'notes', expectDigest: DIGEST };
const UPDATE: PluginOperationRequest = { action: 'update', id: 'notes', expectDigest: DIGEST };
const REMOVE: PluginOperationRequest = { action: 'remove', id: 'notes' };
const exited = (code: number | null, output: unknown): CommandEnd => ({ kind: 'exited', code, stdout: typeof output === 'string' ? output : JSON.stringify(output) });

it('uses the ids, digests and codes of the command', () => {
  for (const id of ['a', 'a'.repeat(80), 'a'.repeat(81), 'my.notes_2-x', '', 'A', '1note', '-note', 'a/b', 'aB']) {
    expect(pluginIdSchema.safeParse(id).success, id).toBe(PLUGIN_ID_PATTERN.test(id));
  }
  for (const digest of [DIGEST, `sha256:${'09af'.repeat(16)}`, DIGEST.slice(0, -1), `${DIGEST}0`, `sha256:${'A'.repeat(64)}`, DIGEST.slice(7), `sha256:${'g'.repeat(64)}`]) {
    expect(pluginDigestSchema.safeParse(digest).success, digest).toBe(PLUGIN_DIGEST_PATTERN.test(digest));
  }
  expect(pluginOperationErrorCodeSchema.options).toEqual([...PLUGIN_ERROR_CODES, 'timeout']);
});

describe('the command of a request', () => {
  it.each<[PluginOperationRequest, string[], number]>([
    [REVIEW, ['inspect', 'notes', '--json'], 3],
    [{ ...REVIEW, name: 'my-notes' }, ['inspect', 'notes', '--name', 'my-notes', '--json'], 3],
    [REVIEW_UPDATE, ['inspect', '--update', 'notes', '--json'], 3],
    [INSTALL, ['install', 'notes', '--yes', '--expect-digest', DIGEST, '--json'], 10],
    [{ ...INSTALL, name: 'my-notes' }, ['install', 'notes', '--name', 'my-notes', '--yes', '--expect-digest', DIGEST, '--json'], 10],
    [UPDATE, ['update', 'notes', '--yes', '--expect-digest', DIGEST, '--json'], 10],
    [REMOVE, ['remove', 'notes', '--json'], 10],
  ])('%j', (request, args, minutes) => {
    expect(commandArguments(request)).toEqual(['plugins', ...args]);
    expect(commandTimeout(request)).toBe(minutes * 60_000);
  });

  it('has no option that a field of the body adds', () => {
    const texts = ['notes', 'notes@^1.0.0', 'notes@--yes', '-g', '--json', '--name=x', '-', 'https://github.com/ann/notes#--x', 'https://github.com/ann/notes#main'];
    const bodies = texts.flatMap(text => [
      { ...REVIEW, source: text }, { ...REVIEW, name: text }, { ...INSTALL, source: text }, { ...INSTALL, name: text }, { ...INSTALL, expectDigest: text },
      { ...REVIEW_UPDATE, id: text }, { ...UPDATE, id: text }, { ...REMOVE, id: text },
    ]);
    const accepted = bodies.flatMap(body => { const read = pluginOperationRequestSchema.safeParse(body); return read.success ? [read.data] : []; });
    expect(accepted.length).toBeGreaterThan(8);
    const own = ['--json', '--name', '--update', '--yes', '--expect-digest'];
    for (const request of accepted) {
      const args = commandArguments(request);
      expect(args.filter(arg => arg.startsWith('-') && !own.includes(arg))).toEqual([]);
      expect(new Set(args).size).toBe(args.length - (request.action !== 'remove' && 'name' in request && 'source' in request && request.name === request.source ? 1 : 0));
    }
  });
});

describe('the end of a command', () => {
  const source = { kind: 'npm', spec: 'notes', resolvedName: 'notes', integrity: 'sha512-AAAA' } as const;
  const inspection = { id: 'notes', packageName: 'notes', version: '1.0.0', squawkEngine: '>=0.19.0', source, digest: DIGEST };
  const updated = { id: 'notes', outcome: 'updated', from: { version: '1.0.0', digest: DIGEST }, to: { id: 'notes', version: '1.1.0', digest: DIGEST } };
  const installed = { id: 'notes', version: '1.0.0', digest: DIGEST };

  it.each<[PluginOperationRequest, unknown, unknown]>([
    [REVIEW, { ...inspection, later: 'field' }, { kind: 'review', inspection }],
    [REVIEW_UPDATE, { ...inspection, previous: { version: '0.9.0' }, unchanged: false }, { kind: 'review', inspection: { ...inspection, previous: { version: '0.9.0' }, unchanged: false } }],
    [INSTALL, { ...installed, packageName: 'notes', source }, { kind: 'installed', ...installed }],
    [UPDATE, [updated], { kind: 'updated', id: 'notes', previousVersion: '1.0.0', version: '1.1.0', digest: DIGEST }],
    [UPDATE, [{ id: 'notes', outcome: 'unchanged', version: '1.0.0', digest: DIGEST }], { kind: 'unchanged', id: 'notes', version: '1.0.0' }],
    [REMOVE, { id: 'notes', kept: [] }, { kind: 'removed', id: 'notes' }],
  ])('reads the success of %j', (request, output, result) => {
    expect(readOutcome(request, exited(0, output))).toEqual({ ok: true, result });
  });

  it.each(PLUGIN_ERROR_CODES)('reads the code %s, also from the result of an update', code => {
    const failure = { ok: false, failure: { code, message: 'why' } };
    expect(readOutcome(INSTALL, exited(1, { error: { code, message: 'why' } }))).toEqual(failure);
    expect(readOutcome(UPDATE, exited(1, [{ id: 'notes', outcome: 'failed', version: '1.0.0', code, error: 'why', exitCode: 1 }]))).toEqual(failure);
  });

  it.each<[string, PluginOperationRequest, CommandEnd, string]>([
    ['a code of a later Squawk', INSTALL, exited(1, { error: { code: 'moon-phase', message: 'why' } }), 'failed'],
    ['a success with another exit code', INSTALL, exited(1, installed), 'failed'],
    ['a success with a signal', INSTALL, exited(null, installed), 'failed'],
    ['an error with exit code 0', INSTALL, exited(0, { error: { code: 'locked', message: 'why' } }), 'failed'],
    ['no output', INSTALL, exited(0, ''), 'failed'],
    ['text around the JSON', INSTALL, exited(0, `npm notice\n${JSON.stringify(installed)}`), 'failed'],
    ['another schema', INSTALL, exited(0, { ...installed, digest: 'sha256:abc' }), 'failed'],
    ['the result of another command', REMOVE, exited(0, []), 'failed'],
    ['a review of an update without the installed version', REVIEW_UPDATE, exited(0, inspection), 'failed'],
    ['results of two plugins', UPDATE, exited(0, [updated, updated]), 'failed'],
    ['output over the limit', INSTALL, { kind: 'too-large' }, 'failed'],
    ['no start', INSTALL, { kind: 'not-started' }, 'failed'],
    ['a stop', INSTALL, { kind: 'stopped' }, 'failed'],
    ['the time limit', INSTALL, { kind: 'timeout' }, 'timeout'],
  ])('%s is no success', (_name, request, end, code) => {
    expect(readOutcome(request, end)).toMatchObject({ ok: false, failure: { code } });
  });
});
