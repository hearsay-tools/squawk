import { githubRequestGate, HOST_LOGIN } from '../core/github-request-gate.ts';
import * as githubCli from '../features/github/github-cli.ts';
import { canonicalRepoRefGated } from '../features/github/github-repo-handle.ts';
import { AutomationCoordinator } from '../features/automations/coordinator.ts';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { ServerPluginContext, ServerStartContext } from '../core/server-hook-registry.ts';
import { getAutomationsServerRuntime } from '../features/automations/automations-routes.ts';
import { WorkspaceAutomationScheduler, WORKSPACE_TIMER_CAP_MS } from '../features/automations/scheduler.ts';
import { AutomationStore } from '../features/automations/store.ts';
import * as github from '../features/automations/tool-github.ts';
import * as tasks from '../features/automations/task-template.ts';
import { WorkspaceEventBus } from './server-types.ts';

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const at = '2026-09-14T04:00:00.000Z';
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'hsq-ownership-'));
  roots.push(root);
  const dataDir = join(root, '.ai/squawk');
  mkdirSync(dataDir, { recursive: true });
  const store = AutomationStore.open(dataDir);
  const task = { prompt: 'Review' };
  store.create({ name: 'Poll', enabled: true, events: ['issue.opened'], intervalSeconds: 300, task }, 'poll');
  store.setState('poll', () => ({ nextCheckAt: at, baselineAt: '2026-08-01T04:00:00.000Z' }));
  store.create({ name: 'Daily', enabled: true, kind: 'schedule', schedule: { type: 'daily', hour: 4 }, task }, 'daily');
  store.setState('daily', () => ({ nextRunAt: at }));
  store.create({ name: 'Once', enabled: true, kind: 'schedule', schedule: { type: 'once', at: '2026-09-14T04:00', timeZone: 'UTC' }, task }, 'once');
  const lock = join(dataDir, 'cockpit.lock');
  const owner = (pid: number) => writeFileSync(lock, JSON.stringify({ pid, token: randomUUID() }));
  return { project: { root, id: 'p', status: 'ok' as const }, dataDir, owner, release: () => unlinkSync(lock) };
}

it.each(['startup', 'added'])('skips foreign state at %s and catches up on the next idle wake', async moment => {
  vi.useFakeTimers({ now: Date.parse(at) });
  const { project, dataDir, owner, release } = fixture();
  owner(process.ppid);
  const projects = moment === 'startup' ? [project] : [];
  const events = new WorkspaceEventBus();
  const target = { ...project, dataDir, store: {}, manager: {} };
  const poll = vi.fn(async () => ({ candidates: [], truncated: false, pages: 1 }));
  vi.spyOn(github, 'projectGithub').mockResolvedValue({ owner: 'acme', repo: 'app', poller: { poll } as never });
  const launch = vi.spyOn(tasks, 'launchScheduledRun').mockResolvedValue({ runId: 'scheduled' });
  const reconcile = vi.spyOn(tasks, 'reconcileAutomationReceipts').mockReturnValue(0);
  const start = vi.spyOn(WorkspaceAutomationScheduler.prototype, 'start');
  const runtime = getAutomationsServerRuntime({
    capabilities: () => ({ automations: true }), workspaceEvents: events, projectLogins: () => undefined,
    projects: { list: async () => projects, peek: () => target, resolve: async () => target },
    ensureProjectsReady: async () => projects, ensureProjectReady: async () => {},
  } as unknown as ServerPluginContext);
  try {
    runtime.onServerStart({ projectsReady: Promise.resolve(projects), isListening: () => true, stopped: () => false } as unknown as ServerStartContext);
    await vi.advanceTimersByTimeAsync(0);
    if (moment === 'added') {
      projects.push(project);
      events.emit('project-added', { project });
      await vi.advanceTimersByTimeAsync(0);
    }
    const scheduler = start.mock.contexts[0];
    expect(scheduler instanceof WorkspaceAutomationScheduler && scheduler.hasTimer()).toBe(true);
    expect(reconcile).not.toHaveBeenCalled();
    expect(poll).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    const before = AutomationStore.open(dataDir);
    expect(before.logs()).toEqual([]);
    expect(before.latestReceipts().size).toBe(0);
    expect(before.state('poll')?.nextCheckAt).toBe(at);
    expect(before.state('once')?.nextRunAt).toBeUndefined();
    release();
    await vi.advanceTimersByTimeAsync(WORKSPACE_TIMER_CAP_MS + 10);
    expect(launch).toHaveBeenCalledTimes(2);
    expect(AutomationStore.open(dataDir).latestReceipts().size).toBe(2);
  } finally { runtime.onServerStop(); }
});

