import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { testHome } from '../../home/test-home.testkit.ts';
import { workerCollectedResultSchema } from '@open-mercato/cezar-contract/delegation';
import { RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { setRunStatus } from '../../runs/run-store.testkit.ts';
import { runPersistence } from '../../runs/run-store-open.testkit.ts';
import { scopeFixtureProcesses } from '../../task-scope/process-scope.testkit.ts';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, rmSync, fsyncSync, fstatSync, readdirSync, openSync, closeSync } from 'node:fs';
import { join } from 'node:path';
import { onTestFinished, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { fixture } from './service.testkit.ts';
import { ensureOwnedWorkspace } from '../../workspaces/workspace.ts';
import { removeWorktree } from '../../git-worktree.ts';
import { RunStore } from '../../runs/store.ts';
import { artifactDirectory, publishArtifact } from '../../task-files/artifact-kind.ts';
import { readPersistedRuns, readPersistedText, seedRuns } from '../../runs/run-store.testkit.ts';
import { workerCleanups } from '../../workspaces/task-cleanup.ts';
import { onRunWrite } from '../../runs/lifecycle-listeners.testkit.ts';

sealTestRunners();

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs') & { default: typeof import('node:fs') }>();
  return { ...actual,
    // Keep enumeration live while this suite injects only write/fsync failures.
    readdirSync: (...args: Parameters<typeof actual.readdirSync>) => actual.default.readdirSync(...args),
    writeFileSync: vi.fn(actual.writeFileSync), fsyncSync: vi.fn(actual.fsyncSync), closeSync: vi.fn(actual.closeSync),
  };
});

