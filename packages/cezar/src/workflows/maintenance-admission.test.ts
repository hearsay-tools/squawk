import { proveCrossing } from '../core/maintenance-admission.testkit.ts';
import { RunStore } from '../runs/store.ts';
import { renameSync } from 'node:fs';
import { createFixtureManager } from './fixture-manager.testkit.ts';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import '../runners/claude/claude-runner.testkit.ts';
import { testHome } from '../home/test-home.testkit.ts';
import { readPersistedRuns } from '../runs/run-store.testkit.ts';
import { encodeRunRow } from '../runs/run-row.ts';
import { closeMaintenance, MaintenanceStateUnavailable, reopenMaintenance, maintenanceAttempt, readBlockers } from '../core/maintenance-admission.ts';
import { runnerHook, setupMonitoringFixture, waitForProduct } from './run-fixture.testkit.ts';
import { useBoundaryRunner } from './boundary-runner.testkit.ts';
import * as sessionEvents from './run/session-events.ts';
import * as usageAccounting from './run/usage-accounting.ts';
sealTestRunners();
const f = setupMonitoringFixture({ initial: { maxParallel: 1 } });
const { sessions } = useBoundaryRunner([]);
beforeEach(() => { sessions.length = 0; });
afterEach(() => {
  vi.restoreAllMocks();
  const gate = maintenanceAttempt(testHome());
  if (gate) reopenMaintenance(testHome(), gate);
});
const start = () => f.manager.startRun(f.SINGLE_STEP, { task: 'hello', runner: 'claude', worktree: false });
const close = () => closeMaintenance(testHome(), 4101, 'test');
const saved = (id: string) => readPersistedRuns(join(f.repoRoot, '.ai/squawk')).find(row => row.id === id);
const database = () => f.store.persistence.artifactSource().db!;
const blockers = () => readBlockers(testHome(), maintenanceAttempt(testHome())!, { complete: true, stores: [f.store] });

it('separates pre-close work from durable arrivals and leaves cancelled entries cancelled on drain', async () => {
  const older = start();
  const gate = close();
  const cancelled = start();
  const next = start();
  expect(saved(next.id)).toMatchObject({ status: RUN_STATUS.queued, task: 'hello', workflowDef: f.SINGLE_STEP });
  const admitted = f.store.maintenance.admissionOrder(next.id);
  expect(admitted).toMatchObject({ boundary: gate.token, priorLive: false });
  expect(f.store.maintenance.records().find(row => row.id === next.id)?.admission).toEqual(admitted);
  await f.semaphore.release();
  expect(blockers().map(b => b.id)).toEqual([older.id]);
  expect(f.manager.cancel(cancelled.id)).toBe(true);
  expect(sessions).toHaveLength(0);
  reopenMaintenance(testHome(), gate);
  await waitForProduct(f.manager, f.store, () => sessions.length === 1);
  expect(f.manager.isActive(older.id)).toBe(true);
  sessions[0]!.end();
  await waitForProduct(f.manager, f.store, () => sessions.length === 2);
  expect(f.manager.isActive(next.id)).toBe(true);
  sessions[1]!.end();
  await waitForProduct(f.manager, f.store, () => !f.manager.isActive(next.id));
  await waitForProduct(f.manager, f.store, () => f.store.getRun(cancelled.id)?.status === RUN_STATUS.cancelled);
});