it.each(['daily', 'once'])('leaves %s pending if another owner wins during readiness', async id => {
  vi.useFakeTimers({ now: Date.parse(at) });
  const { project, dataDir, owner, release } = fixture();
  const launchSchedule = vi.fn(async () => ({ runId: 'schedule' }));
  const ready = vi.fn(async () => { owner(process.ppid); });
  const store = AutomationStore.open(dataDir);
  const other = store.get(id === 'once' ? 'daily' : 'once')!;
  store.update(other.id, other.revision, { ...other, enabled: false });
  const coordinator = new AutomationCoordinator({ listProjects: async () => [project] });
  const scheduler = new WorkspaceAutomationScheduler({ coordinator, handle: (projectId, current) => ({
    projectId, store: current, timeZone: 'UTC', launchSchedule, ready,
  }) });
  try {
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(ready).toHaveBeenCalledOnce();
    expect(launchSchedule).not.toHaveBeenCalled();
    const after = AutomationStore.open(dataDir);
    expect(after.logs()).toEqual([]);
    expect(after.latestReceipts().size).toBe(0);
    expect(after.state(id)?.nextRunAt).toBe(at);
    expect(after.get(id)?.enabled).toBe(true);
    release();
    ready.mockImplementation(async () => {});
    await scheduler.reschedule();
    await vi.advanceTimersByTimeAsync(1);
    expect(launchSchedule).toHaveBeenCalledOnce();
  } finally { scheduler.stop(); }
});

it('keeps the observing cockpit idle while the owner launches, then takes over without replay', async () => {
  vi.useFakeTimers({ now: Date.parse(at) });
  const { project, dataDir, owner, release } = fixture();
  const workspaces = () => {
    const coordinator = new AutomationCoordinator({ listProjects: async () => [project] });
    const poll = vi.fn(async () => ({ candidates: [], truncated: false, pages: 1 }));
    const launchSchedule = vi.fn(async () => ({ runId: 'schedule' }));
    const scheduler = new WorkspaceAutomationScheduler({ coordinator, handle: (projectId, store) => ({
      projectId, store, timeZone: 'UTC', github: { owner: 'acme', repo: 'app', poller: { poll } as never }, launchSchedule,
    }) });
    return { scheduler, launchSchedule, poll };
  };
  const observer = workspaces();
  const serving = workspaces();
  try {
    // Both timer loops run in this test process. Present the same claim relative to each reader.
    owner(process.ppid);
    await observer.scheduler.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(observer.poll).not.toHaveBeenCalled();
    expect(observer.launchSchedule).not.toHaveBeenCalled();
    expect(AutomationStore.open(dataDir).logs()).toEqual([]);
    owner(process.pid);
    await serving.scheduler.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(serving.poll).toHaveBeenCalledOnce();
    expect(serving.launchSchedule).toHaveBeenCalledTimes(2);
    serving.scheduler.stop();
    release();
    vi.setSystemTime(Date.parse(at) + 360_000);
    await vi.advanceTimersByTimeAsync(WORKSPACE_TIMER_CAP_MS + 10);
    expect(observer.poll).toHaveBeenCalledOnce();
    expect(observer.launchSchedule).not.toHaveBeenCalled();
    expect(AutomationStore.open(dataDir).receipts()).toHaveLength(4);
  } finally { serving.scheduler.stop(); observer.scheduler.stop(); }
});

it.each(['daily', 'once'])('leaves the %s reservation recoverable when a launch fails after handoff', async id => {
  vi.useFakeTimers({ now: Date.parse(at) });
  const { project, dataDir, owner } = fixture();
  const store = AutomationStore.open(dataDir);
  const other = store.get(id === 'once' ? 'daily' : 'once')!;
  store.update(other.id, other.revision, { ...other, enabled: false });
  const coordinator = new AutomationCoordinator({ listProjects: async () => [project] });
  const scheduler = new WorkspaceAutomationScheduler({ coordinator, handle: (projectId, current) => ({
    projectId, store: current, timeZone: 'UTC',
    launchSchedule: async () => { owner(process.ppid); throw new Error('not available'); },
  }) });
  try {
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(1);
    const after = AutomationStore.open(dataDir);
    expect(after.receipts().map(row => row.status)).toEqual(['reserved']);
    expect(after.isReservationInFlight(after.receipts()[0]!.receiptId)).toBe(false);
    expect(after.logs()).toEqual([]);
    expect(after.get(id)?.enabled).toBe(true);
    expect(after.state(id)?.nextRunAt).toBe(at);
    expect(after.state(id)?.consecutiveFailures).toBeUndefined();
  } finally { scheduler.stop(); }
});

