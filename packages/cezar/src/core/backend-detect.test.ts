import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';
import './register-all-runners.testkit.ts';
import { productIdentity } from '../home/identity.ts';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { detectEnvironment, environmentStamp, probeRunner } from './backend-detect.ts';
import { runnerDefinition } from './runner-registry.ts';

// DetectEnvironment probes every registered runner.

const probePi = () => probeRunner('pi', runnerDefinition('pi').detection);

const runnerSettings = (...ids: string[]) => ['HSQ_DRY_RUN', ...ids.map((id) => `HSQ_${id}_BIN`)];
const clearRunnerSettings = (...ids: string[]) => { for (const key of runnerSettings(...ids)) vi.stubEnv(key, undefined); };

describe('probeRunner, over pi', () => {
  const saved = { dry: process.env.HSQ_DRY_RUN, pi: process.env.HSQ_PI_BIN, opencode: process.env.HSQ_OPENCODE_BIN };
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cez-probe-pi-'));
    delete process.env.HSQ_DRY_RUN;
    clearRunnerSettings('PI', 'OPENCODE');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const [key, value] of [['HSQ_DRY_RUN', saved.dry], ['HSQ_PI_BIN', saved.pi], ['HSQ_OPENCODE_BIN', saved.opencode]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('reports the mock as present under HSQ_DRY_RUN=1', async () => {
    process.env.HSQ_DRY_RUN = '1';
    await expect(probePi()).resolves.toEqual({ name: 'pi', available: true, version: `mock (${productIdentity().envPrefix}DRY_RUN=1)` });
  });

  it('reads the version from HSQ_PI_BIN', async () => {
    const bin = join(root, 'pi');
    writeFileSync(bin, '#!/bin/sh\necho pi/18.4.11\n');
    chmodSync(bin, 0o755);
    process.env.HSQ_PI_BIN = bin;
    await expect(probePi()).resolves.toMatchObject({ name: 'pi', available: true, version: 'pi/18.4.11' });
  });

  it('degrades to an optional-install hint when the binary is missing, and never spawns another runner', async () => {
    const otherMarker = join(root, 'opencode-was-spawned');
    const other = join(root, 'opencode');
    writeFileSync(other, `#!/bin/sh\ntouch ${otherMarker}\necho 1.0.0\n`);
    chmodSync(other, 0o755);
    process.env.HSQ_OPENCODE_BIN = other;
    process.env.HSQ_PI_BIN = join(root, 'nonexistent-pi');
    await expect(probePi()).resolves.toEqual({
      name: 'pi',
      available: false,
      hint: 'optional: install the pi CLI and log in to use the pi runner',
    });
    expect(existsSync(otherMarker)).toBe(false);
  });

  it('is one of the rows detectEnvironment reports', async () => {
    process.env.HSQ_DRY_RUN = '1';
    expect((await detectEnvironment()).find((row) => row.name === 'pi')).toMatchObject({ available: true });
  });
});

// hearsay-tools/cezarion#1042: codex and opencode were the only agent probes that still spawned
// their real CLI under HSQ_DRY_RUN=1, delaying every dry-run cockpit's banner by the slower of the two.
describe('detectEnvironment: codex and opencode probes', () => {
  const keys = ['HSQ_DRY_RUN', 'HSQ_CODEX_BIN', 'HSQ_OPENCODE_BIN', 'HSQ_CLAUDE_BIN', 'HSQ_PI_BIN', 'PATH'] as const;
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  let root: string;

  /** A fake CLI that records that it ran, then prints a version. */
  const fakeCli = (name: string, version: string) => {
    const bin = join(root, name);
    writeFileSync(bin, `#!/bin/sh\ntouch ${join(root, `${name}-was-spawned`)}\necho ${version}\n`);
    chmodSync(bin, 0o755);
    return bin;
  };
  const spawned = (name: string) => existsSync(join(root, `${name}-was-spawned`));

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cez-probe-agents-'));
    delete process.env.HSQ_DRY_RUN;
    clearRunnerSettings('CODEX', 'OPENCODE', 'CLAUDE', 'PI');
    process.env.HSQ_CODEX_BIN = fakeCli('codex', 'codex-cli 9.9.9');
    process.env.HSQ_OPENCODE_BIN = fakeCli('opencode', '8.8.8');
    // Keep the other agent probes off the host's real CLIs.
    for (const key of ['HSQ_CLAUDE_BIN', 'HSQ_PI_BIN'] as const) {
      process.env[key] = join(root, 'absent');
    }
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
    rmSync(root, { recursive: true, force: true });
  });

  it('reports one check for every runner, then gh and git', async () => {
    process.env.HSQ_DRY_RUN = '1';
    const rows = await detectEnvironment();
    expect(rows.map((row) => row.name)).toEqual([...BUILT_IN_RUNNER_IDS, 'gh', 'git']);
  });

  it('spawns neither CLI under HSQ_DRY_RUN=1 and reports both mocks present', async () => {
    process.env.HSQ_DRY_RUN = '1';
    // No override: the fakes are what `codex` and `opencode` would resolve to on PATH.
    delete process.env.HSQ_CODEX_BIN;
    delete process.env.HSQ_OPENCODE_BIN;
    process.env.PATH = `${root}:${saved.PATH ?? ''}`;
    const rows = await detectEnvironment();
    expect(spawned('codex')).toBe(false);
    expect(spawned('opencode')).toBe(false);
    expect(rows.find((row) => row.name === 'codex')).toEqual({ name: 'codex', available: true, version: `mock (${productIdentity().envPrefix}DRY_RUN=1)` });
    expect(rows.find((row) => row.name === 'opencode')).toEqual({ name: 'opencode', available: true, version: `mock (${productIdentity().envPrefix}DRY_RUN=1)` });
  });

  // The runners resolve HSQ_*_BIN before the bundled mock, so an override is what a
  // dry-run task would start, and the probe must check it.
  it('probes an explicit HSQ_CODEX_BIN / HSQ_OPENCODE_BIN even under HSQ_DRY_RUN=1', async () => {
    process.env.HSQ_DRY_RUN = '1';
    const rows = await detectEnvironment();
    expect(spawned('codex')).toBe(true);
    expect(spawned('opencode')).toBe(true);
    expect(rows.find((row) => row.name === 'codex')).toMatchObject({ available: true, version: 'codex-cli 9.9.9' });
    expect(rows.find((row) => row.name === 'opencode')).toMatchObject({ available: true, version: '8.8.8' });
  });

  it('reports a missing override as unavailable under HSQ_DRY_RUN=1', async () => {
    process.env.HSQ_DRY_RUN = '1';
    process.env.HSQ_CODEX_BIN = join(root, 'absent');
    process.env.HSQ_OPENCODE_BIN = join(root, 'absent');
    const rows = await detectEnvironment();
    expect(rows.find((row) => row.name === 'codex')).toMatchObject({ name: 'codex', available: false });
    expect(rows.find((row) => row.name === 'opencode')).toMatchObject({ name: 'opencode', available: false });
  });

  it('still spawns both and reads the real version without dry-run', async () => {
    const rows = await detectEnvironment();
    expect(spawned('codex')).toBe(true);
    expect(spawned('opencode')).toBe(true);
    expect(rows.find((row) => row.name === 'codex')).toEqual({
      name: 'codex', available: true, version: 'codex-cli 9.9.9', hint: 'if not authenticated, run `codex` once and log in',
    });
    expect(rows.find((row) => row.name === 'opencode')).toEqual({
      name: 'opencode', available: true, version: '8.8.8', hint: 'if no provider is configured, run `opencode` once to set one up',
    });
  });

  it('still reports a missing CLI as an optional install without dry-run', async () => {
    process.env.HSQ_CODEX_BIN = join(root, 'absent');
    process.env.HSQ_OPENCODE_BIN = join(root, 'absent');
    const rows = await detectEnvironment();
    expect(rows.find((row) => row.name === 'codex')).toMatchObject({ name: 'codex', available: false });
    expect(rows.find((row) => row.name === 'opencode')).toMatchObject({ name: 'opencode', available: false });
  });
});

