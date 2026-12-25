import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSessionTokens, keepSessionToken, type SessionToken, type SessionTokenNote } from './github-session-token.ts';

const START = Date.parse('2026-12-25T10:00:00Z');
const MINUTE = 60_000;
const failure = (endsAt?: number) => ({ reason: 'GitHub refused (HTTP 503).', ...(endsAt === undefined ? {} : { endsAt }) });

const refresh = vi.fn<SessionToken['refresh']>();
let notes: SessionTokenNote[];
beforeEach(() => { vi.useFakeTimers({ now: START }); refresh.mockReset().mockResolvedValue('valid'); notes = []; });
afterEach(() => { clearSessionTokens(); vi.restoreAllMocks(); vi.useRealTimers(); });

const keep = (key = '/folder', listener = (note: SessionTokenNote): void => { notes.push(note); }) => keepSessionToken({ key, account: 'acme[bot]', refresh }, listener);
const minutes = (count: number) => vi.advanceTimersByTimeAsync(count * MINUTE);

describe('the timer of a session token', () => {
  it('runs each minute until the session ends, and does not keep the process alive', async () => {
    const started = vi.spyOn(globalThis, 'setInterval');
    const stop = keep();
    expect((started.mock.results[0]!.value as NodeJS.Timeout).hasRef()).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    await minutes(3);
    expect(refresh).toHaveBeenCalledTimes(3);
    stop();
    stop();
    expect(vi.getTimerCount()).toBe(0);
    await minutes(3);
    expect([refresh.mock.calls.length, notes]).toEqual([3, []]);
  });

  it('is one for the sessions with one folder, and ends with the last of them', async () => {
    const [first, second, other] = [keep(), keep(), keep('/other')];
    expect(vi.getTimerCount()).toBe(2);
    first();
    other();
    expect(vi.getTimerCount()).toBe(1);
    await minutes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    second();
    expect(vi.getTimerCount()).toBe(0);
    keep()();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('asks again each minute after a failure, also when each request takes some seconds', async () => {
    refresh.mockImplementation(() => new Promise(resolve => { setTimeout(() => resolve(failure(START + 9 * MINUTE)), 7_000); }));
    keep();
    await minutes(5);
    expect(refresh).toHaveBeenCalledTimes(5);
    expect(notes).toHaveLength(1);
  });

  it('starts no second run while one still waits for GitHub', async () => {
    refresh.mockImplementation(() => new Promise(resolve => { setTimeout(() => resolve('valid'), 2.5 * MINUTE); }));
    keep();
    await minutes(3);
    expect(refresh).toHaveBeenCalledTimes(1);
    await minutes(1);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('gives one warning for a failure and one note when the token is new again', async () => {
    keep();
    refresh.mockResolvedValue(failure(START + 10 * MINUTE));
    await minutes(3);
    // Another session joins during the failure.
    const late: SessionTokenNote[] = [];
    keep('/folder', note => { late.push(note); });
    refresh.mockResolvedValue('unknown');
    await minutes(1);
    refresh.mockResolvedValue('valid');
    await minutes(2);
    const warning = (left: number) => ({ warning: true, message: `The GitHub token of acme[bot] could not be renewed: GitHub refused (HTTP 503). The saved token works for ${left} more minutes. Squawk tries again each minute.` });
    const renewed = { warning: false, message: 'The GitHub token of acme[bot] is renewed.' };
    expect(notes).toEqual([warning(9), renewed]);
    expect(late).toEqual([warning(7), renewed]);
    refresh.mockResolvedValue(failure());
    await minutes(1);
    expect(notes).toHaveLength(3);
  });

  it.each([['ended', START], ['is refused by GitHub', undefined]])('says that calls fail when the saved token %s', async (_label, endsAt) => {
    refresh.mockResolvedValue(failure(endsAt));
    keep();
    await minutes(1);
    expect(notes[0]?.message).toBe('The GitHub token of acme[bot] could not be renewed: GitHub refused (HTTP 503). The saved token has ended. GitHub calls fail until Squawk gets a new one. Squawk tries again each minute.');
  });

  it('goes on after a run or a listener that throws', async () => {
    const printed = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    keep('/folder', () => { throw new Error('the store is closed'); });
    keep();
    refresh.mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(failure());
    await minutes(2);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(printed).toHaveBeenCalledTimes(1);
    expect(notes).toHaveLength(1);
  });

  it('tells nothing to a session that ended during a run', async () => {
    refresh.mockImplementation(() => new Promise(resolve => { setTimeout(() => resolve(failure()), 5_000); }));
    const stop = keep();
    await minutes(1);
    stop();
    await minutes(1);
    expect(notes).toEqual([]);
  });
});