it('forces human Continue through its durable queue checkpoint without converting it to an automatic wake', async () => {
  const run = start();
  await waitForProduct(f.manager, f.store, () => sessions.length === 1);
  sessions[0]!.end();
  await waitForProduct(f.manager, f.store, () => !f.manager.isActive(run.id));
  const gate = close();
  const before = f.store.maintenance.admissionOrder(run.id)!;
  const commits: Array<{ admission: ReturnType<typeof f.store.maintenance.admissionOrder>; revision: number | undefined; status: string | undefined; input?: string }> = [];
  const db = database();
  const transaction = db.transaction.bind(db);
  vi.spyOn(db, 'transaction').mockImplementation(changes => {
    const result = transaction(changes);
    if (changes.upserts.some(row => row.id === run.id)) {
      const row = db.get(run.id);
      commits.push({ admission: f.store.maintenance.admissionOrder(run.id), revision: row?.revision, status: row?.status, input: saved(run.id)?.continuationMessage?.text });
    }
    return result;
  });
  expect(f.manager.continueRun(run.id, { text: 'keep me' })).toEqual({ ok: true });
  const queued = commits.filter(commit => commit.status === RUN_STATUS.queued);
  const accepted = queued[0];
  expect(accepted?.input).toBe('keep me');
  expect(accepted?.admission?.boundary).toBe(gate.token);
  expect(accepted?.admission).toMatchObject({ boundary: gate.token, priorLive: false, rowRevision: accepted?.revision });
  expect(commits.slice(0, commits.indexOf(accepted!)).every(commit => commit.admission?.boundary !== gate.token)).toBe(true);
  expect(saved(run.id)).toMatchObject({ status: RUN_STATUS.queued, continuationMessage: { text: 'keep me', origin: 'human' } });
  const after = f.store.maintenance.admissionOrder(run.id)!;
  expect(after.acceptance).not.toBe(before.acceptance);
  expect(after.sequence).toBeGreaterThan(before.sequence);
  expect(after.boundary).toBe(gate.token);
  expect(after.rowRevision).toBe(database().get(run.id)?.revision);
  expect(saved(run.id)?.status).toBe(RUN_STATUS.queued);
  expect(f.store.maintenance.records().find(row => row.id === run.id)?.admission).toEqual(after);
  expect(blockers()).toEqual([]);
  reopenMaintenance(testHome(), gate);
  await waitForProduct(f.manager, f.store, () => sessions.length === 2);
  sessions[1]!.end();
});

it('rejects a bound Continue arrival when the row move throws before acceptance', async () => {
  const run = start();
  await waitForProduct(f.manager, f.store, () => sessions.length === 1);
  sessions[0]!.end();
  await waitForProduct(f.manager, f.store, () => !f.manager.isActive(run.id));
  const gate = close();
  const before = f.store.maintenance.admissionOrder(run.id)!;
  const move = vi.spyOn(f.store, 'move').mockImplementationOnce(() => { throw new Error('row move failed'); });

  expect(() => f.manager.continueRun(run.id, { text: 'continue' })).toThrow('row move failed');
  move.mockRestore();
  const afterFailure = f.store.maintenance.admissionOrder(run.id);
  expect(afterFailure).toMatchObject({ acceptance: before.acceptance, sequence: before.sequence, priorLive: before.priorLive });
  expect(afterFailure?.boundary).toBe(before.boundary);
  expect(afterFailure?.rowRevision).toBe(database().get(run.id)?.revision);

  f.store.updateRun(run.id, { title: 'unrelated same-id flush' });
  f.store.persistence.flush();
  const afterFlush = f.store.maintenance.admissionOrder(run.id);
  expect(afterFlush).toMatchObject({ acceptance: before.acceptance, sequence: before.sequence, priorLive: before.priorLive });
  expect(afterFlush?.boundary).toBe(before.boundary);
  expect(afterFlush?.boundary).not.toBe(gate.token);
  expect(afterFlush?.rowRevision).toBe(database().get(run.id)?.revision);
  expect(saved(run.id)?.status).toBe(RUN_STATUS.done);
  reopenMaintenance(testHome(), gate);
});

it('preserves order on an exact retry and rolls back a changed boundary or prior cohort', () => {
  const gate = close();
  const run = start();
  const original = f.store.maintenance.admissionOrder(run.id)!;
  const retry = { id: run.id, acceptance: original.acceptance, boundary: gate.token, priorLive: false };
  const save = (admission: typeof retry) => f.store.persistence.commitIndex(new Map([[run.id, run]]), undefined, { admission });
  save(retry);
  const revision = database().get(run.id)!.revision;
  expect(revision).toBeGreaterThan(original.rowRevision);
  expect(f.store.maintenance.admissionOrder(run.id)).toEqual({ ...original, rowRevision: revision });
  expect(() => save({ ...retry, boundary: 'another' })).toThrow(/conflicting admission retry/i);
  expect(() => save({ ...retry, priorLive: true })).toThrow(/conflicting admission retry/i);
  expect(database().get(run.id)?.revision).toBe(revision);
  expect(f.store.maintenance.admissionOrder(run.id)).toEqual({ ...original, rowRevision: revision });
  expect(f.store.maintenance.admissionOrder(start().id)?.sequence).toBe(original.sequence + 1);
});

