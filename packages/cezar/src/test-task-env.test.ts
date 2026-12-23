import './core/register-all-runners.testkit.ts';
import { BUILT_IN_RUNNER_IDS } from './core/built-in-runner-ids.testkit.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os'; // test-home-read: import for the annotated sandbox and refusal probes
import { basename, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { agentHomePaths } from './paths.ts';

// hearsay-tools/cezarion#953: a suite run inside a cezar task inherited that task's session.
// Fixtures could write to its real files and reach its
// delegation API and tool socket. Both test entry points drop these before any test runs.
const TASK_KEYS = [
  'HSQ_ARTIFACTS_DIR', 'HSQ_TASK_DIR', 'HSQ_TASK_ID', 'HSQ_PROJECT_ROOT',
  'HSQ_DELEGATION_URL', 'HSQ_DELEGATION_TOKEN', 'HSQ_TOOL_SOCKET', 'HSQ_TOOL_TOKEN',
];

describe('test runs never inherit a task session (hearsay-tools/cezarion#953)', () => {
  it('vitest.setup.ts clears the host task variables', () => {
    expect(Object.fromEntries(TASK_KEYS.map(key => [key, process.env[key]]))).toEqual(Object.fromEntries(TASK_KEYS.map(key => [key, undefined])));
  });

  it('the node:test preload clears them too', () => {
    const preload = fileURLToPath(new URL('../../../scripts/test-git-env.mjs', import.meta.url));
    const inherited = execFileSync(process.execPath, ['--import', preload, '-e',
      `process.stdout.write(JSON.stringify(${JSON.stringify(TASK_KEYS)}.filter(key => key in process.env)))`], {
      env: { ...process.env, ...Object.fromEntries(TASK_KEYS.map(key => [key, 'from-the-live-task'])) }, encoding: 'utf8',
    });
    expect(JSON.parse(inherited)).toEqual([]);
  });
});

// hearsay-tools/cezarion#1361: the suite resolved the developer's own agent folders. Two tests
// passed locally only because ~/.pi/agent and ~/.omp/agent existed, and failed on a fresh CI
// runner. vitest.setup.ts points HOME at a sandbox and clears every variable that moves an agent home.
const AGENT_HOME_KEYS = [
  'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'PI_CODING_AGENT_DIR', 'PI_CONFIG_DIR', 'OMP_PROFILE', 'PI_PROFILE',
];

describe('test runs never read the host home (hearsay-tools/cezarion#1361)', () => {
  const agentHomeEnv = () => Object.fromEntries(AGENT_HOME_KEYS.map(key => [key, process.env[key]]));
  const unset = Object.fromEntries(AGENT_HOME_KEYS.map(key => [key, undefined]));

  it('vitest.setup.ts points HOME at a sandbox, not the account home', () => {
    const home = process.env.HOME!;
    expect(home).not.toBe(userInfo().homedir); // test-home-read: compare sandbox HOME with the account home
    expect(basename(home)).toMatch(/^cez-vitest-user-home-/);
    expect(process.env.USERPROFILE).toBe(home);
    expect(homedir()).toBe(home); // test-home-read: verify the runner selected its sandbox HOME
  });

  it('keeps both sandbox homes inside the owned temp sandbox, so its cleanup removes them (hearsay-tools/cezarion#1395)', () => {
    const temp = process.env.TMPDIR!;
    expect(basename(temp)).toMatch(/^cez-vitest-tmp-/);
    expect(existsSync(join(temp, '.cez-test-owner'))).toBe(true);
    for (const home of [process.env.HOME!, process.env.HSQ_HOME!]) expect(home.startsWith(temp + sep), home).toBe(true);
  });

  it('vitest.setup.ts clears the host variables that move an agent home', () => {
    expect(agentHomeEnv()).toEqual(unset);
  });

  it('links the sandbox home to one omp natives cache outside every sandbox (hearsay-tools/cezarion#1911)', () => {
    const natives = join(homedir(), '.omp', 'natives'); // test-home-read: inspect the sandbox native-cache symlink without writing
    expect(lstatSync(natives).isSymbolicLink()).toBe(true);
    const cache = readlinkSync(natives);
    expect(isAbsolute(cache)).toBe(true);
    expect(basename(cache)).toBe('test-omp-natives');
    expect(cache.startsWith(process.env.TMPDIR! + sep)).toBe(false);
  });

  it('pins NODE_COMPILE_CACHE to a verified shared cache or the sandbox fallback (hearsay-tools/squawk#5786)', () => {
    const cache = process.env.NODE_COMPILE_CACHE!;
    expect(cache).toBeDefined();
    expect(isAbsolute(cache)).toBe(true);
    const stat = lstatSync(cache);
    expect(stat.isDirectory()).toBe(true);
    const uid = process.getuid?.();
    if (uid !== undefined) {
      expect(stat.uid).toBe(uid);
      expect(stat.mode & 0o777).toBe(0o700);
    }
    const fallback = join(process.env.TMPDIR!, 'node-compile-cache');
    if (cache === fallback) {
      const osTmp = process.platform === 'win32'
        ? (process.env.SystemRoot ? join(process.env.SystemRoot, 'Temp') : 'C:\\Temp')
        : '/tmp';
      const primary = join(osTmp, `cez-vitest-compile-cache-${uid ?? 'shared'}`);
      const primarySafe = (() => {
        try {
          const primaryStat = lstatSync(primary);
          return primaryStat.isDirectory() && (uid === undefined || (primaryStat.uid === uid && (primaryStat.mode & 0o777) === 0o700));
        } catch {
          return false;
        }
      })();
      expect(primarySafe).toBe(false);
    } else {
      expect(cache.startsWith(process.env.TMPDIR! + sep)).toBe(false);
    }
  });

  // hearsay-tools/cezarion#1916, hearsay-tools/cezarion#2453: a test that started a host runner CLI
  // by its default name ran the real one (omp unpacked 120 MB into every sandbox home). CI has
  // none of them, so every host now resolves them as CI does: not found. No Windows job runs these
  // tests, and the setup keeps the Windows PATH.
  it.skipIf(process.platform === 'win32').each([...BUILT_IN_RUNNER_IDS])('vitest.setup.ts hides the host %s from PATH', (command) => {
    const run = spawnSync(command, ['--version'], { encoding: 'utf8', timeout: 10_000 }); // bound: a real CLI found by mistake must not hang the file
    expect((run.error as NodeJS.ErrnoException | undefined)?.code, run.stdout).toBe('ENOENT');
  });

  it('every agent home resolves inside the sandbox', () => {
    const home = process.env.HOME!;
    for (const [agent, path] of Object.entries(agentHomePaths())) expect(path.startsWith(home + sep), `${agent}: ${path}`).toBe(true);
  });
});

// hearsay-tools/cezarion#1395: a worker that dies before `afterAll` used to leave its whole
// sandbox in the OS temp root. The first run kills its own worker mid-file; the second run's
// setup must remove what the first left.
it('a run stopped mid-file leaves no sandbox once the next run starts (hearsay-tools/cezarion#1395)', () => {
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  mkdirSync(join(repo, '.ai/qa'), { recursive: true });
  const scratch = mkdtempSync(join(repo, '.ai/qa/unit-env-'));
  try {
    // Other workers legitimately reap dead owners in /tmp. Keep both nested runs in
    // one private root so only the next run can reap the killed worker's sandbox.
    const root = join(scratch, 'sandboxes');
    mkdirSync(root);
    const setup = join(scratch, 'sandbox-root.setup.mjs');
    writeFileSync(setup, `
import { vi } from 'vitest';
vi.mock(${JSON.stringify(join(repo, 'scripts/test-sandbox.mjs'))}, async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createTestSandbox: (prefix) => actual.createTestSandbox(prefix, ${JSON.stringify(root)}),
  };
});
`);
    const log = join(scratch, 'sandboxes.log');
    const fixture = join(scratch, 'sandbox.test.ts');
    writeFileSync(fixture, `
import { appendFileSync } from 'node:fs';
import { it } from 'vitest';
it('records its sandbox', () => {
  appendFileSync(process.env.SANDBOX_LOG!, process.env.TMPDIR + '\\n');
  if (process.env.KILL_WORKER === '1') process.kill(process.pid, 'SIGKILL');
});
`);
    const config = join(scratch, 'vitest.config.mjs');
    writeFileSync(config, `export default ${JSON.stringify({ test: {
      environment: 'node', include: [fixture],
      setupFiles: [setup, join(repo, 'packages/cezar/vitest.setup.ts')],
      sequence: { setupFiles: 'list' },
      passWithNoTests: false, maxWorkers: 1,
    } })}`);
    const env = Object.fromEntries(['PATH', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'PATHEXT']
      .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]]));
    const run = (kill: '0' | '1') => spawnSync(process.execPath, [join(repo, 'node_modules/vitest/vitest.mjs'),
      'run', '--config', config], {
      // bound: a hang guard for one nested Vitest run, as in the test above.
      cwd: repo, encoding: 'utf8', timeout: 60_000,
      env: { ...env, HSQ_HOME: scratch, SANDBOX_LOG: log, KILL_WORKER: kill },
    });

    const stopped = run('1');
    expect(stopped.status, stopped.stdout + stopped.stderr).not.toBe(0);
    const [left] = readFileSync(log, 'utf8').trim().split('\n');
    expect(basename(left!)).toMatch(/^cez-vitest-tmp-/);
    expect(left!.startsWith(root + sep)).toBe(true);
    expect(existsSync(left!), 'SIGKILL runs no cleanup').toBe(true);

    const next = run('0');
    expect(next.status, next.stdout + next.stderr).toBe(0);
    const [, own] = readFileSync(log, 'utf8').trim().split('\n');
    expect(existsSync(left!)).toBe(false);
    expect(own!.startsWith(root + sep)).toBe(true);
    expect(existsSync(own!)).toBe(false);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 150_000);

