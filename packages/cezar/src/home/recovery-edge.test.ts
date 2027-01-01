import { homeFileLocation } from './file-location.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { listBackups } from '../workspace/backups.ts';
import { restoreBackup } from '../workspace/backup-cli.ts';
import { Home } from './home.ts';
import { HomeStore } from './store.ts';
import { registerProject, removeProjectSync } from '../workspace/projects.ts';
import { VersionLog } from './version-log.ts';
import { acceptHomeRecovery, getHomeRecovery, restoreHomeRecovery } from './recovery.ts';
import { subscribeHomeRecovery } from './recovery-watch.ts';
import { mergeWriteWorkspaceConfig } from '../workspace/config.ts';
import { cleanStoreRoots, storeRoot } from './store.testkit.ts';

afterEach(() => { vi.restoreAllMocks(); cleanStoreRoots(); });

it('leaves absent optional files untracked during repeated recovery snapshots', () => {
  const home = Home.sandbox(storeRoot());
  Home.seed(home, home.workspaceConfig, { projects: [{ id: 'normal', root: '/normal' }] });
  expect(getHomeRecovery(home)).toEqual({ files: [] });
  expect(getHomeRecovery(home)).toEqual({ files: [] });
  for (const file of ['agent-accounts.json', 'ui-state.json', 'server.json', 'server.install.lock']) {
    expect(existsSync(join(homeFileLocation(home, file).root, '.versions', file))).toBe(false);
  }
});

it.each(['before pending', 'after pending'] as const)('does not report a reset when a write fails %s and leaves the registry unchanged', phase => {
  const home = Home.sandbox(storeRoot());
  Home.seed(home, home.agentAccounts, { accounts: [{ id: 'preserved' }] });
  const original = readFileSync(home.agentAccounts);
  if (phase === 'before pending') {
    vi.spyOn(VersionLog.prototype, 'replace').mockImplementationOnce(() => { throw new Error('crash before pending'); });
  } else {
    const setRecord = VersionLog.prototype.setRecord;
    vi.spyOn(VersionLog.prototype, 'setRecord').mockImplementation(function (this: VersionLog, name, record) {
      setRecord.call(this, name, record);
      if (name === 'PENDING') throw new Error('crash after pending');
    });
  }
  expect(() => new HomeStore(home).writeJson(home.agentAccounts, { accounts: [] })).toThrow('crash');
  vi.restoreAllMocks();
  expect(readFileSync(home.agentAccounts)).toEqual(original);
  expect(getHomeRecovery(home)).toEqual({ files: [] });
});

it('keeps a reset recoverable after replacement succeeds and advancing HEAD fails', async () => {
  const home = Home.sandbox(storeRoot());
  Home.seed(home, home.agentAccounts, { accounts: [{ id: 'before-crash' }] });
  const original = readFileSync(home.agentAccounts);
  const setRecord = VersionLog.prototype.setRecord;
  vi.spyOn(VersionLog.prototype, 'setRecord').mockImplementation(function (this: VersionLog, name, record) {
    if (name === 'HEAD') throw new Error('crash before HEAD');
    setRecord.call(this, name, record);
  });
  expect(() => new HomeStore(home).writeJson(home.agentAccounts, { accounts: [] })).toThrow('crash before HEAD');
  vi.restoreAllMocks();
  expect(JSON.parse(readFileSync(home.agentAccounts, 'utf8')).accounts).toEqual([]);
  expect(getHomeRecovery(home).files).toContainEqual(expect.objectContaining({ file: 'agent-accounts.json', reason: 'reset', canRestore: true }));
  await restoreHomeRecovery(home, 'agent-accounts.json');
  expect(readFileSync(home.agentAccounts)).toEqual(original);
});

it('keeps the registry empty without a recovery warning after removing all projects', async () => {
  const home = Home.sandbox(storeRoot());
  const projects = ['one', 'two'].map(id => ({ id, root: `/${id}`, name: id, source: 'local', addedAt: 'then', lastOpenedAt: 'then' }));
  Home.seed(home, home.workspaceConfig, { projects });
  for (const project of projects) expect(removeProjectSync(project.id, home)).toBe(true);
  expect(getHomeRecovery(home)).toEqual({ files: [] });
  await mergeWriteWorkspaceConfig(config => { config.archiveOnMerge = true; }, home);
  expect(getHomeRecovery(home)).toEqual({ files: [] });
});