it('rejects a stale admission retry after a newer same-run generation commits', () => {
  const gate = close();
  const run = start();
  const first = f.store.maintenance.admissionOrder(run.id)!;
  const stale = f.store.persistence.bindAdmission({ id: run.id, acceptance: 'stale-retry', boundary: gate.token, priorLive: false });
  const newer = f.store.persistence.bindAdmission({ id: run.id, acceptance: 'new-generation', boundary: gate.token, priorLive: false });
  f.store.persistence.commitIndex(new Map([[run.id, run]]), undefined, { admission: newer });
  const committed = f.store.maintenance.admissionOrder(run.id);
  expect(committed).toMatchObject({ acceptance: 'new-generation', rowRevision: database().get(run.id)?.revision });
  expect(() => f.store.persistence.commitIndex(new Map([[run.id, run]]), undefined, { admission: stale })).toThrow(/superseded/);
  expect(f.store.maintenance.admissionOrder(run.id)?.sequence).toBeGreaterThan(first.sequence);
  reopenMaintenance(testHome(), gate);
});

it('does not replace a newer pending admission with a stale checkpoint for the same row', () => {
  const gate = close();
  const run = start();
  const current = f.store.maintenance.admissionOrder(run.id)!;
  const stale = f.store.persistence.bindAdmission({ id: run.id, acceptance: 'stale-pending', boundary: gate.token, priorLive: false });
  f.store.persistence.bindAdmission({ id: run.id, acceptance: 'newer-pending', boundary: gate.token, priorLive: false });
  const revision = database().get(run.id)?.revision;
  expect(() => f.store.persistence.commitIndex(new Map([[run.id, run]]), undefined, { admission: stale })).toThrow(/superseded/);
  expect(database().get(run.id)?.revision).toBe(revision);
  expect(f.store.maintenance.admissionOrder(run.id)).toEqual(current);
  reopenMaintenance(testHome(), gate);
});

it('fails closed when an older writer changes a marked row without advancing its witness', () => {
  close();
  const run = start();
  const marked = f.store.maintenance.admissionOrder(run.id)!;
  const before = database().get(run.id)!;
  database().transaction({ upserts: [encodeRunRow(run)], deletes: [] });
  expect(database().get(run.id)?.revision).toBeGreaterThan(before.revision);
  expect(() => f.store.maintenance.admissionOrder(run.id)).toThrow(/stale run admission metadata/i);
  expect(marked.rowRevision).toBe(before.revision);
});

it('returns the typed maintenance refusal when Continue confirmation fails after its arrival starts', async () => {
  const run = start();
  await waitForProduct(f.manager, f.store, () => sessions.length === 1);
  sessions[0]!.end();
  await waitForProduct(f.manager, f.store, () => !f.manager.isActive(run.id));
  const unavailable = new MaintenanceStateUnavailable(new Error('maintenance read failed'));
  vi.spyOn(f.store.maintenance, 'confirm').mockImplementationOnce(() => { throw unavailable; });

  expect(f.manager.continueRun(run.id, { text: 'continue' })).toEqual({ ok: false, error: unavailable.message });
  const before = f.store.maintenance.admissionOrder(run.id)!;
  f.store.updateRun(run.id, { title: 'unrelated write after refused Continue' });
  f.store.persistence.flush();
  const after = f.store.maintenance.admissionOrder(run.id)!;
  expect(after).toMatchObject({ acceptance: before.acceptance, sequence: before.sequence,
    priorLive: before.priorLive, rowRevision: database().get(run.id)?.revision });
  expect(after.boundary).toBe(before.boundary);
  const gate = close();
  expect(blockers()).toEqual([]);
  reopenMaintenance(testHome(), gate);
});

