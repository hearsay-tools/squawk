import { expect, it, vi } from 'vitest';
import type { UpdateChannel } from '@open-mercato/cezar-contract/update-guidance';
import { consumeDevChannel } from '../core/product-env.ts';
import type { UpdateBuild } from '../update-check.ts';
import { createUpdateReview } from './review.ts';

const current = '0.21.0';
const versions = { stable: '0.21.1', nightly: '0.21.0-nightly.20270101.133', dev: '0.21.0-dev.13280' };
const build = (channel: UpdateChannel) => ({ version: versions[channel], integrity: 'abc', commit: 'abc' });
function fixture(flag?: string, version = current, pin: string | null = null) {
  const env = flag === undefined ? {} : { HSQ_ENABLE_DEV_CHANNEL: flag };
  const dev = consumeDevChannel(env);
  const log = vi.fn();
  const resolve = vi.fn(async (channel: UpdateChannel): Promise<UpdateBuild | null> => build(channel));
  const installation = { identity: 'abc', cwd: '/launch', options: ' serve --repo \'other repo\' --port 0', pin };
  const target = { version, machine: 'studio', listener: '127.0.0.1:4322' };
  const access = vi.fn((): string | null => 'local:4322');
  const clock = vi.fn(() => 100);
  const inspect = vi.fn(async () => ({ ...installation }));
  const request = createUpdateReview({ dev, target: () => target, launch: { terminal: true, reason: 'Unsupported', inspect }, log, resolve, access, clock });
  async function open() {
    const result = await request({ action: 'inspect' });
    if (result?.state !== 'inspected') throw new Error('No inspection');
    return result;
  }
  async function select(channel?: UpdateChannel) {
    const { id } = await open();
    const answer = await request({ action: 'review', id, channel });
    if (!answer || !('id' in answer)) throw new Error('No review');
    return answer;
  }
  return { request, open, select, resolve, access, clock, log, installation, target, env };
}

async function locked(value?: string) {
  const f = fixture(value, versions.dev);
  const inspected = await f.open();
  expect(inspected.dev).toBe(false);
  expect(await f.request({ action: 'review', id: inspected.id, channel: 'dev' })).toBeNull();
  expect(f.resolve).not.toHaveBeenCalled();
  expect(await f.select('stable')).toMatchObject({ state: 'ready', message: expect.stringContaining(versions.dev) });
  expect(await f.select('nightly')).toMatchObject({ state: 'ready' });
}

it('hides Dev and refuses lookups with no launcher flag', async () => { await locked(); });
it('hides Dev and refuses lookups with an invalid launcher flag', async () => {
  for (const invalid of ['', ' 1', '1 ', '01', 'true', '1\n']) await locked(invalid);
});
it('hides Dev and refuses lookups with a zero launcher flag', async () => { await locked('0'); });
it('unlocks Dev only for explicit review on the opted-in launcher', async () => {
  const f = fixture('1');
  expect(f.env).toEqual({});
  const first = await f.select();
  expect(first.dev).toBe(true);
  expect(f.resolve.mock.calls).toEqual([['stable']]);
  const result = await f.request({ action: 'review', id: first.id, channel: 'dev' });
  expect(result).toMatchObject({ state: 'lower', channel: 'dev' });
  expect(f.resolve.mock.calls).toEqual([['stable'], ['dev']]);
  expect(f.log).not.toHaveBeenCalled();
  const restarted = fixture();
  if (result?.state !== 'lower') throw new Error('Missing warning');
  expect(await restarted.request({ action: 'confirm', id: result.id })).toBeNull();
  expect(restarted.resolve).not.toHaveBeenCalled();
});

it('never offers a replacement for a pinned build', async () => {
  const f = fixture('1', current, current);
  for (const channel of ['stable', 'nightly', 'dev'] as const) {
    expect(await f.select(channel)).toMatchObject({ state: 'held', message: expect.stringContaining('pinned to 0.21.0') });
  }
  expect(f.log.mock.calls.flat().join('')).not.toContain('npx -p');
});

