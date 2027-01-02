import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Home } from '../home/home.ts';
import { cleanStoreRoots, storeRoot } from '../home/store.testkit.ts';
import { beginArrival, registerAdmission, recoveryOrder, retireArrival, closeMaintenance, reopenMaintenance, maintenanceAttempt, dispatchPermit, setAdmissionPort } from './maintenance-admission.ts';
import { beginPackageActivity } from './maintenance-packages.ts';

afterEach(cleanStoreRoots);
const close = (home: Home) => closeMaintenance(home, 4101, 'test-operation');

it('fences the target and unattached callers, not another instance; stale owners cannot reopen', () => {
  const home = Home.sandbox(storeRoot());
  const target = { home, store: {} };
  const sibling = { home, store: {} };
  setAdmissionPort(target.store, 'http://localhost:4101');
  setAdmissionPort(sibling.store, 'http://localhost:4102');
  const permit = dispatchPermit(target)!;
  expect(() => close(home)).toThrow();
  permit.release();
  const first = close(home);
  expect(dispatchPermit(target)).toBeUndefined();
  expect(dispatchPermit({ home, store: {} })).toBeUndefined();
  dispatchPermit(sibling)!.release();
  reopenMaintenance(home, first);
  const next = close(home);
  expect(() => reopenMaintenance(home, first)).toThrow();
  expect(maintenanceAttempt(home)).toEqual(next);
  reopenMaintenance(home, next);
});

it('protects either shared package root even when the state roots differ', () => {
  const home = Home.sandbox(storeRoot());
  const other = Home.sandbox(storeRoot());
  for (const shared of [ { installedPlugins: other.installedPlugins, pluginsManifest: home.pluginsManifest }, { pluginsManifest: other.pluginsManifest, installedPlugins: home.installedPlugins } ]) {
    const activity = beginPackageActivity(shared);
    expect(() => close(home)).toThrow();
    activity.release();
    const gate = close(home);
    expect(() => beginPackageActivity(shared)).toThrow();
    beginPackageActivity(other).release();
    reopenMaintenance(home, gate);
  }
});

it('survives repeated controller exit and excludes a different process until verified release', () => {
  const root = storeRoot();
  const home = Home.sandbox(root);
  const child = (body: string) => {
    const source = `import { Home } from '${new URL('../home/home.ts', import.meta.url).href}';
    import { closeMaintenance, maintenanceAttempt, dispatchPermit } from '${new URL('./maintenance-admission.ts', import.meta.url).href}';
    import { beginPackageActivity } from '${new URL('./maintenance-packages.ts', import.meta.url).href}';
    const home = Home.sandbox(process.argv[1]); ${body}`;
    const result = spawnSync(process.execPath, ['--import','tsx','--input-type=module', '-e', source, root], { encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
  };
  child('beginPackageActivity(home)');
  child(`closeMaintenance(home, 4101, 'test-operation')`);
  const attempt = maintenanceAttempt(home)!;
  for (let i = 0; i < 2; i++) {
    child(`if (!maintenanceAttempt(home) || dispatchPermit({ home, store: {} })) process.exit(1);`);
    expect(maintenanceAttempt(home)).toEqual(attempt);
    expect(() => beginPackageActivity(home)).toThrow();
  }
  reopenMaintenance(home, attempt);
  child('beginPackageActivity(home).release()');
});

it('refuses corrupt coordination state instead of manufacturing an idle result', () => {
  const home = Home.sandbox(storeRoot());
  const attempt = close(home);
  writeFileSync(join(home.state, '.maintenance', 'gate.db'), 'not sqlite');
  expect(() => maintenanceAttempt(home)).toThrow();
  expect(() => reopenMaintenance(home, attempt)).toThrow();
  expect(() => close(home)).toThrow();
});

it('never reaps malformed package claims or a failed process probe', () => {
  const home = Home.sandbox(storeRoot());
  beginPackageActivity(home);
  const db = new DatabaseSync(join(home.config, '.maintenance', 'gate.db'));
  try {
    const body = String(db.prepare('SELECT body FROM tickets').get()!.body);
    for (const patch of [{ port: 4102 }, { startToken: '' }, { pid: 4294967297 }]) {
      db.prepare('UPDATE tickets SET body=?').run(JSON.stringify({ ...JSON.parse(body), ...patch }));
      expect(() => close(home)).toThrow(/invalid|unknown|too big|too small/i);
    }
    db.prepare('UPDATE tickets SET body=?').run(body);
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error(), { code: 'EINVAL' }); });
    try { expect(() => close(home)).toThrow(/package activity/); } finally { probe.mockRestore(); }
  } finally { db.close(); }
});

it('routes default listener ports and treats unknown routing as a crossing', () => {
  const home = Home.sandbox(storeRoot());
  const target = { home, store: {} };
  for (const [origin, port] of [['http://localhost:80', 80], ['https://localhost:443', 443]] as const) {
    setAdmissionPort(target.store, origin);
    const sibling = close(home);
    dispatchPermit(target)!.release();
    reopenMaintenance(home, sibling);
    const gate = closeMaintenance(home, port, 'default');
    expect(dispatchPermit(target)).toBeUndefined();
    setAdmissionPort(target.store, 'unknown://listener:4102');
    expect(dispatchPermit(target)).toBeUndefined();
    reopenMaintenance(home, gate);
  }
});

it('does not reinitialize missing state protection as first use', () => {
  const home = Home.sandbox(storeRoot());
  close(home);
  rmSync(join(home.state, '.maintenance'), { recursive: true });
  expect(() => dispatchPermit({ home, store: {} })).toThrow();
});

it('orders prior work, closed arrivals and later open arrivals across an interrupted drain', () => {
  const home = Home.sandbox(storeRoot());
  const target = { home, store: {} };
  registerAdmission(target.store, home);
  const accept = (id: string) => {
    const arrival = beginArrival(target);
    try { arrival.accepted(id); } finally { arrival.release(); }
  };
  accept('before');
  const attempt = close(home);
  accept('closed');
  reopenMaintenance(home, attempt);
  accept('after');
  // Continue retains its old task creation date. Acceptance determines its queue position.
  const rows = [
    { id: 'legacy', createdAt: '2026-01-01' },
    { id: 'before', createdAt: '2026-03-01' },
    { id: 'closed', createdAt: '2026-02-01' },
    { id: 'after', createdAt: '2026-04-01' },
  ];
  for (let restart = 0; restart < 2; restart++) {
    expect([...rows].reverse().sort(recoveryOrder(target.store)).map(row => row.id))
      .toEqual(['legacy', 'before', 'closed', 'after']);
  }
});

it('keeps deferred order and never retires a replacement accepted during a stale queue read', () => {
  const home = Home.sandbox(storeRoot());
  const target = { home, store: {} };
  registerAdmission(target.store, home);
  const accept = (id: string) => {
    const crossing = beginArrival(target);
    try { crossing.accepted(id); } finally { crossing.release(); }
  };
  const gate = close(home);
  accept('older');
  accept('newer');
  reopenMaintenance(home, gate);
  dispatchPermit(target)!.release();
  const order = () => ['newer', 'older'].map(id => ({ id, createdAt: '' })).sort(recoveryOrder(target.store)).map(row => row.id);
  expect(order()).toEqual(['older', 'newer']);
  retireArrival({ home, store: { maintenance: { leftQueue: () => {
    close(home);
    accept('older');
    return true;
  } } } }, 'older');
  expect(order()).toEqual(['newer', 'older']);
});