it('discards a failed owned spawn binding before an unrelated same-run flush', () => {
  const run = start();
  const before = f.store.maintenance.admissionOrder(run.id)!;
  const arrival = f.store.maintenance.begin();
  arrival.bind(run.id);
  arrival.reject(run.id);
  arrival.release();

  f.store.updateRun(run.id, { title: 'unrelated flush after refused owned spawn' });
  f.store.persistence.flush();
  const after = f.store.maintenance.admissionOrder(run.id);
  expect(after).toMatchObject({ acceptance: before.acceptance, sequence: before.sequence, priorLive: before.priorLive });
  expect(after?.boundary).toBe(before.boundary);
  expect(after?.rowRevision).toBe(database().get(run.id)?.revision);
});

it('defers recovery before mutation when singleton admission metadata is unreadable', async () => {
  const gate = close();
  const run = start();
  const before = database().get(run.id)!;
  const read = vi.spyOn(f.store.persistence, 'admissionOrder').mockImplementation(() => { throw new Error('invalid admission metadata'); });
  await f.semaphore.release();
  f.manager.dispose();
  const recovered = createFixtureManager(f.store, f.repoRoot, { semaphore: f.semaphore });
  onTestFinished(() => recovered.dispose());
  try {
    await recovered.recover();
    expect(database().get(run.id)).toEqual(before);
    expect(recovered.isActive(run.id)).toBe(false);
    expect(sessions).toHaveLength(0);
  } finally { read.mockRestore(); }
  reopenMaintenance(testHome(), gate);
  await waitForProduct(recovered, f.store, () => sessions.length === 1);
  sessions[0]!.end();
  await waitForProduct(recovered, f.store, () => !recovered.isActive(run.id));
});

it('defers recovery before mutation when the initialized gate database is missing', async () => {
  const gate = close();
  const run = start();
  const before = database().get(run.id)!;
  const path = join(testHome().state, '.maintenance', 'gate.db');
  await f.semaphore.release();
  f.manager.dispose();
  const recovered = createFixtureManager(f.store, f.repoRoot, { semaphore: f.semaphore });
  onTestFinished(() => recovered.dispose());
  renameSync(path, `${path}.unavailable`);
  try {
    await recovered.recover();
    expect(database().get(run.id)).toEqual(before);
    expect(recovered.isActive(run.id)).toBe(false);
    expect(sessions).toHaveLength(0);
  } finally { renameSync(`${path}.unavailable`, path); }
  reopenMaintenance(testHome(), gate);
  await waitForProduct(recovered, f.store, () => sessions.length === 1);
  sessions[0]!.end();
  await waitForProduct(recovered, f.store, () => !recovered.isActive(run.id));
});

it('refuses closure during launch provisioning even after the queue releases its entry', async () => {
  const preamble = sessionEvents.launchPreamble;
  const closed = vi.fn(close);
  vi.spyOn(sessionEvents, 'launchPreamble').mockImplementation((...args) => {
    proveCrossing(testHome());
    expect(closed).toThrow(/task activity/);
    return preamble(...args);
  });
  start();
  await waitForProduct(f.manager, f.store, () => sessions.length === 1);
  expect(closed).toHaveBeenCalledOnce();
  sessions[0]!.end();
});

it('refuses incomplete inventory and an uncommitted queue checkpoint', async () => {
  const gate = close();
  expect(() => readBlockers(testHome(), gate, { complete: false, stores: [] })).toThrow();
  vi.spyOn(f.store.persistence, 'commitIndex').mockImplementation(() => { throw new Error('disk full'); });
  expect(start).toThrow(/disk full/);
  expect(blockers).toThrow();
  vi.restoreAllMocks();
  f.store.maintenance.confirm(f.store.queries.listRuns()[0]!.id);
  const id = f.store.queries.listRuns()[0]!.id;
  expect(f.store.maintenance.admissionOrder(id)?.rowRevision).toBe(database().get(id)?.revision);
  expect(saved(id)).toBeDefined();
  await f.semaphore.release();
  expect(blockers()).toEqual([]);
});