it('recognizes a saved last removal but not a later loss with the same removal history', () => {
  const home = Home.sandbox(storeRoot());
  const store = new HomeStore(home);
  const project = { id: 'one', root: '/one' };
  const empty = { projects: [], removedProjects: [project] };
  Home.seed(home, home.workspaceConfig, { projects: [project] });
  const previous = readFileSync(home.workspaceConfig);
  store.writeJson(home.workspaceConfig, empty);
  const log = new VersionLog(home.config, 'config.json');
  log.flagReset(previous, readFileSync(home.workspaceConfig)); // Existing warning from an older writer.
  expect(getHomeRecovery(home)).toEqual({ files: [] });
  store.writeJson(home.workspaceConfig, { ...empty, projects: [{ ...project, root: '/another' }] });
  store.writeJson(home.workspaceConfig, empty);
  expect(store.recovery(home.workspaceConfig)).toMatchObject({ reason: 'reset', canRestore: true });
});

it.each(['inspect', 'retry', 'direct restore', 'pruned removals', 'clock rollback', 'pruned rollback', 'repeated version'])('checks later writes behind an old removal warning: %s', mode => {
  const home = Home.sandbox(storeRoot());
  const store = new HomeStore(home);
  const project = { id: 'one', root: '/one' };
  const empty = { projects: [], removedProjects: [project] };
  const later = { ...empty, projects: [{ id: 'two', root: '/two' }] };
  Home.seed(home, home.workspaceConfig, { projects: [project] });
  const previous = readFileSync(home.workspaceConfig);
  if (mode === 'repeated version') {
    store.writeJson(home.workspaceConfig, { projects: [{ id: 'old', root: '/old' }] });
    store.writeJson(home.workspaceConfig, { projects: [] });
    store.restoreFile(home.workspaceConfig, previous);
  }
  store.writeJson(home.workspaceConfig, empty);
  const log = new VersionLog(home.config, 'config.json');
  log.flagReset(previous, readFileSync(home.workspaceConfig));
  const original = log.reset()!;
  if (mode === 'pruned rollback') {
    // Push the original rotation out of the newest 20 before losing the later project.
    for (let i = 0; i < 21; i++) store.writeJson(home.workspaceConfig, { ...empty, setting: i });
  }
  store.writeJson(home.workspaceConfig, later);
  // Model retained daily snapshots with two intervening removals and no intermediate rotation.
  const pruned = { projects: [], removedProjects: [project, ...later.projects, { id: 'three', root: '/three' }] };
  store.writeJson(home.workspaceConfig, mode === 'pruned removals' ? pruned : empty);
  if (mode.endsWith('rollback')) original.detectedAt = '2099-01-01T00:00:00.000Z';
  log.setRecord('RESET', original); // Old writers retained this first warning throughout.
  if (mode === 'pruned removals') {
    expect(store.recovery(home.workspaceConfig)).toBeUndefined();
    return;
  }
  if (mode === 'retry') {
    const newest = listBackups('config.json', home).find(entry => entry.path.endsWith('.json'))!.path;
    const good = readFileSync(newest);
    rmSync(newest);
    mkdirSync(newest); // The rotation name is present, but reading it fails.
    expect(getHomeRecovery(home).files).toMatchObject([{ canRestore: false }]);
    expect(log.reset()).toEqual(original);
    rmSync(newest, { recursive: true });
    writeFileSync(newest, 'corrupt');
    expect(getHomeRecovery(home).files).toMatchObject([{ canRestore: false }]);
    expect(() => store.restoreRecovery(home.workspaceConfig)).toThrow('--at');
    expect(log.reset()).toEqual(original);
    writeFileSync(newest, good);
    expect(getHomeRecovery(home).files).toMatchObject([{ canRestore: true }]);
  }
  if (mode === 'inspect') expect(store.recovery(home.workspaceConfig)).toMatchObject({ reason: 'reset', canRestore: true });
  store.restoreRecovery(home.workspaceConfig);
  expect(JSON.parse(readFileSync(home.workspaceConfig, 'utf8'))).toEqual(later);
});

