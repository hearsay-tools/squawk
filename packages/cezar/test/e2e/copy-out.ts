import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { npmInstall, npmPack } from './npm.ts';

const execFile = promisify(execFileCallback);
const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

export interface PluginsJson {
  folders: string[];
  loaded: Array<{ name: string; source: string; path: string; version?: string; contributions: { runners: string[]; cliCommands: string[] } }>;
  failed: Array<{ name: string; source: string; path: string; reason: string; error: string }>;
}

/** Fail if `dir` or any directory above it contains (or is) a `node_modules` folder. */
export function assertNoNodeModulesAncestor(dir: string): void {
  let current = existsSync(dir) ? realpathSync(dir) : resolve(dir);
  while (true) {
    assert.notEqual(basename(current), 'node_modules', `Plugin folder sits inside node_modules: ${current}`);
    const candidate = join(current, 'node_modules');
    assert.equal(existsSync(candidate), false, `Found node_modules above plugin folder: ${candidate}`);
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

export function cleanChildEnv(homeDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(([name]) =>
      !['VITEST', 'NODE_TEST_CONTEXT', 'JEST_WORKER_ID', 'NODE_OPTIONS', 'NODE_PATH'].includes(name)
      && !name.startsWith('STRYKER_')
      && !/^(?:CEZ|HSQ)_/i.test(name)),
  );
  return { ...base, NODE_OPTIONS: '', NODE_PATH: '', HSQ_HOME: homeDir, ...extra };
}

export async function installTarball(root: string): Promise<string> {
  const packDir = join(root, 'pack');
  await mkdir(packDir);
  const record = npmPack(packageDir, packDir);

  const consumerDir = join(root, 'consumer');
  await mkdir(consumerDir);
  await writeFile(join(consumerDir, 'package.json'), '{"private":true}\n', 'utf8');
  await npmInstall(consumerDir, [join(packDir, record.filename)]);
  return join(consumerDir, 'node_modules', '@wjarka', 'cezarion');
}

export async function initFixtureRepo(repoDir: string, runnerIds: readonly string[]): Promise<void> {
  await mkdir(join(repoDir, '.ai/squawk/workflows'), { recursive: true });
  await execFile('git', ['init', '--initial-branch=main'], { cwd: repoDir });
  await writeFile(join(repoDir, 'README.md'), '# Copy-out fixture\n', 'utf8');
  for (const id of runnerIds) {
    const yaml = `name: copy-out-${id}\ndescription: Copy-out dry run for ${id}\nsteps:\n  - id: work\n    name: Work\n    runner: ${id}\n    prompt: "{{task}}"\n`;
    await writeFile(join(repoDir, '.ai/squawk/workflows', `copy-out-${id}.yaml`), yaml, 'utf8');
  }
  await execFile('git', ['add', '.'], { cwd: repoDir });
  await execFile(
    'git',
    ['-c', 'user.name=Squawk CI', '-c', 'user.email=ci@example.invalid', 'commit', '-m', 'fixture'],
    { cwd: repoDir },
  );
}