it('preserves an idle GitHub cursor for normal catch-up after takeover', async () => {
  vi.useFakeTimers({ now: Date.parse(at) });
  const { project, dataDir, owner, release } = fixture();
  const store = AutomationStore.open(dataDir);
  for (const id of ['daily', 'once']) store.delete(id);
  const cursor = '2026-08-01T04:00:00.000Z';
  store.setState('poll', () => ({ nextCheckAt: at, baselineAt: cursor, cursor: { timestamp: cursor, tieBreaker: 'old' }, lastSuccessAt: cursor }));
  owner(process.ppid);
  let pollOptions: unknown;
  const poll = vi.fn(async (_owner: string, _repo: string, _definition: unknown, options: unknown) => {
    pollOptions = options;
    return { candidates: [], pages: 1, truncated: false, cursor: { timestamp: at, tieBreaker: 'new' } };
  });
  vi.spyOn(github, 'projectGithub').mockResolvedValue({ owner: 'acme', repo: 'app', poller: { poll } as never });
  const runtime = getAutomationsServerRuntime({
    capabilities: () => ({ automations: true }), workspaceEvents: new WorkspaceEventBus(), projectLogins: () => undefined,
    projects: { list: async () => [project], peek: () => undefined, resolve: async () => ({ ...project, dataDir, store: {} }) },
    ensureProjectsReady: async () => [project],
  } as unknown as ServerPluginContext);
  try {
    runtime.onServerStart({ projectsReady: Promise.resolve([project]), isListening: () => true, stopped: () => false } as unknown as ServerStartContext);
    await vi.advanceTimersByTimeAsync(1);
    expect(poll).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(WORKSPACE_TIMER_CAP_MS + 5);
    expect(poll).toHaveBeenCalledOnce();
    expect(pollOptions).toMatchObject({ since: new Date(Date.parse(cursor) - 120_000).toISOString() });
    expect(AutomationStore.open(dataDir).logs({ result: 'baseline' })).toEqual([]);
  } finally { runtime.onServerStop(); }
});