it('recovers a re-registered project after pruning removes the original removal pair', async () => {
  const home = Home.sandbox(storeRoot());
  const store = new HomeStore(home);
  const root = storeRoot();
  const first = await registerProject(root, 'local', home);
  expect(removeProjectSync(first.id, home)).toBe(true);
  const log = new VersionLog(home.config, 'config.json');
  const original = log.reset()!;
  await registerProject(root, 'local', home);
  for (let i = 0; i < 21; i++) await mergeWriteWorkspaceConfig(config => { config.archiveOnMerge = i % 2 === 0; }, home);
  const later = readFileSync(home.workspaceConfig);
  expect(JSON.parse(later.toString()).removedProjects).toBeUndefined();
  await mergeWriteWorkspaceConfig(config => { config.projects = []; }, home);
  log.setRecord('RESET', original); // Older writer retained the first warning.
  expect(store.recovery(home.workspaceConfig)).toMatchObject({ reason: 'reset', canRestore: true });
  store.restoreRecovery(home.workspaceConfig);
  expect(readFileSync(home.workspaceConfig)).toEqual(later);
});

it.each(['repeat removal', 'corrupt recent', 'lost again'])('never restores an accepted daily snapshot after pruning: %s', mode => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-11-01T10:00:00Z'));
    const home = Home.sandbox(storeRoot());
    const store = new HomeStore(home);
    const path = home.workspaceConfig;
    const project = { id: 'one', root: '/one' };
    const removedProjects = mode === 'lost again' ? [] : [project];
    Home.seed(home, path, { projects: [{ id: 'old', root: '/old' }], removedProjects });
    store.writeJson(path, { projects: [], removedProjects });
    store.acceptRecovery(path);
    vi.setSystemTime(new Date('2026-11-02T10:00:00Z'));
    store.writeJson(path, { projects: [project] });
    const pinned = readFileSync(path);
    store.writeJson(path, { projects: [], removedProjects: [project] });
    const log = new VersionLog(home.config, 'config.json');
    const warning = log.reset()!;
    if (mode === 'lost again') {
      store.writeJson(path, { projects: [project], registeredAgain: true });
      store.writeJson(path, { projects: [] });
    }
    for (let setting = 0; setting < 21; setting++) store.writeJson(path, { projects: [], removedProjects, setting });
    log.setRecord('RESET', warning); // Older writer retained the removal warning.
    if (mode === 'corrupt recent') {
      const recent = listBackups('config.json', home).filter(entry => entry.path.endsWith('.json'));
      expect(recent).toHaveLength(21);
      writeFileSync(recent[10]!.path, 'corrupt');
    }
    if (mode === 'repeat removal') expect(store.recovery(path)).toBeUndefined();
    else {
      const live = readFileSync(path);
      expect(() => store.restoreRecovery(path)).toThrow('--at');
      expect(readFileSync(path)).toEqual(live);
      expect(readFileSync(join(log.directory, warning.restoreHash!))).toEqual(pinned);
      store.acceptRecovery(path);
      expect(store.recovery(path)).toBeUndefined();
    }
  } finally { vi.useRealTimers(); }
});

it.each(['lost', 'removed'])('checks a different project retained only in a daily backup: %s', async mode => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-11-01T10:00:00Z'));
    const home = Home.sandbox(storeRoot());
    const store = new HomeStore(home);
    const path = home.workspaceConfig;
    const first = { id: 'one', root: '/one' };
    const second = { id: 'two', root: '/two', name: 'two', source: 'local', addedAt: 'then', lastOpenedAt: 'then' };
    Home.seed(home, path, { projects: [first] });
    store.writeJson(path, { projects: [], removedProjects: [first] });
    const log = new VersionLog(home.config, 'config.json');
    const warning = log.reset()!;
    store.writeJson(path, { projects: [second], removedProjects: [first] });
    const removedProjects = mode === 'lost' ? [first] : [first, second];
    store.writeJson(path, { projects: [], removedProjects });
    vi.setSystemTime(new Date('2026-11-02T10:00:00Z'));
    for (let setting = 0; setting < 21; setting++) store.writeJson(path, { projects: [], removedProjects, setting });
    log.setRecord('RESET', warning); // Upgrade with the first removal warning still present.
    if (mode === 'removed') expect(store.recovery(path)).toBeUndefined();
    else {
      const live = readFileSync(path);
      await expect(restoreBackup('config.json', undefined, home)).rejects.toThrow('--at');
      expect(getHomeRecovery(home).files).toContainEqual(expect.objectContaining({ file: 'config.json', reason: 'reset', canRestore: false }));
      await expect(restoreHomeRecovery(home, 'config.json', warning.detectedAt)).rejects.toThrow('--at');
      expect(readFileSync(path)).toEqual(live);
      expect(log.reset()).toEqual({ ...warning, ambiguous: true });
      await restoreBackup('config.json', '2026-11-01T23:59:59Z', home);
      expect(JSON.parse(readFileSync(path, 'utf8')).projects).toMatchObject([{ id: 'two', root: '/two' }]);
      expect(store.recovery(path)).toBeUndefined();
    }
  } finally { vi.useRealTimers(); }
});