describe('parent-owned collected worker results', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { onTestFinished(scopeFixtureProcesses()); f = fixture(workerCleanups()); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  async function worker() {
    const { workerId } = await f.service.spawn(f.caller, { task: 'work', baseline: 'HEAD', requestId: randomUUID() });
    return f.store.getRun(workerId)!;
  }
  it('collects assistant evidence, bounded Git snapshots and durable parent pointers with redaction', async () => {
    const run = await worker(); await ensureOwnedWorkspace(f.root, run);
    const path = run.delegation?.role === 'worker' ? run.delegation.workspace.path : '';
    f.store.redaction.registerSessionSecret(f.token);
    writeFileSync(join(path, 'result.txt'), `result ${f.token}`);
    execFileSync('git', ['add', '.'], { cwd: path });
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'worker'], { cwd: path });
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path, encoding: 'utf8' }).trim();
    const event = f.store.eventLog.appendEvent(run.id, { type: 'text', text: 'Implemented. ' + 'x'.repeat(4100) });
    setRunStatus(f.store, run.id, RUN_STATUS.review);
    const generation = f.store.taskExecutions.commitTaskExecutionStart(run.id, { subject: 'worker' }); f.store.taskExecutions.commitTaskExecutionComplete(run.id, generation);
    const result = await f.service.collect(f.caller, { workerId: run.id });
    expect(result).toMatchObject({ taskId: run.id, revision: 0, baselineSha: f.sha, outcome: 'review-ready', partial: false,
      summary: { state: 'available', source: 'assistant', seq: event.seq, truncated: true }, head: { state: 'available', sha: head }, diff: { state: 'available', path: expect.any(String) } });
    expect(result.summary.state === 'available' && result.summary.text.length).toBe(4000);
    expect(JSON.stringify(result)).not.toContain(f.token);
    const reopened = RunStore.open(join(f.root, '.ai/squawk'), { keepLive: true });
    expect(reopened.taskResults.read(run.id, { parentId: f.parent.id })?.result).toEqual(result);
    expect(reopened.taskResults.read(run.id, { parentId: f.parent.id })?.diffSnapshot).toContain('[REDACTED]');
    expect(readPersistedText(join(f.root, '.ai/squawk'))).not.toContain('diff --git');
    reopened.persistence.flush();
  });
  it('reuses the retained diff after retention reclaims the worker directory (#575)', async () => {
    const run = await worker(); await ensureOwnedWorkspace(f.root, run);
    const path = run.delegation?.role === 'worker' ? run.delegation.workspace.path : '';
    writeFileSync(join(path, 'older.txt'), 'older work');
    execFileSync('git', ['add', '.'], { cwd: path });
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'older'], { cwd: path });
    f.store.eventLog.appendEvent(run.id, { type: 'text', text: 'Older worker done' });
    const generation = f.store.taskExecutions.commitTaskExecutionStart(run.id, { subject: 'worker' }); f.store.taskExecutions.commitTaskExecutionComplete(run.id, generation);
    setRunStatus(f.store, run.id, RUN_STATUS.done, { worktreePath: path });
    expect((await f.service.collect(f.caller, { workerId: run.id })).diff.state).toBe('available');

    await removeWorktree(f.root, path, undefined, { reclaimOwnedDirectory: true });
    expect(existsSync(path)).toBe(false);
    // In-flight collect may not see worktreeReclaimedAt yet; dir gone is enough.
    const racing = await f.service.collect(f.caller, { workerId: run.id });
    expect(racing.diff.state).toBe('available');

    f.store.updateRun(run.id, { worktreeReclaimedAt: '2026-07-18T00:00:00.000Z' });
    const result = await f.service.collect(f.caller, { workerId: run.id });
    expect(result.diff.state).toBe('available');
    expect(result.summary).toMatchObject({ state: 'available', text: 'Older worker done' });
    expect(f.store.taskResults.read(run.id, { parentId: f.parent.id })?.diffSnapshot).toContain('older.txt');
  });
  it('never turns tool output into a summary and marks failures and running evidence partial', async () => {
    const run = await worker(); f.store.eventLog.appendEvent(run.id, { type: 'tool-result', result: 'Success!' });
    let result = await f.service.collect(f.caller, { workerId: run.id });
    expect(result).toMatchObject({ outcome: 'running', status: workerCollectedResultSchema.shape.status.enum.queued, partial: true, summary: { state: 'unavailable', reason: 'no-assistant-output' } });
    setRunStatus(f.store, run.id, RUN_STATUS.failed, { error: 'provider interrupted' });
    f.store.eventLog.appendEvent(run.id, { type: 'item.completed', item: { kind: 'message', role: 'assistant', text: 'Partial analysis' } });
    result = await f.service.collect(f.caller, { workerId: run.id });
    expect(result).toMatchObject({ outcome: 'failed', partial: true, error: 'provider interrupted', summary: { state: 'available', source: 'failure', text: 'Runner failure: provider interrupted' } });
  });
  it('names the runner failure reason in a failed worker summary with no assistant output', async () => {
    const run = await worker();
    setRunStatus(f.store, run.id, RUN_STATUS.failed, { error: 'API Error: 429 rate_limit_error' });
    const result = await f.service.collect(f.caller, { workerId: run.id });
    expect(result.summary).toMatchObject({ state: 'available', source: 'failure', text: 'Runner failure: API Error: 429 rate_limit_error', truncated: false });
  });
  it('rejects collection that races a new accepted execution revision', async () => {
    const run = await worker();
    // The new revision lands while collect builds the result from its snapshot.
    const readEvents = f.store.eventLog.readEventsAsync.bind(f.store.eventLog);
    vi.spyOn(f.store.eventLog, 'readEventsAsync').mockImplementationOnce(async (...args) => {
      f.store.commitWorkerContinuation(run.id, 'continue-line');
      return readEvents(...args);
    });
    const collecting = f.service.collect(f.caller, { workerId: run.id });
    await expect(collecting).rejects.toMatchObject({ code: 'incompatible_state' });
    expect(f.store.taskResults.read(run.id, { parentId: f.parent.id })).toBeUndefined();
  });
  it('retains historical evidence but does not reuse a previous execution assistant summary', async () => {
    const run = await worker(); f.store.eventLog.appendEvent(run.id, { type: 'text', text: 'Old summary' }); setRunStatus(f.store, run.id, RUN_STATUS.review);
    const old = await f.service.collect(f.caller, { workerId: run.id });
    f.store.commitWorkerContinuation(run.id, 'continue-line');
    expect(f.store.taskResults.read(run.id, { parentId: f.parent.id })?.result).toEqual(old);
    const result = await f.service.collect(f.caller, { workerId: run.id });
    expect(result).toMatchObject({ revision: 1, partial: true, summary: { state: 'unavailable' } });
    expect(() => f.store.taskResults.commit(run.id, old, undefined, { parentId: f.parent.id })).toThrow();
  });
  it('collects published output through worktree cleanup and marks it deleted with history', async () => {
    const run = await worker();
    const source = join(f.root, 'published.md'); writeFileSync(source, '# output');
    const artifact = await publishArtifact(artifactDirectory(join(f.root, '.ai/squawk'), run.id), run.id, source);
    await f.service.destroy(f.caller, { workerId: run.id });
    const result = await f.service.collect(f.caller, { workerId: run.id });
    expect(result.artifacts).toMatchObject({ state: 'available', items: [{ state: 'available', id: `published:${artifact.id}` }] });
    expect(f.store.retention.deleteRun(run.id)).toBe(true);
    expect((await f.service.collect(f.caller, { workerId: run.id })).artifacts).toMatchObject({ state: 'available', items: [{ state: 'deleted', id: `published:${artifact.id}` }] });
  });
  it('bounds artifact descriptors and reports missing bytes honestly', async () => {
    const run = await worker();
    const dir = join(f.root, '.ai/squawk/runs', `${run.id}-images`); mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 34; i++) { writeFileSync(join(dir, `${i}.png`), 'image'); f.store.eventLog.appendEvent(run.id, { type: 'image', url: `/api/v1/runs/${run.id}/images/${i}.png` }); }
    rmSync(join(dir, '0.png'));
    const result = await f.service.collect(f.caller, { workerId: run.id });
    expect(result.artifacts).toMatchObject({ state: 'available', truncated: true });
    if (result.artifacts.state !== 'available') throw Error('missing descriptors');
    expect(result.artifacts.items).toHaveLength(32);
    expect(result.artifacts.items[0]).toMatchObject({ state: 'deleted', reason: 'missing', id: '0.png' });
  });
  it.each(['write', 'fsync'] as const)('removes temporary snapshots and closes descriptors after %s failure while retaining the previous result', async operation => {
    const run = await worker(); f.store.eventLog.appendEvent(run.id, { type: 'text', text: 'Retained evidence' });
    const first = await f.service.collect(f.caller, { workerId: run.id });
    const dir = join(f.root, '.ai/squawk/runs', `${run.id}-results`);
    const before = readdirSync(dir);
    let descriptor: number | undefined;
    if (operation === 'write') vi.mocked(writeFileSync).mockImplementationOnce(file => {
      if (typeof file === 'number') descriptor = file;
      vi.mocked(closeSync).mockClear();
      throw Error('snapshot write failed');
    });
    else vi.mocked(fsyncSync).mockImplementationOnce(fd => { descriptor = fd; vi.mocked(closeSync).mockClear(); throw Error('snapshot fsync failed'); });
    // New evidence: an identical result is already durable and writes nothing (hearsay-tools/cezarion#879).
    const changed = { ...first, observedAt: new Date(Date.parse(first.observedAt) + 1).toISOString(), summary: { state: 'unavailable' as const, reason: 'no-assistant-output' as const } };
    expect(() => f.store.taskResults.commit(run.id, changed, undefined, { parentId: f.parent.id })).toThrow(`snapshot ${operation} failed`);
    // Reproduce another file opening before the descriptor assertion (hearsay-tools/cezarion#940).
    const reopened = openSync(join(dir, before[0]!), 'r');
    try {
      expect(descriptor).toBeTypeOf('number');
      expect(fstatSync(reopened).isFile()).toBe(true);
      // Earlier reads can close the same number; only calls after the injected fault prove cleanup.
      expect(closeSync).toHaveBeenCalledExactlyOnceWith(descriptor);
      expect(f.store.taskResults.read(run.id, { parentId: f.parent.id })?.result).toEqual(first);
      expect(readdirSync(dir)).toEqual(before);
    } finally { closeSync(reopened); }
  });

  it('does not publish or replace retained evidence when the parent index checkpoint fails', async () => {
    const run = await worker(); f.store.eventLog.appendEvent(run.id, { type: 'text', text: 'First evidence' });
    const first = await f.service.collect(f.caller, { workerId: run.id });
    f.store.eventLog.appendEvent(run.id, { type: 'text', text: 'Second evidence' });
    const published = vi.fn(); onRunWrite(f.store.lifecycle, published);
    const fault = vi.spyOn(runPersistence(f.store), 'persist').mockImplementation(() => { throw Error('disk failure'); });
    await expect(f.service.collect(f.caller, { workerId: run.id })).rejects.toThrow('disk failure');
    expect(published).not.toHaveBeenCalled();
    expect(f.store.taskResults.read(run.id, { parentId: f.parent.id })?.result).toEqual(first); fault.mockRestore();
  });
  it('reads retained parent evidence after child history deletion but denies a missing ownership receipt', async () => {
    const run = await worker(); f.store.eventLog.appendEvent(run.id, { type: 'text', text: 'Retained summary' });
    const images = join(f.root, '.ai/squawk/runs', `${run.id}-images`); mkdirSync(images); writeFileSync(join(images, 'result.png'), 'bytes');
    f.store.eventLog.appendEvent(run.id, { type: 'image', url: `/api/v1/runs/${run.id}/images/result.png` });
    await f.service.destroy(f.caller, { workerId: run.id });
    const result = await f.service.collect(f.caller, { workerId: run.id });
    expect(f.store.retention.deleteRun(run.id)).toBe(true);
    f.store.close(); // a restart: the old store must not still own the parent's family
    const reopened = RunStore.open(join(f.root, '.ai/squawk'), { keepLive: true });
    f.service.registerProject({ home: testHome(), id: 'project', root: f.root, store: reopened, manager: f.manager });
    expect(await f.service.collect(f.caller, { workerId: run.id })).toMatchObject({ summary: result.summary, outcome: 'destroyed', artifacts: { state: 'available', items: [{ state: 'deleted', id: 'result.png' }] } });
    const parent = reopened.getRun(f.parent.id)!;
    if (parent.delegation?.role !== 'root') throw Error('fixture');
    reopened.commitDelegation([{ id: parent.id, delegation: { ...parent.delegation, receipts: [] } }]);
    await expect(f.service.collect(f.caller, { workerId: run.id })).rejects.toMatchObject({ code: 'denied_scope' });
    reopened.persistence.flush();
  });
  it.each(['absent', 'pending', 'malformed'] as const)('denies absent-child collection with %s deletion evidence', async kind => {
    const run = await worker();
    f.store.eventLog.appendEvent(run.id, { type: 'text', text: 'Retained result' });
    await f.service.destroy(f.caller, { workerId: run.id });
    expect(f.store.retention.deleteRun(run.id)).toBe(true);
    const dataDir = join(f.root, '.ai/squawk');
    const records = readPersistedRuns(dataDir);
    const receipt = records.find((record: { id: string }) => record.id === f.parent.id)!.delegation.receipts[0];
    if (kind === 'absent') delete receipt.deletion;
    else if (kind === 'pending') receipt.deletion.phase = 'pending';
    else receipt.deletion.generation = 'invalid-generation';
    seedRuns(dataDir, records);
    const reopened = RunStore.open(dataDir, { keepLive: true });
    f.service.registerProject({ home: testHome(), id: 'project', root: f.root, store: reopened, manager: f.manager });
    const before = readPersistedText(dataDir);
    await expect(f.service.collect(f.caller, { workerId: run.id })).rejects.toMatchObject({ code: 'denied_scope' });
    expect(readPersistedText(dataDir)).toBe(before);
    reopened.persistence.flush();
  });
  it('a stopped public status is partial and unsettled until private termination is proven', async () => {
    const run = await worker(); const generation = f.store.taskExecutions.commitTaskExecutionStart(run.id, { subject: 'worker' });
    setRunStatus(f.store, run.id, RUN_STATUS.cancelled, { error: 'interrupted' });
    expect(await f.service.collect(f.caller, { workerId: run.id })).toMatchObject({ settled: false, partial: true, summary: { state: 'unavailable' } });
    f.store.taskExecutions.commitTaskExecutionComplete(run.id, generation);
    expect(await f.service.collect(f.caller, { workerId: run.id })).toMatchObject({ settled: true, partial: true });
  });
  it('does not reuse a snapshot ID to overwrite durable evidence before an index checkpoint', async () => {
    const run = await worker(); await ensureOwnedWorkspace(f.root, run);
    const first = await f.service.collect(f.caller, { workerId: run.id });
    expect(first.diff.state).toBe('available');
    const original = f.store.taskResults.read(run.id, { parentId: f.parent.id })?.diffSnapshot;
    const fault = vi.spyOn(runPersistence(f.store), 'persist').mockImplementation(() => { throw Error('disk failure'); });
    expect(() => f.store.taskResults.commit(run.id, first, 'replacement', { parentId: f.parent.id })).toThrow();
    expect(f.store.taskResults.read(run.id, { parentId: f.parent.id })?.diffSnapshot).toBe(original); fault.mockRestore();
  });

});