it('keeps acceptance order across repeated recovery, even when the last arrival continues an older ID', async () => {
  const older = start();
  await waitForProduct(f.manager, f.store, () => sessions.length === 1);
  sessions[0]!.end();
  await waitForProduct(f.manager, f.store, () => !f.manager.isActive(older.id));
  const newer = start();
  await waitForProduct(f.manager, f.store, () => sessions.length === 2);
  sessions[1]!.end();
  await waitForProduct(f.manager, f.store, () => !f.manager.isActive(newer.id));
  const gate = close();
  const fresh = start();
  expect(f.manager.continueRun(newer.id, { text: 'first wake' })).toEqual({ ok: true });
  expect(f.manager.continueRun(older.id, { text: 'second wake' })).toEqual({ ok: true });
  await f.semaphore.release();
  f.manager.dispose();
  const interrupted = createFixtureManager(f.store, f.repoRoot, { semaphore: f.semaphore });
  await interrupted.recover();
  await f.semaphore.release();
  interrupted.dispose();
  expect(sessions).toHaveLength(2);
  reopenMaintenance(testHome(), gate);
  const recovered = createFixtureManager(f.store, f.repoRoot, { semaphore: f.semaphore });
  await recovered.recover();
  // The scheduler prioritizes wakes over fresh starts. Within that class preserve FIFO,
  // not original task creation order. isActive includes queued work, so use running here.
  for (const [index, run] of [newer, older, fresh].entries()) {
    await waitForProduct(recovered, f.store, () => sessions.length === index + 3 && f.store.getRun(run.id)?.status === RUN_STATUS.running);
    sessions[index + 2]!.end();
  }
  await waitForProduct(recovered, f.store, () => !recovered.isActive(fresh.id));
  expect(sessions).toHaveLength(5);
});

it('never acknowledges an idempotent retry until the dirty creation is durable', () => {
  close();
  const request = { id: 'admission-request', hash: 'same' };
  const create = () => f.manager.startRunIdempotent(f.SINGLE_STEP, { task: 'hello', runner: 'claude', worktree: false }, request);
  const failing = vi.spyOn(f.store.persistence, 'commitIndex').mockImplementation(() => { throw new Error('disk full'); });
  expect(create).toThrow(/disk full/);
  expect(create).toThrow(/disk full/);
  failing.mockRestore();
  const replay = create();
  if ('conflict' in replay) throw new Error('unexpected conflict');
  expect(replay.created).toBe(false);
  expect(saved(replay.run.id)).toMatchObject({ status: RUN_STATUS.queued });
  expect(blockers()).toEqual([]);
});

it('holds a failed checkpoint across reopen and counts it as prior once durable', async () => {
  const gate = close();
  const failure = vi.spyOn(f.store.persistence, 'commitIndex').mockImplementation(() => { throw new Error('disk full'); });
  expect(start).toThrow(/disk full/);
  const [created] = f.store.queries.listRuns();
  reopenMaintenance(testHome(), gate);
  try { expect(close).toThrow(/task activity/); } finally { failure.mockRestore(); }
  await f.semaphore.release();
  await waitForProduct(f.manager, f.store, () => sessions.length === 1);
  sessions[0]!.end();
  await waitForProduct(f.manager, f.store, () => !f.manager.isActive(created!.id));
  expect(saved(created!.id)).toBeDefined();
});

it('leaves the queue intact on gate read errors and retries without another arrival', async () => {
  const gate = close();
  const run = start();
  const path = join(testHome().state, '.maintenance', 'gate.db');
  renameSync(path, path + '.unavailable');
  try { await f.semaphore.release(); } finally { renameSync(path + '.unavailable', path); }
  expect(sessions).toHaveLength(0);
  reopenMaintenance(testHome(), gate);
  await waitForProduct(f.manager, f.store, () => sessions.length === 1);
  sessions[0]!.end();
  await waitForProduct(f.manager, f.store, () => !f.manager.isActive(run.id));
});