it('selects the shared compile cache only when safe and falls back to sandboxTemp otherwise (hearsay-tools/squawk#5786)', () => {
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  mkdirSync(join(repo, '.ai/qa'), { recursive: true });
  const scratch = mkdtempSync(join(repo, '.ai/qa/unit-compile-cache-'));
  try {
    const uid = process.getuid?.();
    const cacheName = `cez-vitest-compile-cache-${uid ?? 'shared'}`;
    const setup = join(scratch, 'compile-cache-root.setup.mjs');
    writeFileSync(setup, `
import { vi } from 'vitest';
vi.mock(${JSON.stringify(join(repo, 'scripts/test-sandbox.mjs'))}, async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    osTempRoot: () => process.env.TEST_OS_TEMP_ROOT,
    createTestSandbox: (prefix) => actual.createTestSandbox(prefix, process.env.TEST_SANDBOX_ROOT),
  };
});
`);
    const fixture = join(scratch, 'compile-cache.test.ts');
    writeFileSync(fixture, `
import { writeFileSync } from 'node:fs';
import { it } from 'vitest';
it('records compile cache', () => {
  writeFileSync(process.env.CACHE_RESULT!, JSON.stringify({
    cache: process.env.NODE_COMPILE_CACHE ?? null,
    tmpdir: process.env.TMPDIR ?? null,
  }));
});
`);
    const config = join(scratch, 'vitest.config.mjs');
    writeFileSync(config, `export default ${JSON.stringify({ test: {
      environment: 'node', include: [fixture],
      setupFiles: [setup, join(repo, 'packages/cezar/vitest.setup.ts')],
      sequence: { setupFiles: 'list' },
      passWithNoTests: false, maxWorkers: 1,
    } })}`);
    const baseEnv = Object.fromEntries(['PATH', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'PATHEXT']
      .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key]!]]));

    const probe = (name: string, prepare: (osRoot: string) => void): { cache: string | null; tmpdir: string | null } => {
      const osRoot = join(scratch, `${name}-os`);
      const sandboxRoot = join(scratch, `${name}-sandbox`);
      const resultFile = join(scratch, `${name}-result.json`);
      mkdirSync(osRoot, { recursive: true });
      mkdirSync(sandboxRoot, { recursive: true });
      prepare(osRoot);
      const run = spawnSync(process.execPath, [join(repo, 'node_modules/vitest/vitest.mjs'), 'run', '--config', config], {
        // bound: a hang guard for one nested Vitest run.
        cwd: repo, encoding: 'utf8', timeout: 60_000,
        env: {
          ...baseEnv,
          HSQ_HOME: scratch,
          TEST_OS_TEMP_ROOT: osRoot,
          TEST_SANDBOX_ROOT: sandboxRoot,
          CACHE_RESULT: resultFile,
        },
      });
      expect(run.status, run.stdout + run.stderr).toBe(0);
      return JSON.parse(readFileSync(resultFile, 'utf8')) as { cache: string | null; tmpdir: string | null };
    };

    const primary = probe('primary', () => {});
    const primaryPath = join(scratch, 'primary-os', cacheName);
    expect(primary.cache).toBe(primaryPath);
    expect(primary.cache!.startsWith(primary.tmpdir! + sep)).toBe(false);
    if (uid !== undefined) {
      expect(lstatSync(primaryPath).mode & 0o777).toBe(0o700);
    }

    const blocked = probe('blocked', (osRoot) => {
      writeFileSync(join(osRoot, cacheName), 'blocker');
    });
    expect(blocked.cache).toBe(join(blocked.tmpdir!, 'node-compile-cache'));

    if (process.platform !== 'win32') {
      const worldWritable = probe('unsafe-mode', (osRoot) => {
        const unsafe = join(osRoot, cacheName);
        mkdirSync(unsafe, { mode: 0o777 });
        chmodSync(unsafe, 0o777);
      });
      expect(worldWritable.cache).toBe(join(worldWritable.tmpdir!, 'node-compile-cache'));

      const symlinked = probe('symlink', (osRoot) => {
        const target = join(osRoot, 'target');
        mkdirSync(target, { mode: 0o700 });
        symlinkSync(target, join(osRoot, cacheName));
      });
      expect(symlinked.cache).toBe(join(symlinked.tmpdir!, 'node-compile-cache'));
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}, 150_000);
