import { hostFeed, sample } from './admission.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceSemaphore, type SemaphoreParticipant } from './semaphore.ts';

/** Unit surface of the shared workspace semaphore (spec 2026-07-20, step 2.5).
 *  The cross-manager scheduling behavior (cap across projects, the #347
 *  waiting-resume exemption, refresh-without-restart) lives in
 *  src/workflows/workspace-semaphore.test.ts against real RunManagers. */
describe('WorkspaceSemaphore', () => {
  const participant = (
    busy: number,
    queuedAt: number | null = null,
  ): SemaphoreParticipant & { pumped: number[] } => {
    const p = {
      pumped: [] as number[],
      busySlots: () => busy,
      oldestQueuedAt: () => queuedAt,
      pump: () => {
        p.pumped.push(Date.now());
      },
    };
    return p;
  };

  it('defaults to the workspace schema defaults before any refresh', () => {
    const sem = new WorkspaceSemaphore({ home: testHome() });
    expect(sem.maxParallel()).toBe(2);
    expect(sem.memoryLimitMb()).toBeNull();
    expect(sem.monitoringWakeIntervalMinutes()).toBe(5); // #810 — monitoring must self-resume
    expect(sem.busy()).toBe(0);
  });

  /** #810 — the getter used to be `?? null`. Flipping the default to 5 made that a trap:
   *  `null ?? 5` is 5, which would have silently overridden every operator who chose
   *  "Park until resumed". Absent and null must therefore answer differently. */
  describe('monitoringWakeIntervalMinutes: absent vs. explicit null (#810)', () => {
    it('falls back to the shipped default only when the key is ABSENT', () => {
      const sem = new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 2, monitoringWakeIntervalMinutes: undefined } });
      expect(sem.monitoringWakeIntervalMinutes()).toBe(5);
    });

    it('preserves an explicit null (park until resumed)', () => {
      const sem = new WorkspaceSemaphore({ home: testHome(), initial: { monitoringWakeIntervalMinutes: null } });
      expect(sem.monitoringWakeIntervalMinutes()).toBeNull();
    });

    it('preserves an explicit cadence', () => {
      const sem = new WorkspaceSemaphore({ home: testHome(), initial: { monitoringWakeIntervalMinutes: 12 } });
      expect(sem.monitoringWakeIntervalMinutes()).toBe(12);
    });

    it('a refresh that reports null parks, and one that reports a number re-arms', async () => {
      let wake: number | null = null;
      const sem = new WorkspaceSemaphore({ home: testHome(),
        load: () => Promise.resolve({ maxParallel: 2, memoryLimitMb: null, monitoringWakeIntervalMinutes: wake }),
      });
      await sem.refresh();
      expect(sem.monitoringWakeIntervalMinutes()).toBeNull();
      wake = 9;
      await sem.refresh();
      expect(sem.monitoringWakeIntervalMinutes()).toBe(9);
    });
  });

  it('honors an initial override (test seam)', () => {
    const sem = new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 5, memoryLimitMb: 512 } });
    expect(sem.maxParallel()).toBe(5);
    expect(sem.memoryLimitMb()).toBe(512);
  });

  it('accountHolds() unions every participant by kind, and is empty for stubs that hold none', () => {
    // A usage limit closes an ACCOUNT, and one account can drive tasks in several projects, so
    // the hold spans managers the way the parallel cap does (spec
    // 2026-08-03-auto-resume-after-usage-limit). The two kinds bind different work, so they are
    // aggregated separately. `accountHolds` is optional on the participant, so a stub that
    // predates it — like the ones above — simply holds nothing.
    const sem = new WorkspaceSemaphore({ home: testHome() });
    expect(sem.accountHolds().deadline.size + sem.accountHolds().inFlight.size).toBe(0);

    sem.register(participant(0));
    const offA = sem.register({
      ...participant(0),
      accountHolds: () => ({ deadline: new Set(['claude:default']), inFlight: new Set<string>() }),
    });
    sem.register({
      ...participant(0),
      accountHolds: () => ({
        deadline: new Set(['codex:work']),
        inFlight: new Set(['claude:second']),
      }),
    });
    expect([...sem.accountHolds().deadline].sort()).toEqual(['claude:default', 'codex:work'])
    expect([...sem.accountHolds().inFlight]).toEqual(['claude:second'])

    // A torn-down project stops holding the workspace's queue with it.
    offA()
    expect([...sem.accountHolds().deadline]).toEqual(['codex:work'])
  })


  it('busy() sums every registered participant; unregister stops counting', () => {
    const sem = new WorkspaceSemaphore({ home: testHome() });
    const a = participant(2);
    const b = participant(1);
    const offA = sem.register(a);
    sem.register(b);
    expect(sem.busy()).toBe(3);
    offA();
    expect(sem.busy()).toBe(1);
  });

  it('refresh() swaps the cached limits and pumps every participant', async () => {
    let limits = { maxParallel: 1, memoryLimitMb: null as number | null };
    const sem = new WorkspaceSemaphore({ home: testHome(), load: () => Promise.resolve({ ...limits }) });
    const a = participant(0);
    sem.register(a);
    limits = { maxParallel: 7, memoryLimitMb: 1024 };
    await sem.refresh();
    expect(sem.maxParallel()).toBe(7);
    expect(sem.memoryLimitMb()).toBe(1024);
    expect(a.pumped.length).toBe(1);
  });

  it('release() pumps EVERY participant, not just the one that freed the slot', async () => {
    const sem = new WorkspaceSemaphore({ home: testHome() });
    const a = participant(1);
    const b = participant(0, 1000);
    sem.register(a);
    sem.register(b);
    await sem.release();
    expect(a.pumped.length).toBe(1);
    expect(b.pumped.length).toBe(1); // the whole point: B's queue hears about A's freed slot
  });

  it('release() pumps the longest-waiting queue first; empty queues go last', async () => {
    const order: string[] = [];
    const named = (name: string, queuedAt: number | null): SemaphoreParticipant => ({
      busySlots: () => 0,
      oldestQueuedAt: () => queuedAt,
      pump: () => {
        order.push(name);
      },
    });
    const sem = new WorkspaceSemaphore({ home: testHome() });
    sem.register(named('idle', null));
    sem.register(named('newer', 2000));
    sem.register(named('older', 1000));
    await sem.release();
    expect(order).toEqual(['older', 'newer', 'idle']);
  });

  it('release() pumps a project holding a wake before an older unstarted queue (hearsay-tools/cezarion#1236)', async () => {
    // Wakes of started runs go ahead of runs that have not started, across projects too: the
    // oldest wake first, then the unstarted queues by age, empty queues last.
    const order: string[] = [];
    const named = (name: string, queuedAt: number | null, wakeAt?: number | null): SemaphoreParticipant => ({
      busySlots: () => 0,
      oldestQueuedAt: () => queuedAt,
      ...(wakeAt === undefined ? {} : { oldestWakeAt: () => wakeAt }),
      pump: () => {
        order.push(name);
      },
    });
    const sem = new WorkspaceSemaphore({ home: testHome() });
    sem.register(named('idle', null));
    sem.register(named('unstarted', 1));
    sem.register(named('late-wake', 5, 9));
    sem.register(named('early-wake', 7, 8));
    sem.register(named('no-wake', 3, null));
    await sem.release();
    expect(order).toEqual(['early-wake', 'late-wake', 'unstarted', 'no-wake', 'idle']);
  });

  it('a release landing mid-sweep re-runs the sweep instead of being dropped', async () => {
    const sem = new WorkspaceSemaphore({ home: testHome() });
    let reentered = false;
    const a: SemaphoreParticipant & { pumped: number } = {
      pumped: 0,
      busySlots: () => 0,
      oldestQueuedAt: () => null,
      pump: async () => {
        a.pumped += 1;
        if (!reentered) {
          reentered = true;
          await sem.release(); // a run settles while the sweep is in flight
        }
      },
    };
    sem.register(a);
    await sem.release();
    expect(a.pumped).toBe(2); // the nested release replayed the sweep
  });

  it('projectMaxParallel returns the per-project value when set, else the workspace cap', async () => {
    // Key by realpath'd temp dirs so normalizeRootSync resolves them identically.
    const dirs = mkdtempSync(join(tmpdir(), 'cez-sema-'));
    const capped = join(dirs, 'capped');
    const open = join(dirs, 'open');
    mkdirSync(capped, { recursive: true });
    mkdirSync(open, { recursive: true });
    try {
      let projectLimits = new Map<string, number>([[realpathSync(capped), 1]]);
      const sem = new WorkspaceSemaphore({ home: testHome(),
        load: () => Promise.resolve({ maxParallel: 4, memoryLimitMb: null, projectLimits }),
      });
      await sem.refresh();
      // The registered project uses its own cap...
      expect(sem.projectMaxParallel(capped)).toBe(1);
      // ...a registered-but-unset project and an unknown root inherit the workspace cap.
      expect(sem.projectMaxParallel(open)).toBe(4);
      expect(sem.projectMaxParallel(join(dirs, 'never-registered'))).toBe(4);
      // A refresh that changes the value is reflected immediately.
      projectLimits = new Map<string, number>([[realpathSync(capped), 3]]);
      await sem.refresh();
      expect(sem.projectMaxParallel(capped)).toBe(3);
    } finally {
      rmSync(dirs, { recursive: true, force: true });
    }
  });

  it('projectMaxParallel inherits the workspace cap when no projectLimits map is provided', () => {
    // An older load stub (resource slice only) → every root inherits.
    const sem = new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 6 } });
    expect(sem.projectMaxParallel('/tmp/whatever')).toBe(6);
  });

  it('projectMaxParallel resolves a manager keyed by a symlinked root to the registry entry (spec Q7)', async () => {
    // The spec's normalization guard: the registry stores the realpath'd root,
    // but a manager may hold a *symlinked* spelling of the same directory. The
    // lookup must realpath both, or the override silently falls back to the
    // workspace cap. A real symlink is the only way to prove normalizeRootSync
    // actually canonicalizes — an all-`/tmp` test passes even as a no-op.
    const dirs = realpathSync(mkdtempSync(join(tmpdir(), 'cez-sema-link-')));
    const real = join(dirs, 'real-root');
    const link = join(dirs, 'link-root'); // a symlink pointing at real-root
    mkdirSync(real, { recursive: true });
    symlinkSync(real, link);
    try {
      // Registry keys by the realpath'd root (what registerProject stores)…
      const sem = new WorkspaceSemaphore({ home: testHome(),
        load: () => Promise.resolve({ maxParallel: 4, memoryLimitMb: null, projectLimits: new Map([[real, 1]]) }),
      });
      await sem.refresh();
      // …and a manager holding the symlinked spelling still resolves the cap.
      expect(link).not.toBe(real); // guard: the two spellings really differ
      expect(realpathSync(link)).toBe(real); // guard: the symlink resolves to it
      expect(sem.projectMaxParallel(link)).toBe(1);
      expect(sem.projectMaxParallel(real)).toBe(1);
    } finally {
      rmSync(dirs, { recursive: true, force: true });
    }
  });

  it('a failed load keeps the last good cache (never degrades to defaults) without pumping', async () => {
    let fail = false;
    const sem = new WorkspaceSemaphore({ home: testHome(),
      load: () =>
        fail
          ? Promise.reject(new Error('unreadable'))
          : Promise.resolve({ maxParallel: 9, memoryLimitMb: 256 }),
    });
    const a = participant(0);
    sem.register(a);
    await sem.refresh();
    expect(sem.maxParallel()).toBe(9);
    fail = true;
    await sem.refresh();
    expect(sem.maxParallel()).toBe(9); // last good snapshot survives
    expect(sem.memoryLimitMb()).toBe(256);
    expect(a.pumped.length).toBe(1);
  });
});

