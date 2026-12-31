import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { bundledFeatureFolders } from '../plugin/bundled-features.ts';
import type { RunRecord } from '../runs/store.ts';
import { FAKE_FORGE_REMOTE, fakeForge, openedForge } from '../server/forge-fixture.testkit.ts';
import { readManifest } from '../worktree-manifest.testkit.ts';

const settings = '.claude/settings.local.json';
const memory = 'CLAUDE.local.md';
const localBytes = '{ "model": "local" }\n';
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

// Keep every other bundled feature, including the real owned-workspace provider.
async function boot(root: string, present: boolean) {
  vi.resetModules();
  const { bootRuntime } = await import('../boot.ts');
  if (present) await bootRuntime();
  else {
    const dir = join(root, 'features');
    for (const { id, entry } of bundledFeatureFolders()) {
      if (id === 'activity' || id === 'preview') continue;
      mkdirSync(join(dir, id), { recursive: true });
      writeFileSync(join(dir, id, 'index.mjs'), `export { default } from ${JSON.stringify(pathToFileURL(entry).href)};\n`);
    }
    await bootRuntime({ bundledFeaturesDir: dir });
  }
  const { pluginLoadReport } = await import('../plugin/loader.ts');
  const loaded = pluginLoadReport().loaded.map(plugin => plugin.name);
  expect(loaded).toContain('workers');
  for (const id of ['activity', 'preview']) expect(loaded.includes(id)).toBe(present);
}

async function saveSettings(repo: string, home: string) {
  const { readConfigFile, writeConfigFile } = await import('../agent-config/files.ts');
  const { readAgentModelSettings } = await import('../agent-config/models.ts');
  const env = { HOME: home };
  appendFileSync(join(repo, '.git/info/exclude'), `\n${settings}\n${memory}\n`);
  const saved = await writeConfigFile('claude.local.settings', localBytes, null, repo, env);
  expect(saved).toMatchObject({ ok: true, read: { path: join(repo, settings), content: localBytes } });
  if (!saved?.ok) throw new Error('Settings write failed');
  expect(await readConfigFile('claude.local.settings', repo, env)).toEqual(saved.read);
  await writeConfigFile('codex.user.config', 'model = "default"\nmodel_provider = "custom"\n', null, repo, env);
  await writeConfigFile('codex.project.config', 'model = "project"\n', null, repo, env);
  expect(await readAgentModelSettings('codex', repo, env)).toEqual({ provider: 'custom', model: 'custom/project' });
}

async function checkSeed(repo: string, dir: string) {
  const { seedAgentConfigLocalLayer } = await import('../agent-config/seed.ts');
  expect(readFileSync(join(dir, settings), 'utf8')).toBe(localBytes);
  const seed = async () => (await readManifest(dir))?.entries.filter(entry => entry.writer === 'seed');
  expect(await seed()).toMatchObject([{ path: settings, source: 'claude.local.settings' }]);
  // An explicit attachment wins even when the manifest would allow a refresh.
  writeFileSync(join(repo, settings), '{"model":"new"}');
  expect(await seedAgentConfigLocalLayer(repo, dir, {}, new Set([settings]))).toEqual([]);
  expect(readFileSync(join(dir, settings), 'utf8')).toBe(localBytes);
  writeFileSync(join(dir, settings), '{"model":"edited"}');
  writeFileSync(join(repo, memory), 'project');
  writeFileSync(join(dir, memory), 'attachment');
  expect(await seedAgentConfigLocalLayer(repo, dir, {}, new Set([memory]))).toEqual([]);
  expect(readFileSync(join(dir, memory), 'utf8')).toBe('attachment');
  expect(readFileSync(join(dir, settings), 'utf8')).toBe('{"model":"edited"}');
  // Forgetting the only owned file removes an otherwise empty manifest.
  expect(await seed() ?? []).toEqual([]);
  git(repo, 'add', '-f', memory);
  rmSync(join(dir, memory));
  expect(await seedAgentConfigLocalLayer(repo, dir, {})).toEqual([]);
}

function checkCommit(dir: string, branch: string, reason: string, content: string) {
  expect(git(dir, 'log', '-1', '--format=%s', branch)).toBe(`squawk autosave (${reason})`);
  expect(git(dir, 'show', `${branch}:a.txt`)).toBe(content);
  expect(git(dir, 'show', ':a.txt')).toBe(content);
  expect(git(dir, 'status', '--porcelain')).toBe('');
  return git(dir, 'rev-parse', branch);
}