describe('unchanged worker results (hearsay-tools/cezarion#879)', () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { onTestFinished(scopeFixtureProcesses()); f = fixture(workerCleanups()); });
  afterEach(async () => { await f?.close(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
  async function collected() {
    const { workerId } = await f.service.spawn(f.caller, { task: 'work', baseline: 'HEAD', requestId: randomUUID() });
    await ensureOwnedWorkspace(f.root, f.store.getRun(workerId)!);
    f.store.eventLog.appendEvent(workerId, { type: 'text', text: 'Done.' });
    setRunStatus(f.store, workerId, RUN_STATUS.review);
    const generation = f.store.taskExecutions.commitTaskExecutionStart(workerId, { subject: 'worker' }); f.store.taskExecutions.commitTaskExecutionComplete(workerId, generation);
    const result = await f.service.collect(f.caller, { workerId });
    const dir = join(f.root, '.ai/squawk/runs', `${workerId}-results`);
    return { workerId, result, diff: f.store.taskResults.read(workerId, { parentId: f.parent.id })?.diffSnapshot, files: () => readdirSync(dir).sort() };
  }
  /** The same evidence, observed a minute later. */
  const later = (result: Awaited<ReturnType<typeof collected>>['result']) => ({ ...result,
    observedAt: new Date(Date.parse(result.observedAt) + 60_000).toISOString() });

  it('an unchanged result writes no snapshot, fsyncs nothing and commits no parent', async () => {
    const { workerId, result, diff, files } = await collected();
    expect(result.diff.state).toBe('available');
    const before = files();
    vi.mocked(fsyncSync).mockClear();
    const commits = vi.spyOn(f.store, 'commitDelegation');
    const persists = vi.spyOn(runPersistence(f.store), 'persist');
    const kept = f.store.taskResults.commit(workerId, later(result), diff, { parentId: f.parent.id }).result;
    expect(kept).toEqual(f.store.taskResults.read(workerId, { parentId: f.parent.id })?.result);
    expect(kept.observedAt).toBe(result.observedAt);
    expect(files()).toEqual(before);
    expect(fsyncSync).not.toHaveBeenCalled();
    expect(commits).not.toHaveBeenCalled();
    expect(persists).not.toHaveBeenCalled();
  });

  it('changed diff bytes or a changed field still write a new snapshot', async () => {
    const { workerId, result, diff, files } = await collected();
    const before = files();
    f.store.taskResults.commit(workerId, later(result), `${diff}\n# changed`, { parentId: f.parent.id });
    expect(files()).not.toEqual(before);
    expect(f.store.taskResults.read(workerId, { parentId: f.parent.id })?.diffSnapshot).toContain('# changed');
    const changed = files();
    const summary = { state: 'unavailable' as const, reason: 'no-assistant-output' as const };
    const next = later(f.store.taskResults.read(workerId, { parentId: f.parent.id })!.result);
    f.store.taskResults.commit(workerId, { ...next, observedAt: new Date(Date.parse(next.observedAt) + 60_000).toISOString(), summary }, `${diff}\n# changed`, { parentId: f.parent.id });
    expect(files()).not.toEqual(changed);
    expect(f.store.taskResults.read(workerId, { parentId: f.parent.id })?.result.summary).toEqual(summary);
  });

  it('ignoreCleanup treats a cleaning and a retained payload as one: it is already durable', async () => {
    const { workerId, result, diff, files } = await collected();
    const before = files();
    vi.mocked(fsyncSync).mockClear();
    f.store.taskResults.commit(workerId, { ...later(result), cleanup: 'cleaning' }, diff, { parentId: f.parent.id, ignoreCleanup: true });
    expect(files()).toEqual(before);
    expect(fsyncSync).not.toHaveBeenCalled();
    f.store.taskResults.commit(workerId, { ...later(result), cleanup: 'cleaning' }, diff, { parentId: f.parent.id });
    expect(files()).not.toEqual(before);
    expect(fsyncSync).toHaveBeenCalled();
  });
});
