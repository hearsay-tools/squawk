import { afterEach, expect, it, vi } from 'vitest';
import { checkForUpdate, resolveUpdate } from './update-check.ts';

const publication = (version: string) => ({ name: '@hearsay-tools/squawk', version,
  dist: { integrity: `sha512-${Buffer.alloc(64, 1).toString('base64')}` } });
afterEach(() => vi.unstubAllGlobals());

it('checks only the public Stable tag at startup and compares against prereleases', async () => {
  const fetch = vi.fn().mockResolvedValue(Response.json(publication('1.0.0')));
  vi.stubGlobal('fetch', fetch);
  expect(await checkForUpdate('1.0.0-nightly.20270101.133')).toBe('1.0.0');
  expect(fetch).toHaveBeenCalledExactlyOnceWith('https://registry.npmjs.org/%40hearsay-tools%2Fsquawk/latest',
    expect.objectContaining({ redirect: 'error', credentials: 'omit', signal: expect.any(AbortSignal) }));
});

it('leaves discovery silent offline, on timeout and on malformed or excessive replies', async () => {
  const fetch = vi.fn().mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'));
  vi.stubGlobal('fetch', fetch);
  expect(await checkForUpdate('1.0.0')).toBeNull();
  expect(await checkForUpdate('1.0.0')).toBeNull();
  for (const response of [new Response(null, { status: 500 }), new Response('{'), Response.json(null),
    Response.json(publication('2.0.0-dev.1')), Response.json({ ...publication('2.0.0'), name: 'other' }),
    Response.json({ ...publication('2.0.0'), padding: 'x'.repeat(1_100_000) })]) {
    fetch.mockResolvedValueOnce(response);
    expect(await checkForUpdate('1.0.0')).toBeNull();
  }
});

it('requires a valid calendar date, run and canonical attempt for Nightly', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  for (const suffix of ['20270229.1', '20270101.0', '20270101.42.1', '20270101.42.2.extra', '20270101.01']) {
    fetch.mockResolvedValueOnce(Response.json(publication(`1.0.0-nightly.${suffix}`)));
    expect(await resolveUpdate('nightly')).toBeNull();
  }
  const version = '1.0.0-nightly.20280229.42.2';
  fetch.mockResolvedValueOnce(Response.json(publication(version)));
  expect(await resolveUpdate('nightly')).toMatchObject({ version });
});

it('bounds a stalled Stable response body by the same three-second deadline', async () => {
  vi.useFakeTimers();
  try {
    const response = new Response(new ReadableStream());
    const fetch = vi.fn().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetch);
    const result = checkForUpdate('1.0.0');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await result).toBeNull();
    expect(fetch.mock.calls[0]![1].signal.aborted).toBe(true);
  } finally { vi.useRealTimers(); }
});