describe('probeRunner: the Claude version banner', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cez-probe-claude-'));
    clearRunnerSettings('CLAUDE');
    for (const key of ['HSQ_DRY_RUN', 'HSQ_CLAUDE_BIN']) vi.stubEnv(key, undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  const probeClaude = (banner: string) => {
    const bin = join(root, 'claude');
    writeFileSync(bin, `#!/bin/sh\necho '${banner}'\n`);
    chmodSync(bin, 0o755);
    vi.stubEnv('HSQ_CLAUDE_BIN', bin);
    return probeRunner('claude', runnerDefinition('claude').detection);
  };

  it('accepts a binary that prints the Claude Code banner', async () => {
    await expect(probeClaude('2.1.0 (Claude Code)')).resolves.toEqual({
      name: 'claude', available: true, version: '2.1.0 (Claude Code)', hint: 'if not authenticated, run `claude` once and log in',
    });
  });

  it('refuses a binary whose version line is not a Claude banner', async () => {
    const check = await probeClaude('wrapper-tool unknown');
    expect(check).toMatchObject({ name: 'claude', available: false });
    expect(check.hint).toContain("doesn't look like Claude Code (got: wrapper-tool unknown)");
  });
});


it('accepts the Antigravity CLI by its bare version and its help, and refuses a look-alike', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-version-'));
  try {
    const cli = join(root, 'agy'); const ide = join(root, 'antigravity');
    writeFileSync(cli, '#!/bin/sh\nif [ "$1" = "--help" ]; then printf \'Usage of antigravity:\\n  acp  Start the Agent Client Protocol (ACP) stdio server\\n\'; else echo 1.5.14; fi\n', { mode: 0o755 });
    writeFileSync(ide, '#!/bin/sh\nif [ "$1" = "--help" ]; then echo "Usage: antigravity [options][paths...]"; else echo 1.5.14; fi\n', { mode: 0o755 });
    vi.stubEnv('HSQ_DRY_RUN', undefined);
    const detection = runnerDefinition('antigravity').detection;
    await expect(probeRunner('antigravity', { ...detection, binOverride: () => cli })).resolves.toMatchObject({ available: true, version: '1.5.14' });
    await expect(probeRunner('antigravity', { ...detection, binOverride: () => ide })).resolves.toMatchObject({ available: false });
  } finally { vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); }
});

