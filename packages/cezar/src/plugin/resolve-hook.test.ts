import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => { vi.doUnmock('node:module'); vi.resetModules(); });

it('names index.ts next to a source module and index.js next to a built one', async () => {
  const { runningPluginEntryUrl } = await import('./resolve-hook.ts');
  // Built from a native path, so the URLs carry a drive letter on Windows.
  const url = (...parts: string[]) => pathToFileURL(join(sep, ...parts)).href;
  expect(runningPluginEntryUrl(url('repo', 'src', 'plugin', 'resolve-hook.ts'))).toBe(url('repo', 'src', 'plugin', 'index.ts'));
  expect(runningPluginEntryUrl(url('lib', 'squawk', 'dist', 'plugin', 'resolve-hook.js'))).toBe(url('lib', 'squawk', 'dist', 'plugin', 'index.js'));
  expect(runningPluginEntryUrl()).toBe(new URL('./index.ts', import.meta.url).href);
});

it.each(['ts', 'js'])('resolves only public contract modules before load in a .%s install', async extension => {
  const { resolvePluginEntry } = await import('./resolve-hook.ts');
  const root = '@hearsay-tools/squawk/plugin/contract';
  const hook = new URL(`./resolve-hook.${extension}`, import.meta.url).href;
  for (const name of ['activity', 'run-predicates']) {
    const path = extension === 'ts' ? `../../../contract/src/${name}.ts` : '../contract/index.js';
    expect(resolvePluginEntry(`${root}/${name}`, hook)).toBe(new URL(path, hook).href);
  }
  for (const name of ['attention-constants', 'project-limits', 'automation-constants', 'automation-schedule-math', 'reports-constants', 'zoned-time']) {
    const path = extension === 'ts' ? `../../../contract/src/${name}.ts` : `../contract/pure/${name}.js`;
    expect(resolvePluginEntry(`${root}/${name}`, hook)).toBe(new URL(path, hook).href);
  }
  for (const name of ['ask-schema', 'per-runner-optional-strings', 'utf8', 'index', 'activity.test', 'test-factories.testkit',
    'missing', 'constructor', 'activity.ts', '', '..', '/activity', 'x/../activity', '..\\activity', '%2e%2e%2factivity']) {
    expect(() => resolvePluginEntry(`${root}/${name}`, hook)).toThrow('Cannot import');
  }
});

it('resolves both public test kits to the running build, and refuses the browser kit in a source checkout', async () => {
  const { resolvePluginEntry } = await import('./resolve-hook.ts');
  const built = new URL('./resolve-hook.js', import.meta.url).href;
  const source = new URL('./resolve-hook.ts', import.meta.url).href;
  expect(resolvePluginEntry('@hearsay-tools/squawk/plugin/test', built)).toBe(new URL('./test-kit.js', built).href);
  expect(resolvePluginEntry('@hearsay-tools/squawk/plugin/test', source)).toBe(new URL('./test-kit.ts', source).href);
  expect(resolvePluginEntry('@hearsay-tools/squawk/cockpit-kit/test', built)).toBe(new URL('../cockpit-kit-test.js', built).href);
  expect(() => resolvePluginEntry('@hearsay-tools/squawk/cockpit-kit/test', source)).toThrow('only a built Squawk has it');
  for (const other of ['cockpit-kit', 'cockpit-kit/test/', 'cockpit-kit/shared', 'plugin/test-kit', 'plugin/test/x']) {
    expect(() => resolvePluginEntry(`@hearsay-tools/squawk/${other}`, built), other).toThrow('a plugin imports Squawk only from');
  }
});

it('registers the hook once per process and maps only the allowlisted plugin entries', async () => {
  vi.resetModules();
  const registerHooks = vi.fn();
  vi.doMock('node:module', async original => ({ ...await original<typeof import('node:module')>(), registerHooks }));
  const { installPluginResolveHook, runningPluginEntryUrl, PLUGIN_ENTRY_SUBPATHS } = await import('./resolve-hook.ts');
  installPluginResolveHook();
  installPluginResolveHook();
  expect(registerHooks).toHaveBeenCalledOnce();
  const { resolve } = registerHooks.mock.calls[0]![0] as { resolve: (specifier: string, context: object, next: (specifier: string, context: object) => unknown) => unknown };
  const next = vi.fn(() => ({ url: 'file:///next' }));
  for (const [specifier, stem] of Object.entries(PLUGIN_ENTRY_SUBPATHS)) {
    expect(resolve(specifier, {}, next)).toEqual({ url: runningPluginEntryUrl(undefined, stem), shortCircuit: true });
  }
  expect(resolve('@hearsay-tools/squawk/plugin/contract/activity', {}, next)).toEqual({
    url: new URL('../../../contract/src/activity.ts', import.meta.url).href, shortCircuit: true,
  });
  expect(next).not.toHaveBeenCalled();
  for (const other of ['@hearsay-tools/squawk', '@hearsay-tools/squawk/plugin/runner-kit', '@hearsay-tools/squawk/app-type']) {
    expect(() => resolve(other, {}, next)).toThrow(`Cannot import ${other}: a plugin imports Squawk only from @hearsay-tools/squawk/plugin (or its documented kit subpaths).`);
  }
  expect(next).not.toHaveBeenCalled();
  expect(resolve('@hearsay-tools/squawk-extra', {}, next)).toEqual({ url: 'file:///next' });
  expect(resolve('zod', {}, next)).toEqual({ url: 'file:///next' });
  expect(next).toHaveBeenCalledWith('zod', {});
});