it('reconstructs the cancelled and reaccepted ID behind the next gate’s earlier work from fresh storage', async () => {
  const first = close();
  const cancelled = start();
  expect(f.manager.cancel(cancelled.id)).toBe(true);
  reopenMaintenance(testHome(), first);
  const gate = close();
  const next = start();
  expect(f.manager.continueRun(cancelled.id, { text: 'retry' })).toEqual({ ok: true });
  await f.semaphore.release();
  f.manager.dispose();
  f.store.close();
  const fresh = RunStore.open(join(f.repoRoot, '.ai/squawk'), { keepLive: true });
  const manager = createFixtureManager(fresh, f.repoRoot, { semaphore: f.semaphore });
  await manager.recover();
  await f.semaphore.release();
  expect(sessions).toHaveLength(0);
  reopenMaintenance(testHome(), gate);
  for (const [i, id] of [next.id, cancelled.id].entries()) {
    await waitForProduct(manager, fresh, () => sessions.length === i + 1);
    await waitForProduct(manager, fresh, () => fresh.getRun(id)?.status === RUN_STATUS.running);
    sessions[i]!.end();
  }
  await waitForProduct(manager, fresh, () => !manager.isActive(cancelled.id));
});

it('releases the failed creation ticket when cancellation is durable and nothing remains to pump', async () => {
  const gate = close();
  const failure = vi.spyOn(f.store.persistence, 'commitIndex').mockImplementation(() => { throw new Error('disk full'); });
  expect(start).toThrow(/disk full/);
  const id = f.store.queries.listRuns()[0]!.id;
  expect(saved(id)).toBeUndefined();
  expect(f.store.maintenance.admissionOrder(id)).toBeUndefined();
  failure.mockRestore();
  expect(f.manager.cancel(id)).toBe(true);
  await f.semaphore.release();
  expect(saved(id)?.status).toBe(RUN_STATUS.cancelled);
  try { expect(blockers()).toEqual([]); } finally { f.store.maintenance.confirm(id); }
  reopenMaintenance(testHome(), gate);
  close();
});

it('defers boot recovery and keeps a fresh arrival behind the recovered prior run', async () => {
  const gate = close();
  const prior = start();
  await f.semaphore.release();
  expect(sessions).toHaveLength(0);
  f.manager.dispose();
  const path = join(testHome().state, '.maintenance', 'gate.db');
  renameSync(path, path + '.unavailable');
  const recovered = createFixtureManager(f.store, f.repoRoot, { semaphore: f.semaphore });
  try {
    await expect(recovered.recover()).resolves.toBeUndefined();
    expect(sessions).toHaveLength(0);
    expect(saved(prior.id)?.status).toBe(RUN_STATUS.queued);
  } finally { renameSync(path + '.unavailable', path); }
  reopenMaintenance(testHome(), gate);
  const fresh = recovered.startRun(f.SINGLE_STEP, { task: 'hello fresh', runner: 'claude', worktree: false });
  await f.semaphore.release();
  await waitForProduct(recovered, f.store, () => sessions.length === 1 && f.store.getRun(prior.id)?.status === RUN_STATUS.running);
  sessions[0]!.end();
  await waitForProduct(recovered, f.store, () => sessions.length === 2 && f.store.getRun(fresh.id)?.status === RUN_STATUS.running);
  sessions[1]!.end();
  await waitForProduct(recovered, f.store, () => !recovered.isActive(fresh.id));
});


it('refuses new work with actionable guidance while maintenance state is unavailable', () => {
  const gate = close();
  const path = join(testHome().state, '.maintenance', 'gate.db');
  renameSync(path, path + '.unavailable');
  try {
    expect(start).toThrow(/maintenance state.*unavailable/i);
    expect(f.store.queries.listRuns()).toHaveLength(0);
  } finally { renameSync(path + '.unavailable', path); }
  reopenMaintenance(testHome(), gate);
});

