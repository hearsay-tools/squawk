import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { Home } from '../home/home.ts';
import { cleanStoreRoots, storeRoot } from '../home/store.testkit.ts';
import { closeMaintenance, reopenMaintenance, maintenanceAttempt, dispatchPermit, setAdmissionPort } from './maintenance-admission.ts';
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