// hearsay-tools/squawk#3658: detection runs again only when this stamp changes.
describe('environmentStamp', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'cez-env-stamp-')); });
  afterEach(() => { rmSync(root, { recursive: true, force: true }); });

  it('changes when a gh token is set or cleared, and never holds the token', async () => {
    const base = { PATH: root, HOME: root };
    const none = await environmentStamp(base);
    const set = await environmentStamp({ ...base, GH_TOKEN: 'secret-token-value' });
    expect(set).not.toBe(none);
    expect(set).not.toContain('secret-token-value');
    expect(await environmentStamp({ ...base, GITHUB_TOKEN: 'secret-token-value' })).not.toBe(set);
    expect(await environmentStamp(base)).toBe(none);
  });

  it.skipIf(process.platform === 'win32')('skips a non-executable file earlier on PATH, as the process lookup does', async () => {
    const first = join(root, 'first');
    const second = join(root, 'second');
    mkdirSync(first); mkdirSync(second);
    writeFileSync(join(first, 'gh'), 'not a program\n');
    const PATH = `${first}:${second}`;
    const shadowed = await environmentStamp({ PATH });
    writeFileSync(join(second, 'gh'), '#!/bin/sh\necho 1\n');
    chmodSync(join(second, 'gh'), 0o755);
    expect(await environmentStamp({ PATH })).not.toBe(shadowed);
  });

  it('changes when a probed CLI appears on PATH or is replaced', async () => {
    const before = await environmentStamp({ PATH: root });
    const gh = join(root, 'gh');
    writeFileSync(gh, '#!/bin/sh\necho 1\n');
    chmodSync(gh, 0o755);
    const installed = await environmentStamp({ PATH: root });
    expect(installed).not.toBe(before);
    rmSync(gh);
    writeFileSync(gh, '#!/bin/sh\necho 2.0\n');
    chmodSync(gh, 0o755);
    expect(await environmentStamp({ PATH: root })).not.toBe(installed);
  });
});