it('does not replay a resolved loss after restoring and deliberately removing the same project', () => {
  const home = Home.sandbox(storeRoot());
  const store = new HomeStore(home);
  const project = { id: 'one', root: '/one' };
  Home.seed(home, home.workspaceConfig, { projects: [project] });
  store.writeJson(home.workspaceConfig, { projects: [] });
  store.restoreRecovery(home.workspaceConfig);
  store.writeJson(home.workspaceConfig, { projects: [], removedProjects: [project] });
  expect(store.recovery(home.workspaceConfig)).toBeUndefined();
});

it('keeps acceptance across settings writes to an empty registry and still detects a later real reset', () => {
  const home = Home.sandbox(storeRoot());
  const store = new HomeStore(home);
  Home.seed(home, home.workspaceConfig, { projects: [] });
  Home.seed(home, `${home.workspaceConfig}.bak`, { projects: [{ id: 'historical', root: '/historical' }] });
  expect(getHomeRecovery(home).files).toHaveLength(1);
  acceptHomeRecovery(home, 'config.json');
  store.writeJson(home.workspaceConfig, { projects: [], settingsChanged: true });
  expect(getHomeRecovery(home)).toEqual({ files: [] });
  store.writeJson(home.workspaceConfig, { projects: [{ id: 'new', root: '/new' }] });
  store.writeJson(home.workspaceConfig, { projects: [], settingsChanged: 'again' });
  expect(getHomeRecovery(home).files).toContainEqual(expect.objectContaining({ file: 'config.json', reason: 'reset' }));
});

it.each(['projects', 'accounts'] as const)('preserves a later %s reset when a crash leaves an earlier empty acceptance', async key => {
  const home = Home.sandbox(storeRoot());
  const path = key === 'projects' ? home.workspaceConfig : home.agentAccounts;
  const file = key === 'projects' ? 'config.json' : 'agent-accounts.json';
  const store = new HomeStore(home);
  Home.seed(home, path, { [key]: [] });
  store.acceptOutsideWrite(path);
  vi.spyOn(VersionLog.prototype, 'clearRecovery').mockImplementationOnce(() => { throw new Error('crash before acceptance advances'); });
  expect(() => store.writeJson(path, { [key]: [{ id: 'preserved' }] })).toThrow('crash');
  vi.restoreAllMocks();
  const original = readFileSync(path);
  store.writeJson(path, { [key]: [] });
  const incident = getHomeRecovery(home).files.find(entry => entry.file === file)!;
  expect(incident).toMatchObject({ reason: 'reset', canRestore: true });
  store.writeJson(path, { [key]: [], settingsChanged: true });
  expect(getHomeRecovery(home).files).toContainEqual(incident);
  await restoreHomeRecovery(home, file, incident.detectedAt);
  expect(readFileSync(path)).toEqual(original);
  expect(getHomeRecovery(home)).toEqual({ files: [] });
});

it.each(['missing', 'corrupt'] as const)('invalidates cached restore availability when pinned content becomes %s', async fault => {
  const home = Home.sandbox(storeRoot());
  Home.seed(home, home.workspaceUiState, { saved: true });
  writeFileSync(home.workspaceUiState, '{"outside":true}'); // Deliberate outside writer creates the recovery incident.
  expect(getHomeRecovery(home).files).toContainEqual(expect.objectContaining({ file: 'ui-state.json', canRestore: true }));
  getHomeRecovery(home); // Cache the available pinned target before changing its bytes.
  const directory = join(home.state, '.versions', 'ui-state.json');
  const flag = JSON.parse(readFileSync(join(directory, 'OUTSIDE'), 'utf8')) as { restoreHash: string };
  const pinned = join(directory, flag.restoreHash);
  if (fault === 'missing') rmSync(pinned);
  else writeFileSync(pinned, Buffer.alloc(readFileSync(pinned).length, 120)); // Same-size in-place corruption must invalidate the cached target.
  expect(getHomeRecovery(home).files).toContainEqual(expect.objectContaining({ file: 'ui-state.json', reason: 'outside-write', canRestore: false }));
  await expect(restoreHomeRecovery(home, 'ui-state.json')).rejects.toThrow(/Missing or corrupt pinned/);
  expect(readFileSync(home.workspaceUiState, 'utf8')).toBe('{"outside":true}');
  acceptHomeRecovery(home, 'ui-state.json');
  expect(getHomeRecovery(home)).toEqual({ files: [] });
});

