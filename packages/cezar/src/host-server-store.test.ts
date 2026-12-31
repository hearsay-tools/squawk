// real-clock: injected fixed timestamp is deterministic and never compared to wall-clock time
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Home } from './home/home.ts';
import {
  HostServerStoreError,
  claimHostServerStart,
  hostServerDbPath,
  markHostServerRunning,
  pauseAndReadHostServerClaim,
  readHostServerState,
  resumeHostServer,
} from './host-server-store.ts';

const FIXED_NOW = () => new Date('2026-11-30T12:00:00.000Z');
const liveSet = (keys: string[]) => {
  const live = new Set(keys);
  return {
    live,
    isProcessLive: (entry: { pid: number; startToken?: string | undefined }) =>
      live.has(`${entry.pid}:${entry.startToken ?? ''}`),
  };
};

describe('host-server.db store (hearsay-tools/squawk#4539)', () => {
  let root: string;
  let home: Home;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hsq-host-server-store-'));
    home = Home.sandbox(root);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('reads an absent store as empty without creating host-server.db', () => {
    expect(readHostServerState(home, 'main-a')).toEqual({
      dbPath: hostServerDbPath(home),
      claimLive: false,
      paused: false,
      pausedStarters: [],
    });
    expect(existsSync(hostServerDbPath(home))).toBe(false);
  });

  it('claims starting, promotes to running with port, and rejects a second live claimant', () => {
    const { isProcessLive } = liveSet(['1001:tok-a']);
    const deps = { isProcessLive, now: FIXED_NOW };

    expect(claimHostServerStart(home, { pid: 1001, startToken: 'tok-a', version: '0.19.0', starterInstallId: 'main-a' }, deps)).toEqual({
      outcome: 'claimed',
      replaced: false,
      claim: { pid: 1001, startToken: 'tok-a', phase: 'starting', port: null, version: '0.19.0', starterInstallId: 'main-a', updatedAt: '2026-11-30T12:00:00.000Z' },
    });
    expect(claimHostServerStart(home, { pid: 1002, startToken: 'tok-b', version: '0.19.0', starterInstallId: 'main-a' }, deps)).toMatchObject({
      outcome: 'already-claimed',
      claim: { pid: 1001, phase: 'starting' },
    });
    expect(markHostServerRunning(home, { pid: 1001, startToken: 'tok-a', port: 44123, starterInstallId: 'main-a' }, deps)).toMatchObject({
      outcome: 'running',
      claim: { phase: 'running', port: 44123 },
    });
    expect(readHostServerState(home, 'main-a', { isProcessLive })).toMatchObject({
      claimLive: true,
      claim: { phase: 'running', port: 44123 },
    });
  });

  it('replaces a dead claim when the recorded pid or startToken is no longer live', () => {
    const { live, isProcessLive } = liveSet([]);
    const deps = { isProcessLive, now: FIXED_NOW };
    claimHostServerStart(home, { pid: 2001, startToken: 'old-incarnation', version: '0.18.0', starterInstallId: 'main-a' }, deps);

    live.add('2001:new-incarnation');
    expect(claimHostServerStart(home, { pid: 2001, startToken: 'new-incarnation', version: '0.19.0', starterInstallId: 'main-a' }, deps)).toMatchObject({
      outcome: 'claimed',
      replaced: true,
      claim: { startToken: 'new-incarnation', version: '0.19.0' },
    });
  });

  it('persists pause records per starter home across restarts and blocks automatic claims until resume', () => {
    const { live, isProcessLive } = liveSet(['3001:tok-3001']);
    const deps = { isProcessLive, now: FIXED_NOW };
    claimHostServerStart(home, { pid: 3001, startToken: 'tok-3001', version: '0.19.0', starterInstallId: 'main-a' }, deps);

    // Home B does not own home A's claim; home A gets its own live starting claim.
    const stopByB = pauseAndReadHostServerClaim(home, 'main-b', deps);
    expect(stopByB).toMatchObject({ paused: true, claimLive: true });
    expect(stopByB.ownedLiveClaim).toBeUndefined();
    expect(pauseAndReadHostServerClaim(home, 'main-a', deps)).toMatchObject({ paused: true, ownedLiveClaim: { pid: 3001, phase: 'starting' } });

    // Fresh reader (simulating restart) sees both pause records; home A cannot claim while paused.
    expect(readHostServerState(home, 'main-a', { isProcessLive })).toMatchObject({ paused: true, pausedStarters: ['main-a', 'main-b'] });
    live.clear();
    expect(claimHostServerStart(home, { pid: 3002, startToken: 'tok-3002', version: '0.19.0', starterInstallId: 'main-a' }, deps)).toEqual({ outcome: 'paused', starterInstallId: 'main-a' });

    // Resume removes home A's pause record only, is idempotent, and unblocks claiming.
    expect(resumeHostServer(home, 'main-a').wasPaused).toBe(true);
    expect(readHostServerState(home, 'main-a').paused).toBe(false);
    expect(readHostServerState(home, 'main-b').paused).toBe(true);
    expect(resumeHostServer(home, 'main-a').wasPaused).toBe(false);
    expect(claimHostServerStart(home, { pid: 3003, startToken: 'tok-3003', version: '0.19.0', starterInstallId: 'main-a' }, deps).outcome).toBe('claimed');
  });

  it('does not recreate a deleted claim, reports liveOwner on superseding claim, and reports paused mid-start', () => {
    const deps = { isProcessLive: () => true, now: FIXED_NOW };
    claimHostServerStart(home, { pid: 4001, startToken: 'tok-4001', version: '0.19.0', starterInstallId: 'main-a' }, deps);

    const db = new DatabaseSync(hostServerDbPath(home));
    db.exec('DELETE FROM start_claim');
    db.close();
    expect(markHostServerRunning(home, { pid: 4001, startToken: 'tok-4001', port: 4321, starterInstallId: 'main-a' }, deps)).toEqual({ outcome: 'lost-claim' });
    expect(readHostServerState(home, 'main-a').claim).toBeUndefined();

    // Another live process now owns the claim row -> liveOwner returned.
    claimHostServerStart(home, { pid: 4099, startToken: 'tok-4099', version: '0.19.0', starterInstallId: 'main-a' }, deps);
    expect(markHostServerRunning(home, { pid: 4001, startToken: 'tok-4001', port: 4321, starterInstallId: 'main-a' }, deps)).toMatchObject({
      outcome: 'lost-claim',
      liveOwner: { pid: 4099 },
    });

    // Paused mid-start before markHostServerRunning.
    const only4002 = { isProcessLive: (entry: { pid: number }) => entry.pid === 4002, now: FIXED_NOW };
    claimHostServerStart(home, { pid: 4002, startToken: 'tok-4002', version: '0.19.0', starterInstallId: 'main-a' }, only4002);
    pauseAndReadHostServerClaim(home, 'main-a', only4002);
    expect(markHostServerRunning(home, { pid: 4002, startToken: 'tok-4002', port: 4321, starterInstallId: 'main-a' }, only4002)).toEqual({
      outcome: 'paused',
      starterInstallId: 'main-a',
    });
  });

  it('gives every pause of the user its own identity, also within one millisecond and after a resume', () => {
    const deps = { isProcessLive: () => false, now: FIXED_NOW };
    const first = pauseAndReadHostServerClaim(home, 'main-a', deps).pausedAt!;
    const second = pauseAndReadHostServerClaim(home, 'main-a', deps).pausedAt!;
    resumeHostServer(home, 'main-a');
    const third = pauseAndReadHostServerClaim(home, 'main-a', deps).pausedAt!;
    expect(new Set([first, second, third]).size).toBe(3);
    for (const value of [first, second, third]) expect(new Date(value)).toEqual(FIXED_NOW());
  });

  it('an update writes a pause only when there is none, and removes only the one it wrote', () => {
    const deps = { isProcessLive: () => false, now: FIXED_NOW };
    const update = { keepExisting: true };

    // No pause before: the update owns the record and removes it. Another starter's record stays.
    pauseAndReadHostServerClaim(home, 'main-b', deps);
    const own = pauseAndReadHostServerClaim(home, 'main-a', deps, update).pausedAt!;
    expect(resumeHostServer(home, 'main-a', own)).toMatchObject({ paused: false, wasPaused: true });
    expect(readHostServerState(home).pausedStarters).toEqual(['main-b']);

    // The user already resumed: nothing to remove, and the host is not paused.
    expect(resumeHostServer(home, 'main-a', own)).toMatchObject({ paused: false, wasPaused: false });

    // A pause before the update: the update does not own it and does not change it.
    const user = pauseAndReadHostServerClaim(home, 'main-a', deps).pausedAt!;
    expect(pauseAndReadHostServerClaim(home, 'main-a', deps, update).pausedAt).toBeUndefined();
    expect(resumeHostServer(home, 'main-a', user)).toMatchObject({ paused: false, wasPaused: true });

    // A pause during the update replaces its record, so the update cannot remove it.
    const replaced = pauseAndReadHostServerClaim(home, 'main-a', deps, update).pausedAt!;
    pauseAndReadHostServerClaim(home, 'main-a', deps);
    expect(resumeHostServer(home, 'main-a', replaced)).toMatchObject({ paused: true, wasPaused: true });
    expect(readHostServerState(home, 'main-a').paused).toBe(true);
  });

  it('refuses an unreadable or wrong-schema host-server.db with its path and never deletes it', () => {
    const dbPath = hostServerDbPath(home);
    mkdirSync(home.state, { recursive: true });
    const garbage = Buffer.from('not a sqlite database at all');
    writeFileSync(dbPath, garbage);

    for (const run of [
      () => readHostServerState(home, 'main-a'),
      () => claimHostServerStart(home, { pid: 5001, startToken: 'tok', version: '0.19.0', starterInstallId: 'main-a' }),
      () => pauseAndReadHostServerClaim(home, 'main-a'),
      () => resumeHostServer(home, 'main-a'),
    ]) {
      expect(run).toThrowError(expect.objectContaining({ name: 'HostServerStoreError', code: 'unreadable', dbPath }));
    }
    expect(readFileSync(dbPath).equals(garbage)).toBe(true);

    rmSync(dbPath);
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
    db.close();
    expect(() => readHostServerState(home, 'main-a')).toThrow(HostServerStoreError);
    expect(() => claimHostServerStart(home, { pid: 6001, startToken: 'tok', version: '0.19.0', starterInstallId: 'main-a' })).toThrow(HostServerStoreError);
  });
});
