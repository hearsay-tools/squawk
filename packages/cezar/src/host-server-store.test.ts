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
    const state = readHostServerState(home, 'main-home-a');
    expect(state).toEqual({
      dbPath: hostServerDbPath(home),
      claimLive: false,
      paused: false,
      pausedStarters: [],
    });
    expect(existsSync(hostServerDbPath(home))).toBe(false);
  });

  it('claims starting, promotes to running with port, and rejects a second live claimant', () => {
    const livePids = new Set(['1001:tok-a']);
    const isProcessLive = (entry: { pid: number; startToken?: string | undefined }) =>
      livePids.has(`${entry.pid}:${entry.startToken ?? ''}`);

    const claimed = claimHostServerStart(
      home,
      { pid: 1001, startToken: 'tok-a', version: '0.19.0', starterInstallId: 'main-a' },
      { isProcessLive, now: FIXED_NOW },
    );
    expect(claimed).toEqual({
      outcome: 'claimed',
      replaced: false,
      claim: {
        pid: 1001,
        startToken: 'tok-a',
        phase: 'starting',
        port: null,
        version: '0.19.0',
        starterInstallId: 'main-a',
        updatedAt: '2026-11-30T12:00:00.000Z',
      },
    });

    const contender = claimHostServerStart(
      home,
      { pid: 1002, startToken: 'tok-b', version: '0.19.0', starterInstallId: 'main-a' },
      { isProcessLive, now: FIXED_NOW },
    );
    expect(contender.outcome).toBe('already-claimed');
    if (contender.outcome === 'already-claimed') {
      expect(contender.claim.pid).toBe(1001);
      expect(contender.claim.phase).toBe('starting');
    }

    const running = markHostServerRunning(
      home,
      { pid: 1001, startToken: 'tok-a', port: 44123, starterInstallId: 'main-a' },
      { isProcessLive, now: FIXED_NOW },
    );
    expect(running.outcome).toBe('running');
    if (running.outcome === 'running') {
      expect(running.claim.phase).toBe('running');
      expect(running.claim.port).toBe(44123);
    }

    const snapshot = readHostServerState(home, 'main-a', { isProcessLive });
    expect(snapshot.claimLive).toBe(true);
    expect(snapshot.claim?.phase).toBe('running');
    expect(snapshot.claim?.port).toBe(44123);
  });

  it('replaces a dead claim when the recorded pid or startToken is no longer live', () => {
    const livePids = new Set<string>();
    const isProcessLive = (entry: { pid: number; startToken?: string | undefined }) =>
      livePids.has(`${entry.pid}:${entry.startToken ?? ''}`);

    claimHostServerStart(
      home,
      { pid: 2001, startToken: 'old-incarnation', version: '0.18.0', starterInstallId: 'main-a' },
      { isProcessLive, now: FIXED_NOW },
    );

    // Same PID reused with a different startToken: old claim is dead.
    livePids.add('2001:new-incarnation');
    const replacement = claimHostServerStart(
      home,
      { pid: 2001, startToken: 'new-incarnation', version: '0.19.0', starterInstallId: 'main-a' },
      { isProcessLive, now: FIXED_NOW },
    );
    expect(replacement.outcome).toBe('claimed');
    if (replacement.outcome === 'claimed') {
      expect(replacement.replaced).toBe(true);
      expect(replacement.claim.startToken).toBe('new-incarnation');
      expect(replacement.claim.version).toBe('0.19.0');
    }
  });

  it('persists pause records per starter home across restarts and blocks automatic claims until resume', () => {
    const livePids = new Set(['3001:tok-3001']);
    const isProcessLive = (entry: { pid: number; startToken?: string | undefined }) =>
      livePids.has(`${entry.pid}:${entry.startToken ?? ''}`);

    claimHostServerStart(
      home,
      { pid: 3001, startToken: 'tok-3001', version: '0.19.0', starterInstallId: 'main-a' },
      { isProcessLive, now: FIXED_NOW },
    );

    // Pause by home B does not own home A's claim.
    const stopByB = pauseAndReadHostServerClaim(home, 'main-b', { isProcessLive, now: FIXED_NOW });
    expect(stopByB.paused).toBe(true);
    expect(stopByB.claimLive).toBe(true);
    expect(stopByB.ownedLiveClaim).toBeUndefined();

    // Pause by home A writes pause record and returns home A's live starting claim.
    const stopByA = pauseAndReadHostServerClaim(home, 'main-a', { isProcessLive, now: FIXED_NOW });
    expect(stopByA.paused).toBe(true);
    expect(stopByA.ownedLiveClaim?.pid).toBe(3001);
    expect(stopByA.ownedLiveClaim?.phase).toBe('starting');

    // A fresh reader (simulating restart) sees both pause records.
    const afterRestart = readHostServerState(home, 'main-a', { isProcessLive });
    expect(afterRestart.paused).toBe(true);
    expect(afterRestart.pausedStarters).toEqual(['main-a', 'main-b']);

    // Even after process 3001 exits, home A cannot claim while paused.
    livePids.clear();
    const blocked = claimHostServerStart(
      home,
      { pid: 3002, startToken: 'tok-3002', version: '0.19.0', starterInstallId: 'main-a' },
      { isProcessLive, now: FIXED_NOW },
    );
    expect(blocked).toEqual({ outcome: 'paused', starterInstallId: 'main-a' });

    // Resume removes home A's pause record only.
    const resumed = resumeHostServer(home, 'main-a');
    expect(resumed.wasPaused).toBe(true);
    expect(readHostServerState(home, 'main-a').paused).toBe(false);
    expect(readHostServerState(home, 'main-b').paused).toBe(true);

    // Repeating resume is idempotent.
    expect(resumeHostServer(home, 'main-a').wasPaused).toBe(false);

    // Now home A can claim again.
    const nextClaim = claimHostServerStart(
      home,
      { pid: 3003, startToken: 'tok-3003', version: '0.19.0', starterInstallId: 'main-a' },
      { isProcessLive, now: FIXED_NOW },
    );
    expect(nextClaim.outcome).toBe('claimed');
  });

  it('does not recreate a deleted claim and reports paused when paused mid-start', () => {
    const isProcessLive = () => true;
    claimHostServerStart(
      home,
      { pid: 4001, startToken: 'tok-4001', version: '0.19.0', starterInstallId: 'main-a' },
      { isProcessLive, now: FIXED_NOW },
    );

    // External deletion of the claim row while starting: markHostServerRunning must not recreate it.
    const db = new DatabaseSync(hostServerDbPath(home));
    db.exec('DELETE FROM start_claim');
    db.close();

    const lost = markHostServerRunning(
      home,
      { pid: 4001, startToken: 'tok-4001', port: 4321, starterInstallId: 'main-a' },
      { isProcessLive, now: FIXED_NOW },
    );
    expect(lost).toEqual({ outcome: 'lost-claim' });
    expect(readHostServerState(home, 'main-a').claim).toBeUndefined();

    // Another live process now owns the claim row: markHostServerRunning reports liveOwner.
    claimHostServerStart(
      home,
      { pid: 4099, startToken: 'tok-4099', version: '0.19.0', starterInstallId: 'main-a' },
      { isProcessLive, now: FIXED_NOW },
    );
    const superseded = markHostServerRunning(
      home,
      { pid: 4001, startToken: 'tok-4001', port: 4321, starterInstallId: 'main-a' },
      { isProcessLive, now: FIXED_NOW },
    );
    expect(superseded.outcome).toBe('lost-claim');
    if (superseded.outcome === 'lost-claim') {
      expect(superseded.liveOwner?.pid).toBe(4099);
    }

    // Claim again (once 4099 is dead), then pause before markHostServerRunning.
    const only4002 = (entry: { pid: number; startToken?: string | undefined }) => entry.pid === 4002;
    claimHostServerStart(
      home,
      { pid: 4002, startToken: 'tok-4002', version: '0.19.0', starterInstallId: 'main-a' },
      { isProcessLive: only4002, now: FIXED_NOW },
    );
    pauseAndReadHostServerClaim(home, 'main-a', { isProcessLive: only4002, now: FIXED_NOW });
    const paused = markHostServerRunning(
      home,
      { pid: 4002, startToken: 'tok-4002', port: 4321, starterInstallId: 'main-a' },
      { isProcessLive: only4002, now: FIXED_NOW },
    );
    expect(paused).toEqual({ outcome: 'paused', starterInstallId: 'main-a' });
  });

  it('refuses an unreadable or corrupt host-server.db with its path and never deletes it', () => {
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
      let thrown: unknown;
      try {
        run();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(HostServerStoreError);
      const err = thrown as HostServerStoreError;
      expect(err.code).toBe('unreadable');
      expect(err.dbPath).toBe(dbPath);
      expect(err.message).toContain(dbPath);
    }

    expect(existsSync(dbPath)).toBe(true);
    expect(readFileSync(dbPath).equals(garbage)).toBe(true);
  });

  it('refuses a SQLite database with unexpected tables without modifying it', () => {
    const dbPath = hostServerDbPath(home);
    mkdirSync(home.state, { recursive: true });
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
    db.close();

    expect(() => readHostServerState(home, 'main-a')).toThrow(HostServerStoreError);
    expect(() =>
      claimHostServerStart(home, { pid: 6001, startToken: 'tok', version: '0.19.0', starterInstallId: 'main-a' }),
    ).toThrow(HostServerStoreError);
  });
});