it('withholds lower commands until confirmed, rechecks on copy and prints once', async () => {
  const f = fixture();
  const warning = await f.select('nightly');
  expect(warning).toMatchObject({ state: 'lower', message: expect.stringContaining('downgrade') });
  expect(warning).not.toHaveProperty('command');
  expect(f.log).not.toHaveBeenCalled();
  const confirmed = await f.request({ action: 'confirm', id: warning.id });
  const command = "npx -p @hearsay-tools/squawk@0.21.0-nightly.20270101.133 hsq serve --repo 'other repo' --port 0";
  expect(confirmed).toMatchObject({ state: 'ready', command });
  if (confirmed?.state !== 'ready') throw new Error('Not ready');
  expect(f.log).toHaveBeenCalledWith(`${confirmed.message}\n${command}`);
  const copy = { action: 'copy' as const, id: confirmed.id };
  expect(await f.request(copy)).toEqual({ state: 'copied', command });
  expect(await f.request(copy)).toBeNull();
  expect(f.resolve.mock.calls).toEqual([['nightly'], ['nightly'], ['nightly']]);
  expect(f.log).toHaveBeenCalledOnce();
});

it('never offers default, same-channel or equal precedence downgrades', async () => {
  const f = fixture('1', '0.22.0-dev.11');
  expect((await f.select()).state).toBe('held');
  expect((await f.select('dev')).state).toBe('held');
  expect((await f.select('stable')).state).toBe('lower');
  expect((await fixture('1', '0.21.1+local').select('stable')).state).toBe('held');
});

it('invalidates a changed tag, digest or launch, expired steps, duplicates and superseded reviews independently', async () => {
  const f = fixture();
  const first = await f.select();
  const second = await f.select();
  expect(await f.request({ action: 'review', id: first.id, channel: 'nightly' })).toMatchObject({ state: 'lower' });
  const copy = (id: string) => f.request({ action: 'copy', id });
  expect(await copy(first.id)).toBeNull();
  expect(await copy(second.id)).toMatchObject({ state: 'copied' });
  for (const change of [{ version: '0.21.2' }, { integrity: 'other' }, { commit: 'other' }]) {
    const { id } = await f.select();
    f.resolve.mockResolvedValueOnce({ ...build('stable'), ...change });
    expect(await copy(id)).toBeNull();
  }
  const before = await f.select();
  f.installation.identity = 'other';
  expect(await copy(before.id)).toBeNull();
  const next = await f.select();
  f.clock.mockReturnValue(300_100);
  expect(await copy(next.id)).toBeNull();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
}

it('evicts the oldest flow without affecting newer reviews and invalidates a changed listener', async () => {
  const f = fixture();
  const first = await f.open();
  const next = await Promise.all(Array.from({ length: 128 }, f.open));
  expect(await f.request({ action: 'review', id: first.id })).toBeNull();
  expect(await f.request({ action: 'review', id: next[0]!.id })).toMatchObject({ state: 'ready' });
  f.target.listener = '127.0.0.1:7777';
  expect(await f.request({ action: 'review', id: next[1]!.id })).toBeNull();
  expect(f.resolve).toHaveBeenCalledOnce();
});

it('requires fresh review after a failed recheck, cancelled request or a moved lower tag', async () => {
  const f = fixture();
  const lower = await f.select('nightly');
  f.resolve.mockResolvedValueOnce({ ...build('nightly'), version: '0.21.0-nightly.20270101.134' });
  expect(await f.request({ action: 'confirm', id: lower.id })).toBeNull();
  const ready = await f.select();
  f.resolve.mockResolvedValueOnce(null);
  expect(await f.request({ action: 'copy', id: ready.id })).toMatchObject({ state: 'unavailable' });
  expect(await f.request({ action: 'copy', id: ready.id })).toBeNull();
  const { id } = await f.open();
  const controller = new AbortController();
  f.resolve.mockImplementationOnce(async () => { controller.abort(); return build('stable'); });
  expect(await f.request({ action: 'review', id, channel: 'stable' }, controller.signal)).toBeNull();
  expect(f.log).not.toHaveBeenCalled();
});

it('consumes before await and rejects an authority change before releasing results', async () => {
  const f = fixture('1');
  const { id } = await f.open();
  const pending = deferred<UpdateBuild>();
  const started = deferred<void>();
  f.resolve.mockImplementationOnce(() => { started.resolve(); return pending.promise; });
  const action = { action: 'review' as const, channel: 'stable' as const, id };
  const answer = f.request(action);
  await started.promise;
  expect(await f.request(action)).toBeNull();
  f.access.mockReturnValue('regranted');
  pending.resolve(build('stable'));
  expect(await answer).toBeNull();
  expect(f.log).not.toHaveBeenCalled();
});