describe('host admission', () => {
  it('wakes paced starts immediately when a stale reading restores count-only admission', async () => {
    const host = hostFeed(sample(.95, .4));
    const sem = new WorkspaceSemaphore({ home: testHome(), host, initial: { loadAware: true } });
    let pumps = 0;
    sem.register({ busySlots: () => 0, oldestQueuedAt: () => 1, hasQueuedStart: () => true,
      pump: () => { pumps++; } });
    host.repeat(sample(.65, .7), 20);
    await Promise.resolve(); // Let release finish the single participant's pump.
    expect(pumps).toBe(1);
    sem.claimStart();
    expect(sem.startDelayed()).toBe(true);
    host.publish(sample(.65, .7, 6000));
    expect(sem.startDelayed()).toBe(false);
    expect(pumps).toBe(2);
  });

  it('previews only the current sample before subscription and retains no hold after stale data', () => {
    const host = hostFeed(sample(.95, .4, 5999));
    const sem = new WorkspaceSemaphore({ home: testHome(), host, initial: { loadAware: true } });
    expect(sem.resourceStatus()).toEqual({ state: 'held', reason: 'host-cpu', cpuPct: 95, memoryPct: 40, freshForMs: 1 });
    host.publish(sample(.75, .4));
    expect(sem.admission().mode).toBe('load-aware-normal');
    host.publish(sample(.9, .4));
    sem.admission();
    host.publish(sample(.3, .4, 6000));
    expect(sem.resourceStatus()).toEqual({ state: 'unavailable' });
    host.publish(sample(.5, .75));
    expect(sem.resourceStatus()).toMatchObject({ state: 'normal' });
    expect(host.listeners.size).toBe(0);
  });

  it('subscribes only on demand and releases on both lows, invalid data or disable', async () => {
    const host = hostFeed(sample(.85, .85));
    let loadAware = false;
    let fail = false;
    const sem = new WorkspaceSemaphore({ home: testHome(), host, load: async () => {
      if (fail) throw new Error('unreadable');
      return { maxParallel: 2, memoryLimitMb: null, loadAware };
    } });
    let pumps = 0;
    const off = sem.register({ busySlots: () => 0, oldestQueuedAt: () => null, pump: () => { pumps++; } });
    expect(host.listeners.size).toBe(0);
    expect(sem.admission().mode).toBe('disabled');
    loadAware = true;
    await sem.refresh();
    expect(host.listeners.size).toBe(1);
    expect(sem.admission()).toEqual({ mode: 'load-aware-held', reason: 'host-cpu', cpu: .85, memory: .85 });
    host.repeat(sample(.65, .71), 15);
    fail = true;
    await sem.refresh();
    expect(sem.admission().reason).toBe('host-memory');
    expect(pumps).toBe(1);
    host.publish(sample(.66, .7));
    expect(sem.admission().reason).toBe('host-cpu');
    host.repeat(sample(.65, .7), 20);
    expect(pumps).toBe(2);
    expect(sem.admission().mode).toBe('load-aware-normal');
    host.publish(sample(.7, .75));
    expect(sem.admission().reason).toBeUndefined();
    host.repeat(sample(.5, .85), 5);
    expect(sem.admission().reason).toBe('host-memory');
    fail = false;
    loadAware = false;
    await sem.refresh();
    expect(sem.admission().mode).toBe('disabled');
    expect(host.listeners.size).toBe(0);
    off();
  });

  it('falls back on partial, invalid, unknown, negative-age and expired samples, and rebuilds without a hold', () => {
    const host = hostFeed(sample(1, .2));
    const create = () => new WorkspaceSemaphore({ home: testHome(), host, initial: { loadAware: true } });
    const sem = create();
    const off = sem.register({ busySlots: () => 1, oldestQueuedAt: () => null, pump: () => {} });
    const missing = { kind: 'unavailable', reason: 'read failed' } as const;
    for (const invalid of [
      { ...sample(1, .94), availability: 'partial' as const, cpu: missing },
      { ...sample(1, 1), availability: 'partial' as const, memory: missing },
      { ...sample(1, 1), availability: 'unknown' as const, ageMs: null, sampledAtMs: null },
      { ...sample(1, 1), availability: 'stale' as const }, sample(1, 1, -1), sample(1, 1, 6000),
      sample(NaN, .94), sample(1, Infinity),
    ]) {
      host.publish(sample(1, 1, 5999));
      expect(sem.admission().mode).toBe('load-aware-held');
      host.publish(invalid);
      expect(sem.admission()).toEqual({ mode: 'count-only' });
    }
    host.publish(sample(1, .2));
    host.publish(sample(.75, .2));
    expect(sem.admission().reason).toBe('host-cpu');
    off();
    expect(host.listeners.size).toBe(0);
    const restarted = create();
    expect(restarted.busy()).toBe(0);
    expect(restarted.admission().mode).toBe('load-aware-normal');
  });

  it('releases remaining managers once when a busy manager unregisters', async () => {
    const sem = new WorkspaceSemaphore({ home: testHome(), initial: { maxParallel: 1 } });
    const off = sem.register({ busySlots: () => 1, oldestQueuedAt: () => null, pump: () => {} });
    const counts: number[] = [];
    sem.register({ busySlots: () => 0, oldestQueuedAt: () => 0, pump: () => { counts.push(sem.busy()); } });
    using release = vi.spyOn(sem, 'release');
    off();
    off();
    // A second release during the first sweep would replay it after the first pump.
    await release.mock.results[0]!.value;
    expect(counts).toEqual([0]);
  });

  it('uses configured highs and lows and honors count and project limits before pressure', () => {
    const host = hostFeed(sample(.6, .2));
    const sem = new WorkspaceSemaphore({ home: testHome(), host, initial: {
      loadAware: true, cpuWatermarks: { high: .6, low: .3 }, memoryWatermarks: { high: .5, low: .4 },
    } });
    const off = sem.register({ busySlots: () => 2, oldestQueuedAt: () => null, pump: () => {} });
    expect(sem.capacityReason(1, 1)).toBe('count-cap');
    off();
    sem.register({ busySlots: () => 0, oldestQueuedAt: () => null, pump() {} });
    expect(sem.capacityReason(1, 1)).toBe('project-cap');
    expect(sem.capacityReason(0, 1)).toBe('host-cpu');
    host.publish(sample(.31, .4));
    expect(sem.capacityReason(0, 1)).toBe('host-cpu');
    host.repeat(sample(.3, .4), 20);
    expect(sem.capacityReason(0, 1)).toBeUndefined();
    host.repeat(sample(.2, .5), 5);
    expect(sem.capacityReason(0, 1)).toBe('host-memory');
  });
});

