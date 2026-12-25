import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { installedPackage, PluginProjectError, readPluginProject, type PluginProject } from './plugin-project.ts';
import { npmInvocation, parsePluginSource, runCommand, stagePluginSource, type PluginSourceRequest } from './sources.ts';

// Import nothing here at run time: npm replaces the files of this Squawk while the command runs.

const SQUAWK = '@hearsay-tools/squawk';
/** The unpacked plugin is inside the plugin's folder, so that its Squawk imports find `node_modules`. */
const COMPAT_FOLDER = '.hsq-compat';
const GO_BACK = 'Run npm ci to go back to the Squawk of the lockfile.';

/** What `hsq plugins compat` was asked to test. Reading it changes nothing. */
export interface CompatRequest {
  readonly squawk: PluginSourceRequest;
  readonly plugin?: PluginSourceRequest;
}

/** Runs npm with `args` in the plugin's folder and shows its output. */
export type NpmRun = (root: string, args: readonly string[], env: NodeJS.ProcessEnv) => void;

const isTarball = (text: string) => /\.(?:tgz|tar\.gz)$/i.test(text);

export function compatRequest(squawk: string | undefined, plugin: string | undefined, cwd: string): CompatRequest {
  if (squawk === undefined) throw new Error('hsq plugins compat needs --squawk <version or .tgz file>');
  const request: CompatRequest = {
    squawk: parsePluginSource(isTarball(squawk) ? resolve(cwd, squawk) : `${SQUAWK}@${squawk}`, cwd),
    ...(plugin === undefined ? {} : { plugin: parsePluginSource(isTarball(plugin) ? resolve(cwd, plugin) : plugin, cwd) }),
  };
  if (request.plugin && request.plugin.kind !== 'npm' && request.plugin.kind !== 'tarball') {
    throw new Error(`--plugin "${plugin}" is not an npm package or a .tgz file`);
  }
  return request;
}

const runNpm: NpmRun = (root, args, env) => {
  const { command, args: argv } = npmInvocation(args);
  const { status, signal, error } = spawnSync(command, argv, { cwd: root, env, stdio: 'inherit' });
  if (error) throw error;
  if (status !== 0) throw new PluginProjectError(`npm ${args[0]} ${args[0] === 'run' ? args[1] : 'of Squawk'} ended with ${signal ?? `code ${status}`}`);
};

function assertScripts({ root, manifest }: PluginProject, names: readonly string[]): void {
  const scripts = (manifest.scripts ?? {}) as Readonly<Record<string, unknown>>;
  const missing = names.filter(name => typeof scripts[name] !== 'string');
  if (missing.length > 0) throw new PluginProjectError(`${join(root, 'package.json')} has no script ${missing.join(' and no script ')}`);
}

const specOf = (source: PluginSourceRequest) => source.kind === 'npm' ? source.spec : (source as { path: string }).path;

function installedSquawk(root: string): string {
  const folder = installedPackage(root, SQUAWK);
  if (folder === undefined) throw new PluginProjectError(`npm installed no Squawk for ${root}`);
  return (JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')) as { version: string }).version;
}

/** The environment of the plugin's tests: `HSQ_PLUGIN_DIR` names the package they test, if it is not the plugin's folder. */
async function testEnv(root: string, folder: string, plugin: PluginSourceRequest | undefined): Promise<NodeJS.ProcessEnv> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.HSQ_PLUGIN_DIR;
  if (!plugin) return env;
  mkdirSync(folder);
  writeFileSync(join(folder, '.gitignore'), '*\n');
  return { ...env, HSQ_PLUGIN_DIR: (await stagePluginSource(plugin, folder, { run: runCommand, env })).root };
}

/**
 * `hsq plugins compat`: run the script `test:built` of the plugin in `folder` with another Squawk,
 * on a new build or on a published package of the plugin.
 */
export async function testPluginCompat(folder: string, { squawk, plugin }: CompatRequest, print: (line: string) => void, npm: NpmRun = runNpm): Promise<void> {
  const project = readPluginProject(folder);
  const { root } = project;
  assertScripts(project, plugin ? ['test:built'] : ['build', 'test:built']);
  const unpacked = join(root, COMPAT_FOLDER);
  rmSync(unpacked, { recursive: true, force: true });
  try {
    const env = await testEnv(root, unpacked, plugin);
    print(`This replaces Squawk in ${join(root, 'node_modules')} with ${specOf(squawk)}. ${GO_BACK}`);
    try {
      npm(root, ['install', '--no-save', '--no-audit', '--no-fund', '--ignore-scripts', specOf(squawk)], env);
      print(`Squawk ${installedSquawk(root)}`);
      if (!plugin) npm(root, ['run', 'build'], env);
      npm(root, ['run', 'test:built'], env);
    } finally {
      print(`node_modules has another Squawk now. ${GO_BACK}`);
    }
  } finally {
    rmSync(unpacked, { recursive: true, force: true });
  }
}