it('refreshes config.json.bak when restoring a registry reset after its normal writer empties both files', async () => {
  const home = Home.sandbox(storeRoot());
  await mergeWriteWorkspaceConfig(config => { config.projects.push({ id: 'saved', root: '/saved', name: 'Saved', addedAt: '', lastOpenedAt: '', source: 'local' }); }, home);
  await mergeWriteWorkspaceConfig(config => { config.projects = []; }, home);
  expect(JSON.parse(readFileSync(`${home.workspaceConfig}.bak`, 'utf8')).projects).toEqual([]);
  await restoreHomeRecovery(home, 'config.json');
  const restored = JSON.parse(readFileSync(home.workspaceConfig, 'utf8')) as { projects: Array<{ id: string }> };
  expect(restored.projects.map(project => project.id)).toEqual(['saved']);
  expect(JSON.parse(readFileSync(`${home.workspaceConfig}.bak`, 'utf8'))).toEqual(restored);
  expect(getHomeRecovery(home)).toEqual({ files: [] });
});

it('invalidates the metadata cache when an outside write preserves file size and mtime', () => {
  const home = Home.sandbox(storeRoot());
  Home.seedBytes(home, home.workspaceUiState, Buffer.from('{"value":"old"}'));
  getHomeRecovery(home);
  getHomeRecovery(home);
  const before = statSync(home.workspaceUiState);
  writeFileSync(home.workspaceUiState, '{"value":"new"}'); // Deliberate outside write preserves the serialized size.
  utimesSync(home.workspaceUiState, before.atime, before.mtime); // A restored mtime must not hide the changed ctime.
  expect(getHomeRecovery(home).files).toContainEqual(expect.objectContaining({ file: 'ui-state.json', reason: 'outside-write' }));
});

it('publishes acceptance from another process when only its journal changes', async () => {
  const home = Home.sandbox(storeRoot());
  Home.seed(home, home.workspaceUiState, { initial: true });
  writeFileSync(home.workspaceUiState, '{"accepted":true}'); // Deliberate outside write is accepted by the other process below.
  getHomeRecovery(home);
  getHomeRecovery(home);
  let initial!: () => void;
  const ready = new Promise<void>(resolve => { initial = resolve; });
  let accepted!: () => void;
  const resolved = new Promise<void>(resolve => { accepted = resolve; });
  const unsubscribe = subscribeHomeRecovery(home, () => {
    const snapshot = getHomeRecovery(home);
    initial();
    if (snapshot.files.length === 0) accepted();
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await ready;
    const before = statSync(home.workspaceUiState).mtimeMs;
    execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
      'const { HomeStore } = await import(process.argv[1]); const { Home } = await import(process.argv[4]); new HomeStore(Home.sandbox(process.argv[2])).acceptOutsideWrite(process.argv[3]);',
      new URL('./store.ts', import.meta.url).href, home.rootOverride ?? home.root, home.workspaceUiState, new URL('./home.ts', import.meta.url).href]);
    await Promise.race([resolved, new Promise<never>((_, reject) => {
      // bound: fs.watch must publish the other process's completed journal-only acceptance; the timeout guards a missing signal.
      timeout = setTimeout(() => reject(new Error('No journal-only acceptance signal')), 5000);
    })]);
    expect(statSync(home.workspaceUiState).mtimeMs).toBe(before);
    expect(readFileSync(home.workspaceUiState, 'utf8')).toBe('{"accepted":true}');
    expect(getHomeRecovery(home)).toEqual({ files: [] });
  } finally {
    if (timeout) clearTimeout(timeout);
    unsubscribe();
  }
});