it('prepares again before a fresh claim when a wake arrives in an already prepared manager', async () => {
  const sem = new WorkspaceSemaphore({ home: testHome() });
  const started: string[] = [];
  let wake = false;
  let resume!: () => void;
  let entered!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const preparing = new Promise<void>(resolve => { entered = resolve; });
  sem.register({ busySlots: () => 0, oldestQueuedAt: () => null, pump: async () => {
    if (!wake) return;
    return () => wake ? { at: 1, order: 2, wake: true, claim() { wake = false; started.push('wake'); } } : undefined;
  } });
  sem.register({ busySlots: () => 0, oldestQueuedAt: () => null, pump: async () => {
    entered();
    await gate;
    return () => started.includes('fresh') ? undefined : { at: 1, order: 1, wake: false, claim() { started.push('fresh'); } };
  } });
  const release = sem.release();
  await preparing;
  wake = true;
  await sem.release();
  resume();
  await release;
  expect(started).toEqual(['wake', 'fresh']);
});

it('still claims another project after a rejected preparation', async () => {
  const sem = new WorkspaceSemaphore({ home: testHome() });
  let started = false;
  sem.register({ busySlots: () => 0, oldestQueuedAt: () => 0, pump: async () => { throw new Error('offline'); } });
  sem.register({ busySlots: () => 0, oldestQueuedAt: () => 1, pump: async () => () => started ? undefined : {
    at: 1, order: 1, wake: false, claim() { started = true; },
  } });
  await sem.release();
  expect(started).toBe(true);
});

it('takes tied wakes before fresh entries and preserves workspace FIFO within each class', async () => {
  const sem = new WorkspaceSemaphore({ home: testHome() });
  const claimed: string[] = [];
  function manager() {
    const entries: Array<{ order: number; wake: boolean; name: string }> = [];
    sem.register({ busySlots: () => 0, oldestQueuedAt: () => 10, pump: async () => () => {
      const head = entries.find(entry => entry.wake) ?? entries[0];
      if (!head) return;
      return { ...head, at: 10, claim() { entries.splice(entries.indexOf(head), 1); claimed.push(head.name); } };
    } });
    return (name: string, wake = false) => entries.push({ name, wake, order: sem.nextArrival() });
  }
  const a = manager();
  const b = manager();
  a('first'); b('second'); b('wake1', true); a('last'); a('wake2', true);
  await sem.release();
  expect(claimed).toEqual(['wake1', 'wake2', 'first', 'second', 'last']);
});