async function publish(run: RunRecord, remote: string) {
  const { createDraftPr } = await import('../server/draft-pr.ts');
  const { testHome } = await import('../home/test-home.testkit.ts');
  const dir = run.worktreePath!, branch = run.branch!;
  const forge = fakeForge();
  git(dir, 'init', '--bare', '-q', remote);
  git(dir, 'remote', 'add', 'origin', remote);
  const input = { run, projectForge: openedForge(forge, dir, FAKE_FORGE_REMOTE), project: { root: dir, dataDir: join(dir, '.ai/squawk'), home: testHome() }, note: () => undefined };
  const head = git(dir, 'rev-parse', branch);
  writeFileSync(join(dir, 'a.txt'), '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> other\n');
  expect(await createDraftPr(input)).toMatchObject({ ok: false, error: expect.stringContaining('unresolved merge conflicts') });
  expect(git(dir, 'rev-parse', branch)).toBe(head);
  expect(git(dir, 'show', ':a.txt')).toBe('continued');
  expect(git(dir, 'diff', '--name-only')).toBe('a.txt');
  writeFileSync(join(dir, 'a.txt'), 'publish');
  expect(await createDraftPr(input)).toMatchObject({ ok: true, dryRun: false });
  expect(git(remote, 'rev-parse', branch)).toBe(checkCommit(dir, branch, 'pre-PR', 'publish'));
}

it.each([true, false])('keeps task saves and native config with Preview and Activity loaded: %s', async present => {
  const root = mkdtempSync(join(tmpdir(), 'hsq-core-saves-'));
  try {
    await boot(root, present);
    await import('../core/created-runners.testkit.ts');
    const { withOwnedInputRun } = await import('../core/worker-parity-core.testkit.ts');
    // After the worker-parity testkit: it seals the launch parts this module's fixtures read.
    const { waitForProduct } = await import('./fixture-manager.testkit.ts');
    const { retainAutosaveCleanup, clearAutosaveCleanup } = await import('../autosave-cleanup.ts');
    const { deletionRefusal } = await import('../runs/removal-slots.ts');
    vi.stubEnv('HSQ_AUTOSAVE', '0');
    vi.stubEnv('HSQ_DRY_RUN', '0');
    await withOwnedInputRun('claude', 'baseline', async ({ repoRoot, manager, store, runId, restart }) => {
      await saveSettings(repoRoot, root);
      manager.enqueueOwnedRun(runId);
      await waitForProduct(manager, store, () => store.getRun(runId)?.status === 'waiting', 30_000);
      const run = store.getRun(runId)!;
      const dir = run.worktreePath!, branch = run.branch!;
      // The launch used the host login, so a later Agents login is not the author of its work.
      expect(run.agentsLogin).toBeNull();
      await checkSeed(repoRoot, dir);
      writeFileSync(join(dir, 'a.txt'), 'initial');
      expect(manager.finish(runId)).toBe(true);
      await waitForProduct(manager, store, () => !manager.isActive(runId), 30_000);
      const first = checkCommit(dir, branch, 'run finalize', 'initial');

      expect(manager.continueRun(runId, { text: 'mock:baseline' }).ok).toBe(true);
      await waitForProduct(manager, store, () => manager.isActive(runId) && store.getRun(runId)?.status === 'waiting', 30_000);
      writeFileSync(join(dir, 'a.txt'), 'continued');
      expect(manager.finish(runId)).toBe(true);
      await waitForProduct(manager, store, () => !manager.isActive(runId), 30_000);
      const second = checkCommit(dir, branch, 'turn end', 'continued');
      expect(git(dir, 'rev-parse', 'HEAD^')).toBe(first);

      // Recovery must keep both the saved refs and a live controller's cleanup hold.
      const dataDir = store.claims.sourceDataDir(runId);
      retainAutosaveCleanup(dataDir, runId, dir, 'still observing', { processes: [], groups: [], uncertain: false });
      const recovered = await restart();
      expect(deletionRefusal(runId, 'worktree', dataDir)).toBe('still observing');
      expect(recovered.manager.claimForPublish(runId)).toBeNull();
      expect(git(dir, 'rev-parse', branch)).toBe(second);
      expect(readFileSync(join(dir, settings), 'utf8')).toBe('{"model":"edited"}');
      clearAutosaveCleanup(dataDir, runId);
      expect(deletionRefusal(runId, 'worktree', dataDir)).toBeUndefined();
      const release = recovered.manager.claimForPublish(runId);
      expect(release).not.toBeNull();
      try { await publish(recovered.store.getRun(runId)!, join(root, 'origin.git')); }
      finally { release?.(); }
    });
  } finally {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  }
}, 90_000);