it.each(['bind', 'reserve'])('discards unpublished admission on %s failure, even with other writes pending', phase => {
  const gate = close();
  const other = f.store.createRun({ title: 'other', task: 'other', workflow: 'quick-task', steps: [] });
  const bind = vi.spyOn(f.store.persistence, 'bindAdmission');
  const reserve = vi.spyOn(database(), 'reserveRootCode');
  const fail = () => { throw new Error('unavailable'); };
  if (phase === 'bind') bind.mockImplementationOnce(fail);
  else reserve.mockImplementationOnce(fail);
  expect(start).toThrow(phase === 'bind' ? MaintenanceStateUnavailable : 'unavailable');
  expect(bind).toHaveBeenCalledOnce();
  const failed = bind.mock.calls[0]![0].id;
  expect(reserve).toHaveBeenCalledTimes(phase === 'bind' ? 0 : 1);
  expect([...database().getClaims([failed, other.id]).keys()]).toEqual([other.id]);
  expect(database().squawkCode(failed)).toBeUndefined();
  expect(f.manager.isActive(failed)).toBe(false);
  f.store.persistence.flush();
  const fresh = RunStore.open(join(f.repoRoot, '.ai/squawk'), { keepLive: true });
  try {
    expect(fresh.getRun(other.id)).toBeDefined();
    expect(fresh.getRun(failed)).toBeUndefined();
    expect(fresh.maintenance.admissionOrder(failed)).toBeUndefined();
  } finally { fresh.close(); }
  const retry = start();
  expect(saved(retry.id)?.workflowDef).toEqual(f.SINGLE_STEP);
  expect(blockers().map(row => row.id)).toEqual([other.id]);
  expect(f.manager.cancel(retry.id)).toBe(true);
  reopenMaintenance(testHome(), gate);
});

it('never acknowledges a failed checkpoint read on a request replay', () => {
  close();
  const request = { id: 'read-error', hash: 'same' };
  const create = () => f.manager.startRunIdempotent(f.SINGLE_STEP, { task: 'hello', runner: 'claude', worktree: false }, request);
  const read = vi.spyOn(f.store.maintenance, 'admissionOrder').mockImplementation(() => { throw new Error('admission unavailable'); });
  expect(create).toThrow(MaintenanceStateUnavailable);
  expect(create).toThrow(MaintenanceStateUnavailable);
  read.mockRestore();
  const replay = create();
  if ('conflict' in replay) throw new Error('unexpected conflict');
  expect(replay.created).toBe(false);
  expect(saved(replay.run.id)).toMatchObject({ status: RUN_STATUS.queued, workflowDef: f.SINGLE_STEP });
  expect(blockers()).toEqual([]);
});

it.each([false, true])('settles Stop during the final admission wait without reopening (Continue: %s)', async resume => {
  const previous = resume ? start() : undefined;
  if (previous) {
    await waitForProduct(f.manager, f.store, () => sessions.length === 1);
    sessions[0]!.end();
    await waitForProduct(f.manager, f.store, () => !f.manager.isActive(previous.id));
  }
  let signal!: (gate: ReturnType<typeof close>) => void;
  const ready = new Promise<ReturnType<typeof close>>(resolve => { signal = resolve; });
  const begin = usageAccounting.beginUsageInvocation;
  vi.spyOn(usageAccounting, 'beginUsageInvocation').mockImplementationOnce((...args) => {
    begin(...args);
    signal(close());
  });
  const run = previous ?? start();
  if (previous) expect(f.manager.continueRun(run.id, { text: 'again' })).toEqual({ ok: true });
  const gate = await ready;
  try {
    expect(f.manager.cancel(run.id)).toBe(true);
    await waitForProduct(f.manager, f.store, () => !f.manager.isActive(run.id) && f.store.getRun(run.id)?.status === RUN_STATUS.cancelled);
    expect(sessions).toHaveLength(resume ? 1 : 0);
  } finally { reopenMaintenance(testHome(), gate); }
});

it('keeps ownership of a launched session when release cannot reach the gate', async () => {
  const path = join(testHome().state, '.maintenance', 'gate.db');
  const runner = runnerHook.runner!;
  const launch = runner.startSession!;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(runner, 'startSession').mockImplementationOnce((...args) => {
    const session = launch(...args);
    renameSync(path, `${path}.offline`);
    queueMicrotask(() => renameSync(`${path}.offline`, path));
    return session;
  });
  const run = start();
  await waitForProduct(f.manager, f.store, () => sessions.length === 1);
  try {
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Cannot release task admission'));
    expect(close).toThrow(/task activity/);
    expect(f.manager.isActive(run.id)).toBe(true);
  } finally { sessions[0]!.end(); }
  await waitForProduct(f.manager, f.store, () => !f.manager.isActive(run.id) && f.store.getRun(run.id)?.status !== RUN_STATUS.failed);
});