it.each(['startup', 'added'])('resets an idle poll after deferred reservation recovery at %s', async moment => {
  vi.useFakeTimers({ now: Date.parse(at) });
  const { project, dataDir } = fixture();
  const store = AutomationStore.open(dataDir);
  for (const id of ['daily', 'once']) store.delete(id);
  const receipt = store.reserveReceipt({ automationId: 'poll', revision: 1, eventId: 'issue-7' })!;
  store.endReservation(receipt.receiptId);
  const projects = moment === 'startup' ? [project] : [];
  const events = new WorkspaceEventBus();
  const confirm = vi.fn();
  const find = vi.fn(() => new Map([[receipt.receiptId, 'run']]));
  let offline = true;
  const resolve = vi.fn(async () => ({ ...project, dataDir, store: offline
    ? { unavailable: new Error('offline') } : { maintenance: { confirm }, queries: { findRunIdsByAutomationReceipt: find } } }));
  const poll = vi.fn(async () => ({ candidates: [], pages: 1, truncated: false }));
  vi.spyOn(github, 'projectGithub').mockResolvedValue({ owner: 'acme', repo: 'app', poller: { poll } as never });
  const runtime = getAutomationsServerRuntime({
    capabilities: () => ({ automations: true }), workspaceEvents: events, projectLogins: () => undefined,
    projects: { list: async () => projects, peek: () => undefined, resolve }, ensureProjectsReady: async () => projects,
  } as unknown as ServerPluginContext);
  try {
    runtime.onServerStart({ projectsReady: Promise.resolve(projects), isListening: () => true, stopped: () => false } as unknown as ServerStartContext);
    await vi.advanceTimersByTimeAsync(1);
    if (moment === 'added') {
      projects.push(project);
      events.emit('project-added', { project });
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(resolve).toHaveBeenCalled();
    expect(store.logs()).toEqual([]);
    expect(confirm).not.toHaveBeenCalled();
    offline = false;
    await vi.advanceTimersByTimeAsync(WORKSPACE_TIMER_CAP_MS + 5);
    expect(find).toHaveBeenCalledWith([receipt.receiptId]);
    expect(confirm.mock.calls).toEqual([['run']]);
    expect(poll).not.toHaveBeenCalled();
    expect(store.logs({ result: 'baseline' })).toHaveLength(1);
  } finally { runtime.onServerStop(); }
});

it.each(['missing', 'existing', 'unavailable'])('recovers a reservation before polling a cold project: %s run store', async scenario => {
  vi.useFakeTimers({ now: Date.parse(at) });
  const { project, dataDir, owner, release } = fixture();
  const store = AutomationStore.open(dataDir);
  for (const id of ['daily', 'once']) store.delete(id);
  store.setState('poll', () => ({ nextCheckAt: at, baselineAt: at, lastSuccessAt: at }));
  const candidate = { eventId: 'issue-7', event: 'issue.opened' as const, timestamp: at, tieBreaker: 'I', repo: 'acme/app', nodeId: 'I', number: 7, title: 'Review', url: 'https://github.com/acme/app/issues/7', author: 'alice', assignees: [], labels: [] };
  const receipt = store.reserveReceipt({ automationId: 'poll', revision: 1, eventId: candidate.eventId, candidate })!;
  store.endReservation(receipt.receiptId);
  owner(process.ppid);
  const confirm = vi.fn();
  const find = vi.fn(() => new Map(scenario === 'existing' ? [[receipt.receiptId, 'run']] : []));
  let unavailable = scenario === 'unavailable';
  const resolve = vi.fn(async () => ({ ...project, dataDir, store: unavailable ? { unavailable: new Error('offline') } : { maintenance: { confirm }, queries: { findRunIdsByAutomationReceipt: find } } }));
  const poll = vi.fn(async () => ({ candidates: [candidate], pages: 1, truncated: false }));
  vi.spyOn(github, 'projectGithub').mockResolvedValue({ owner: 'acme', repo: 'app', poller: { poll } as never });
  const launch = vi.spyOn(tasks, 'launchAutomationRun').mockResolvedValue({ runId: 'duplicate' });
  const runtime = getAutomationsServerRuntime({
    capabilities: () => ({ automations: true }), workspaceEvents: new WorkspaceEventBus(), projectLogins: () => undefined,
    projects: { list: async () => [project], peek: () => undefined, resolve }, ensureProjectsReady: async () => [project],
  } as unknown as ServerPluginContext);
  try {
    runtime.onServerStart({ projectsReady: Promise.resolve([project]), isListening: () => true, stopped: () => false } as unknown as ServerStartContext);
    await vi.advanceTimersByTimeAsync(1);
    expect(resolve).not.toHaveBeenCalled();
    release();
    await vi.advanceTimersByTimeAsync(WORKSPACE_TIMER_CAP_MS + 5);
    if (unavailable) {
      expect(poll).not.toHaveBeenCalled();
      expect(store.receipts()).toEqual([receipt]);
      expect(store.logs()).toEqual([]);
      expect(confirm).not.toHaveBeenCalled();
      unavailable = false;
      await vi.advanceTimersByTimeAsync(WORKSPACE_TIMER_CAP_MS + 5);
    }
    expect(find).toHaveBeenCalledWith([receipt.receiptId]);
    expect(confirm.mock.calls).toEqual(scenario === 'existing' ? [['run']] : []);
    expect(poll).toHaveBeenCalledOnce();
    expect(launch).not.toHaveBeenCalled();
    expect(store.latestReceipts().get(receipt.receiptKey)).toMatchObject(scenario === 'existing'
      ? { status: 'launched', runId: 'run' } : { status: 'launch-error' });
    expect(store.logs({ result: 'failed' })).toHaveLength(scenario === 'existing' ? 0 : 1);
  } finally { runtime.onServerStop(); }
});

it('drops an admitted canonical lookup after handoff without blocking manual reads or caching fallback', async () => {
  vi.useFakeTimers({ now: Date.parse(at) });
  const { project, dataDir, owner } = fixture();
  const store = AutomationStore.open(dataDir);
  for (const id of ['daily', 'once']) store.delete(id);
  const target = { repoRoot: project.root, login: HOST_LOGIN };
  const remote = { owner: 'acme', repo: 'old' };
  const canonical = () => canonicalRepoRefGated(target, remote);
  const dispatch = vi.spyOn(githubCli, 'gh').mockResolvedValue('acme/new');
  let admit!: () => void;
  const held = new Promise<void>(resolve => { admit = resolve; });
  const release = vi.fn();
  const admission = vi.spyOn(githubRequestGate, 'admit').mockImplementationOnce(async () => { await held; return release; });
  const poll = vi.fn(async () => ({ candidates: [], pages: 1, truncated: false }));
  const coordinator = new AutomationCoordinator({ listProjects: async () => [project] });
  const scheduler = new WorkspaceAutomationScheduler({ coordinator, handle: (projectId, current) => ({
    projectId, store: current, timeZone: 'UTC', github: { ...remote, canonical: async () => await canonical() ?? remote, poller: { poll } as never },
  }) });
  try {
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(1);
    expect(admission).toHaveBeenCalledOnce();
    owner(process.ppid);
    expect(await canonicalRepoRefGated(target, { ...remote, repo: 'manual' })).toEqual({ owner: 'acme', repo: 'new' });
    admit();
    await vi.advanceTimersByTimeAsync(1);
    expect(release).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledOnce();
    expect(poll).not.toHaveBeenCalled();
    expect(store.logs()).toEqual([]);
    expect(await canonical()).toEqual({ owner: 'acme', repo: 'new' });
    expect(dispatch).toHaveBeenCalledTimes(2);
  } finally { admit(); scheduler.stop(); }
});