it('keeps an accepted empty registry clear after a settings commit crashes before acceptance metadata advances', () => {
  const home = Home.sandbox(storeRoot());
  const store = new HomeStore(home);
  Home.seed(home, home.workspaceConfig, { projects: [] });
  Home.seed(home, `${home.workspaceConfig}.bak`, { projects: [{ id: 'stale', root: '/stale' }] });
  expect(getHomeRecovery(home).files).toHaveLength(1);
  acceptHomeRecovery(home, 'config.json');
  vi.spyOn(VersionLog.prototype, 'clearRecovery').mockImplementationOnce(() => { throw new Error('crash after primary commit'); });
  expect(() => store.writeJson(home.workspaceConfig, { projects: [], changedPreference: true })).toThrow('crash after primary commit');
  vi.restoreAllMocks();
  expect(JSON.parse(readFileSync(home.workspaceConfig, 'utf8'))).toEqual({ projects: [], changedPreference: true });
  expect(getHomeRecovery(home)).toEqual({ files: [] });
  store.writeJson(home.workspaceConfig, { projects: [{ id: 'later', root: '/later' }] });
  store.writeJson(home.workspaceConfig, { projects: [] });
  expect(getHomeRecovery(home).files).toContainEqual(expect.objectContaining({ file: 'config.json', reason: 'reset' }));
});

it('keeps an earlier unresolved reset after restoring a later outside write', async () => {
  const home = Home.sandbox(storeRoot());
  Home.seed(home, home.workspaceConfig, { projects: [{ id: 'kept', root: '/kept' }] });
  await mergeWriteWorkspaceConfig(config => { config.projects = []; }, home);
  writeFileSync(home.workspaceConfig, '{"outside":true}'); // A separate incident follows the unresolved reset.
  expect(getHomeRecovery(home).files).toContainEqual(expect.objectContaining({ file: 'config.json', reason: 'outside-write' }));
  await restoreHomeRecovery(home, 'config.json');
  expect(getHomeRecovery(home).files).toContainEqual(expect.objectContaining({ file: 'config.json', reason: 'reset' }));
  await restoreHomeRecovery(home, 'config.json');
  expect(JSON.parse(readFileSync(home.workspaceConfig, 'utf8')).projects).toContainEqual(expect.objectContaining({ id: 'kept' }));
  expect(getHomeRecovery(home)).toEqual({ files: [] });
});

it.each(['restore', 'accept'] as const)('makes a repeated %s after a lost response a no-op', async action => {
  const home = Home.sandbox(storeRoot());
  Home.seed(home, home.workspaceUiState, { original: true });
  writeFileSync(home.workspaceUiState, '{"outside":true}'); // Deliberate outside write creates one incident.
  const incident = getHomeRecovery(home).files[0]!;
  const resolve = action === 'restore' ? restoreHomeRecovery : acceptHomeRecovery;
  await resolve(home, incident.file, incident.detectedAt);
  const committed = readFileSync(home.workspaceUiState);
  const modified = statSync(home.workspaceUiState).mtimeMs;
  await resolve(home, incident.file, incident.detectedAt); // Retry after the first response was lost.
  expect(readFileSync(home.workspaceUiState)).toEqual(committed);
  expect(statSync(home.workspaceUiState).mtimeMs).toBe(modified);
  expect(getHomeRecovery(home)).toEqual({ files: [] });
});

it.each(['restore', 'accept'] as const)('refuses a stale second cockpit %s for a newer incident', async action => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-11-07T09:00:00Z'));
    const home = Home.sandbox(storeRoot());
    Home.seed(home, home.workspaceUiState, { original: true });
    writeFileSync(home.workspaceUiState, '{"outside":"first"}'); // Deliberate first incident.
    const old = getHomeRecovery(home).files[0]!;
    await restoreHomeRecovery(home, old.file, old.detectedAt);
    vi.setSystemTime(new Date('2026-11-07T09:00:01Z'));
    const newer = '{"outside":"second"}';
    writeFileSync(home.workspaceUiState, newer); // A separate incident follows the first resolution.
    const current = getHomeRecovery(home).files[0]!;
    expect(current.detectedAt).not.toBe(old.detectedAt);
    const resolve = action === 'restore' ? restoreHomeRecovery : acceptHomeRecovery;
    await expect(async () => { await resolve(home, old.file, old.detectedAt); }).rejects.toThrow('Recovery incident changed');
    expect(readFileSync(home.workspaceUiState, 'utf8')).toBe(newer);
    expect(getHomeRecovery(home).files).toEqual([current]);
  } finally { vi.useRealTimers(); }
});