it('gives a plugin outside the repository the running copy of @hearsay-tools/squawk/plugin and refuses unknown subpaths', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'hsq-hook-plugin-'));
  try {
    mkdirSync(join(outside, 'plugin'));
    writeFileSync(
      join(outside, 'plugin', 'index.mjs'),
      "export { ForgeRateLimitedError, PrWaitError, productEnv, z } from '@hearsay-tools/squawk/plugin';\nexport { nativeMockPath, readNdjson } from '@hearsay-tools/squawk/plugin/runtime';\nexport { AcpEvents, AcpRpcError, AcpSession, AcpTransport } from '@hearsay-tools/squawk/plugin/acp';\nexport { artifactIndex, createProjectRoutes } from '@hearsay-tools/squawk/plugin/feature';\n",
    );
    writeFileSync(join(outside, 'plugin', 'subpath.mjs'), "export * from '@hearsay-tools/squawk/plugin/runner-kit';\n");
    const hook = pathToFileURL(fileURLToPath(new URL('./resolve-hook.ts', import.meta.url))).href;
    const entry = pathToFileURL(fileURLToPath(new URL('./index.ts', import.meta.url))).href;
    const runtime = pathToFileURL(fileURLToPath(new URL('./runtime.ts', import.meta.url))).href;
    const acp = pathToFileURL(fileURLToPath(new URL('./acp.ts', import.meta.url))).href;
    const plugin = pathToFileURL(join(outside, 'plugin', 'index.mjs')).href;
    const subpath = pathToFileURL(join(outside, 'plugin', 'subpath.mjs')).href;
    const script = `
      const { installPluginResolveHook } = await import(${JSON.stringify(hook)});
      installPluginResolveHook();
      const fromPlugin = await import(${JSON.stringify(plugin)});
      const running = await import(${JSON.stringify(entry)});
      const runningRuntime = await import(${JSON.stringify(runtime)});
      const runningAcp = await import(${JSON.stringify(acp)});
      const feature = await import(${JSON.stringify(new URL('./feature.ts', import.meta.url).href)});
      const parsed = fromPlugin.z.object({ id: fromPlugin.z.string() }).parse({ id: 'host-plugin' });
      const subpath = await import(${JSON.stringify(subpath)}).then(() => 'loaded', error => error.message);
      console.log(JSON.stringify({
        same: fromPlugin.productEnv === running.productEnv
          && typeof fromPlugin.ForgeRateLimitedError === 'function' && fromPlugin.ForgeRateLimitedError === running.ForgeRateLimitedError
          && typeof fromPlugin.PrWaitError === 'function' && fromPlugin.PrWaitError === running.PrWaitError
          && fromPlugin.z === running.z
          && fromPlugin.artifactIndex === feature.artifactIndex
          && fromPlugin.createProjectRoutes === feature.createProjectRoutes
          && fromPlugin.readNdjson === runningRuntime.readNdjson
          && fromPlugin.nativeMockPath === runningRuntime.nativeMockPath
          && fromPlugin.AcpSession === runningAcp.AcpSession
          && fromPlugin.AcpTransport === runningAcp.AcpTransport
          && fromPlugin.AcpEvents === runningAcp.AcpEvents
          && fromPlugin.AcpRpcError === runningAcp.AcpRpcError,
        parsed,
        subpath,
      }));
    `;
    // bound: a cold tsx start loads the runner kit; the default test timeout is the hang guard.
    const { stdout } = await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { cwd: fileURLToPath(new URL('../..', import.meta.url)) });
    expect(JSON.parse(stdout.trim())).toEqual({
      same: true,
      parsed: { id: 'host-plugin' },
      subpath: 'Cannot import @hearsay-tools/squawk/plugin/runner-kit: a plugin imports Squawk only from @hearsay-tools/squawk/plugin (or its documented kit subpaths).',
    });
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});
