import { afterEach, describe, expect, it, vi } from 'vitest';

const discoverRepoHandleMock = vi.fn();
// The fake forge client keeps this focused on the wrapper's contract: background, never throwing.
// The lookup itself has its own coverage in features/github/github.test.ts.
import { armRepoHandle } from './arm-repo-handle.ts';
const resolveForge = async (root: string) => ({ discoverRepository: (signal?: AbortSignal) => discoverRepoHandleMock(root, signal) });


/**
 * `armRepoHandle` is the safety wrapper around the #945 repo lookup, and both of its call sites
 * are fire-and-forget — so a regression here is invisible to every other suite and surfaces only
 * as a boot that dies on a machine without `gh`. The rule it breaks: a missing dependency, an
 * absent peer or a read-only home degrades to a smaller working cockpit, and never fails the boot.
 */
describe('armRepoHandle (#945)', () => {
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); discoverRepoHandleMock.mockReset(); });
  /** Just enough store to observe the one call this module makes. */
  const fakeStore = () => {
    const setRepoHandle = vi.fn();
    return { store: { expectRepoHandle: vi.fn(), setRepoHandle, confirmRepoHandle: vi.fn() }, setRepoHandle };
  };

  /** Let the promise chain inside `armRepoHandle` settle without the caller awaiting it. */
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it('hands a resolved handle to the store', async () => {
    discoverRepoHandleMock.mockResolvedValue({ status: 'resolved', handle: { owner: 'open-mercato', name: 'cezar' } });
    const { store, setRepoHandle } = fakeStore();

    armRepoHandle(store, '/repo', resolveForge);
    await settle();

    expect(discoverRepoHandleMock).toHaveBeenCalledWith('/repo', undefined);
    expect(setRepoHandle).toHaveBeenCalledWith({ owner: 'open-mercato', name: 'cezar' }, expect.any(Number));
  });

  it('passes a null handle through — "unknown" is a first-class answer, not a failure', async () => {
    // No `gh`, no remote, a non-git root, hosted mode. The store must be told, so it settles into
    // the unscoped (pre-#945) behavior rather than waiting forever for a handle.
    discoverRepoHandleMock.mockResolvedValue({ status: 'unknown' });
    const { store, setRepoHandle } = fakeStore();

    armRepoHandle(store, '/repo', resolveForge);
    await settle();

    expect(setRepoHandle).toHaveBeenCalledWith(null, expect.any(Number));
  });

  it('swallows a rejection instead of taking the boot down with it', async () => {
    // `discoverRepoHandle` classifies failures rather than throwing for the ordinary cases, so this is
    // belt-and-braces — which is exactly why it needs a test: without one, the `.catch` reads as
    // deletable, and deleting it turns any future throw into an unhandled rejection during boot.
    vi.useFakeTimers();
    discoverRepoHandleMock.mockRejectedValue(new Error('gh exploded'));
    const { store, setRepoHandle } = fakeStore();

    expect(() => armRepoHandle(store, '/repo', resolveForge)).not.toThrow();
    await vi.runAllTimersAsync();

    expect(setRepoHandle).not.toHaveBeenCalled(); // unscoped, exactly as before #945
  });

  it('returns synchronously — boot never waits on the `gh` spawn', async () => {
    // The property both call sites depend on: a slow lookup must not delay opening a store.
    let release: (value: unknown) => void = () => {};
    discoverRepoHandleMock.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const { store, setRepoHandle } = fakeStore();

    expect(armRepoHandle(store, '/repo', resolveForge)).toBeUndefined();
    expect(setRepoHandle).not.toHaveBeenCalled(); // still pending — and the caller already moved on

    release({ status: 'resolved', handle: { owner: 'open-mercato', name: 'cezar' } });
    await settle();
    expect(setRepoHandle).toHaveBeenCalledWith({ owner: 'open-mercato', name: 'cezar' }, expect.any(Number));
  });

  const remote = { owner: 'acme', name: 'old', unconfirmed: true as const };

  it.each(['unknown', 'retryable'])('keeps the remote name when discovery answers %s (hearsay-tools/squawk#6283)', async (status) => {
    vi.useFakeTimers();
    const { store, setRepoHandle } = fakeStore();
    armRepoHandle(store, '/repo', async () => ({ remote, discoverRepository: async () => ({ status }) as { status: 'unknown' } }));
    expect(store.expectRepoHandle).toHaveBeenCalledOnce();
    await vi.runAllTimersAsync();
    expect(setRepoHandle.mock.calls.map(([handle]) => handle)).toEqual(status === 'unknown' ? [remote] : [remote, remote, remote]);
  });

  it('dates an answer by the start of its read', async () => {
    vi.useFakeTimers({ now: 1_000 });
    const { store, setRepoHandle } = fakeStore();
    armRepoHandle(store, '/repo', async () => ({ remote, discoverRepository: async () => {
      vi.setSystemTime(1_500);
      return { status: 'resolved', handle: { owner: 'acme', name: 'new' } };
    } }));
    await vi.runAllTimersAsync();
    expect(setRepoHandle.mock.calls).toEqual([[remote, 1_000], [{ owner: 'acme', name: 'new' }, 1_000]]);
  });

  it('tells a store nothing after its owner ended', async () => {
    const { store, setRepoHandle } = fakeStore();
    const controller = new AbortController();
    armRepoHandle(store, '/repo', async () => { controller.abort(); return { remote }; }, controller.signal);
    await settle();
    expect(setRepoHandle).not.toHaveBeenCalled();
  });
});
