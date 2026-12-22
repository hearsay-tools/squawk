import './register-all-runners.testkit.ts';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ProviderAuthService,
  isRuntimeProviderAuthFailure,
  providerAuthChecksDisabled,
  type ProviderCommandResult,
  type RunProviderCommand,
} from './provider-auth.ts';
import { registeredRunners } from './runner-registry.ts';
import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';
import { runnerGolden } from './runner-golden.testkit.ts';

// The service reads every provider's login data from the registry; this file probes every runner.

/** One status probe runs one command per provider. */
const PROVIDER_IDS = registeredRunners().map(({ id }) => id);
const ROSTER = PROVIDER_IDS.length;

/** Each runner's status command and its recorded connected output are in its own folder (`runner-golden.testkit.ts`). */
const goldens = Object.fromEntries(PROVIDER_IDS.map(id => [id, runnerGolden(id, 'providerAuth')]));
const connectedResults: Record<string, ProviderCommandResult> = Object.fromEntries(PROVIDER_IDS.map(id => [id, goldens[id]!.connected]));

/** Recorded from the real binary with no credentials: exit 0, an empty `models` array. */
const ompUnauthenticated: ProviderCommandResult = { stdout: '{"models":[]}\n', stderr: '', exitCode: 0 };

const originalEnv = {
  HSQ_AGENT_MODELS_LOCKED: process.env.HSQ_AGENT_MODELS_LOCKED,
  HSQ_DRY_RUN: process.env.HSQ_DRY_RUN,
  HSQ_CLAUDE_BIN: process.env.HSQ_CLAUDE_BIN,
  HSQ_CODEX_BIN: process.env.HSQ_CODEX_BIN,
  HSQ_OPENCODE_BIN: process.env.HSQ_OPENCODE_BIN,
  HSQ_PI_BIN: process.env.HSQ_PI_BIN,
  HSQ_CLAUDE_PERMISSION_MODE: process.env.HSQ_CLAUDE_PERMISSION_MODE,
  HSQ_CLAUDE_SETTING_SOURCES: process.env.HSQ_CLAUDE_SETTING_SOURCES,
};

beforeEach(() => {
  for (const golden of Object.values(goldens)) {
    for (const [name, value] of Object.entries(golden.connectedEnv ?? {})) vi.stubEnv(name, value);
  }
  delete process.env.HSQ_AGENT_MODELS_LOCKED;
  delete process.env.HSQ_DRY_RUN;
  delete process.env.HSQ_CLAUDE_BIN;
  delete process.env.HSQ_CODEX_BIN;
  delete process.env.HSQ_OPENCODE_BIN;
  delete process.env.HSQ_PI_BIN;
  delete process.env.HSQ_CLAUDE_PERMISSION_MODE;
  delete process.env.HSQ_CLAUDE_SETTING_SOURCES;
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

/** The connected output of the runner whose status command `executable` is, or runs by a path that holds its name. */
function resultFor(executable: string): ProviderCommandResult {
  const byLength = [...PROVIDER_IDS].sort((a, b) => goldens[b]!.command.executable.length - goldens[a]!.command.executable.length);
  const id = byLength.find(candidate => executable === goldens[candidate]!.command.executable)
    ?? byLength.find(candidate => executable.includes(goldens[candidate]!.command.executable));
  return connectedResults[id ?? 'pi']!;
}

function runner(
  resolve: (executable: string, args: readonly string[]) => ProviderCommandResult = resultFor,
): RunProviderCommand {
  return vi.fn(async (executable, args) => resolve(executable, args));
}

function statuses(
  service: ProviderAuthService,
): Promise<Record<string, { status: string; hint?: string | undefined }>> {
  return service.status().then(({ providers }) => Object.fromEntries(
    providers.map(({ provider, status, hint }) => [provider, { status, hint }]),
  ));
}

describe('runtime provider authentication failures', () => {
  it.each([
    'claude CLI exited with code 1 — Failed to authenticate. API Error: 401 OAuth access token has been revoked.',
    'codex: turn failed: unauthorized',
    'ProviderAuthError: API key expired — run `opencode auth login`',
    'API Error: invalid API key',
    'AuthenticationError: expired api-key',
    '401 invalid x-api-key',
    'x-api-key is invalid',
    'expired API key',
    'API key expired',
    'access token is invalid',
    'authentication failed with HTTP 401',
  ])('recognizes an authoritative runtime auth rejection: %s', (message) => {
    expect(isRuntimeProviderAuthFailure(message)).toBe(true);
  });

  it.each([
    'claude CLI exited with code 1 — TypeScript check failed',
    'API Error: 429 rate limit exceeded',
    'the agent fixed a 401 response in src/auth.ts',
    'added coverage for invalid API key handling',
    'fixed a 401 response in the API key header parser',
    'investigated expired API-key validation before updating the note-event tests',
    'the API key rotation guide is invalid because its example is stale',
    'the invalid response parser documents an API key header',
    'network connection reset',
  ])('does not turn unrelated failures into credential failures: %s', (message) => {
    expect(isRuntimeProviderAuthFailure(message)).toBe(false);
  });
});

describe('provider auth parsers', () => {
  it('accepts only Claude JSON with loggedIn true as connected', async () => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'claude'
        ? { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ claude: { status: 'connected' } });
  });

  it('maps Claude loggedIn false, including exit 1 JSON, to disconnected', async () => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'claude'
        ? { stdout: '{"loggedIn":false}', stderr: '', exitCode: 1 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ claude: { status: 'disconnected' } });
  });

  it.each([
    ['loggedIn true on exit 7', '{"loggedIn":true}', 7],
    ['loggedIn false on exit 0', '{"loggedIn":false}', 0],
  ])('treats Claude %s as unknown', async (_case, stdout, exitCode) => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'claude'
        ? { stdout, stderr: '', exitCode }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ claude: { status: 'unknown' } });
  });

  it('treats malformed Claude JSON as unknown', async () => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'claude'
        ? { stdout: '{not json', stderr: '', exitCode: 0 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ claude: { status: 'unknown' } });
  });

  it.each([
    'Logged in using ChatGPT',
    'Logged in using an API key',
    'Logged in using Agent Identity',
  ])('recognizes Codex connected output: %s', async (stdout) => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable.includes('codex')
        ? { stdout: `\u001B[32m${stdout}\u001B[0m`, stderr: '', exitCode: 0 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ codex: { status: 'connected' } });
  });

  it.each([
    'Logged in using ChatGPT',
    'Logged in using an API key - sk-proj-***ABCDE',
    'Logged in using access token',
    'Logged in using personal access token',
    'Logged in using Amazon Bedrock API key',
  ])('recognizes current Codex stderr output: %s', async (statusLine) => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable.includes('codex')
        ? {
          stdout: '',
          stderr: [
            'WARNING: experimental feature enabled',
            `\u001B[32m${statusLine}\u001B[0m`,
          ].join('\n'),
          exitCode: 0,
        }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ codex: { status: 'connected' } });
  });

  it('recognizes current Codex not-logged-in stderr on exit 1', async () => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable.includes('codex')
        ? {
          stdout: '',
          stderr: ['WARNING: config migration available', 'Not logged in'].join('\n'),
          exitCode: 1,
        }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ codex: { status: 'disconnected' } });
  });

  it.each([
    {
      case: 'duplicate answers',
      stdout: 'Logged in using ChatGPT',
      stderr: 'Logged in using ChatGPT',
    },
    {
      case: 'conflicting answers',
      stdout: 'Logged in using ChatGPT',
      stderr: 'Not logged in',
    },
  ])('treats Codex $case across output channels as unknown', async ({ stdout, stderr }) => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable.includes('codex')
        ? { stdout, stderr, exitCode: 0 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ codex: { status: 'unknown' } });
  });

  it('never returns the masked Codex API-key identifier', async () => {
    const masked = 'sk-proj-***ABCDE';
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable.includes('codex')
        ? { stdout: '', stderr: `Logged in using an API key - ${masked}`, exitCode: 0 }
        : resultFor(executable)),
    });

    const response = await service.status();
    expect(response.providers.find(({ provider }) => provider === 'codex')).toEqual({
      provider: 'codex',
      status: 'connected',
    });
    expect(JSON.stringify(response)).not.toContain(masked);
  });

  it('does not accept known Codex connected output on an unexpected nonzero exit', async () => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable.includes('codex')
        ? { stdout: 'Logged in using ChatGPT', stderr: '', exitCode: 7 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ codex: { status: 'unknown' } });
  });

  it.each([
    'Not logged in',
    'Run codex login to authenticate',
  ])('recognizes Codex disconnected output: %s', async (stdout) => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable.includes('codex')
        ? { stdout, stderr: '', exitCode: 1 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ codex: { status: 'disconnected' } });
  });

  it('does not accept known Codex disconnected output on exit 0', async () => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable.includes('codex')
        ? { stdout: 'Not logged in', stderr: '', exitCode: 0 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ codex: { status: 'unknown' } });
  });

  it('does not guess from unrecognized Codex output', async () => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable.includes('codex')
        ? { stdout: 'Codex status: account maybe ready', stderr: '', exitCode: 0 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ codex: { status: 'unknown' } });
  });

  it.each([
    [
      'one ANSI-styled credential',
      [
        '\u001B[90m┌  Credentials ~/.local/share/opencode/auth.json\u001B[0m',
        '\u001B[90m│\u001B[0m',
        '\u001B[36m●\u001B[0m  Acme Enterprise \u001B[2moauth\u001B[0m',
        '\u001B[90m│\u001B[0m',
        '\u001B[90m└\u001B[0m  1 credential',
      ].join('\n'),
    ],
    [
      'multiple arbitrary credential rows',
      [
        '┌  Credentials /srv/opencode/auth.json',
        '│',
        '●  Acme Enterprise oauth',
        '●  local-provider api',
        '●  Custom Gateway wellknown',
        '●  Another Provider api',
        '│',
        '└  4 credentials',
      ].join('\n'),
    ],
  ])('recognizes OpenCode %s as connected', async (_case, stdout) => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'opencode'
        ? { stdout, stderr: '', exitCode: 0 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ opencode: { status: 'connected' } });
  });

  it('recognizes an OpenCode decorated zero-credential list as disconnected', async () => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'opencode'
        ? {
          stdout: [
            '┌  Credentials ~/.local/share/opencode/auth.json',
            '│',
            '└  0 credentials',
          ].join('\n'),
          stderr: '',
          exitCode: 0,
        }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ opencode: { status: 'disconnected' } });
  });

  it.each([
    [
      'one environment variable',
      [
        '┌  Credentials ~/.local/share/opencode/auth.json',
        '│',
        '└  0 credentials',
        '',
        '┌  Environment',
        '│',
        '●  Anthropic ANTHROPIC_API_KEY',
        '│',
        '└  1 environment variable',
      ].join('\n'),
    ],
    [
      'multiple environment variables',
      [
        '\u001B[90m┌  Credentials /srv/opencode/auth.json\u001B[0m',
        '\u001B[90m│\u001B[0m',
        '\u001B[90m└\u001B[0m  0 credentials',
        '',
        '\u001B[90m┌  Environment\u001B[0m',
        '\u001B[90m│\u001B[0m',
        '\u001B[36m●\u001B[0m  Acme ACME_API_KEY',
        '\u001B[36m●\u001B[0m  Custom Gateway CUSTOM_TOKEN',
        '\u001B[90m│\u001B[0m',
        '\u001B[90m└\u001B[0m  2 environment variables',
      ].join('\n'),
    ],
  ])('recognizes OpenCode zero stored credentials plus %s as connected', async (_case, stdout) => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'opencode'
        ? { stdout, stderr: '', exitCode: 0 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ opencode: { status: 'connected' } });
  });

  it.each([
    [
      'a missing stored-credential summary',
      [
        '┌  Environment',
        '●  Acme ACME_API_KEY',
        '└  1 environment variable',
      ].join('\n'),
    ],
    [
      'duplicate stored-credential summaries',
      [
        '┌  Credentials ~/.local/share/opencode/auth.json',
        '└  0 credentials',
        '└  1 credential',
      ].join('\n'),
    ],
    [
      'conflicting environment summaries',
      [
        '┌  Credentials ~/.local/share/opencode/auth.json',
        '└  0 credentials',
        '┌  Environment',
        '└  1 environment variable',
        '└  2 environment variables',
      ].join('\n'),
    ],
    [
      'a malformed environment summary',
      [
        '┌  Credentials ~/.local/share/opencode/auth.json',
        '└  0 credentials',
        '┌  Environment',
        '└  environment variables: many',
      ].join('\n'),
    ],
    [
      'an environment summary without its block',
      [
        '┌  Credentials ~/.local/share/opencode/auth.json',
        '└  0 credentials',
        '└  1 environment variable',
      ].join('\n'),
    ],
    [
      'an unsafe environment count',
      [
        '┌  Credentials ~/.local/share/opencode/auth.json',
        '└  0 credentials',
        '┌  Environment',
        '└  9007199254740992 environment variables',
      ].join('\n'),
    ],
  ])('treats OpenCode output with %s as unknown', async (_case, stdout) => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'opencode'
        ? { stdout, stderr: '', exitCode: 0 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ opencode: { status: 'unknown' } });
  });

  it('does not accept an OpenCode credential summary on an unexpected nonzero exit', async () => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'opencode'
        ? { ...connectedResults.opencode!, exitCode: 7 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ opencode: { status: 'unknown' } });
  });

  it.each([
    'New auth output format v99',
    ['┌  Credentials ~/.local/share/opencode/auth.json', '└  credentials: many'].join('\n'),
  ])('does not guess from OpenCode output without a valid count summary', async (stdout) => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'opencode'
        ? { stdout, stderr: 'error', exitCode: 0 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ opencode: { status: 'unknown' } });
  });

  it('recognizes pi model availability as connected without reading credential files', async () => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'pi'
        ? connectedResults.pi!
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ pi: { status: 'connected' } });
  });

  it('recognizes pi explicit no-models login guidance as disconnected', async () => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'pi'
        ? {
          stdout: 'No models available. Use /login to authenticate.',
          stderr: '',
          exitCode: 0,
        }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ pi: { status: 'disconnected' } });
  });

  it('does not guess from unrecognized pi model output', async () => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'pi'
        ? { stdout: 'Models may be available', stderr: 'private detail', exitCode: 0 }
        : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
    });

    await expect(statuses(service)).resolves.toMatchObject({ pi: { status: 'unknown' } });
  });
});

describe('omp provider status (omp models --json)', () => {
  const onlyOmp = (result: ProviderCommandResult) => new ProviderAuthService({
    runCommand: runner((executable) => executable === 'omp'
      ? result
      : { stdout: 'unrecognized', stderr: '', exitCode: 0 }),
  });

  it('is connected when the models list is non-empty', async () => {
    await expect(statuses(onlyOmp(connectedResults.omp!))).resolves.toMatchObject({ omp: { status: 'connected' } });
  });

  it('is disconnected when the unauthenticated binary prints an empty models array', async () => {
    await expect(statuses(onlyOmp(ompUnauthenticated))).resolves.toMatchObject({ omp: { status: 'disconnected' } });
  });

  it.each([
    ['a non-zero exit', { stdout: '{"models":[]}', stderr: '', exitCode: 1 }],
    ['unparseable output', { stdout: 'No models available. Use /login.', stderr: '', exitCode: 0 }],
    ['a bare array (the shape the plan assumed, not what v18.4.11 prints)', { stdout: '[]', stderr: '', exitCode: 0 }],
    ['an object without a models array', { stdout: '{"models":"none"}', stderr: '', exitCode: 0 }],
    ['empty output', { stdout: '', stderr: '', exitCode: 0 }],
  ] satisfies Array<[string, ProviderCommandResult]>)('does not guess from %s', async (_label, result) => {
    await expect(statuses(onlyOmp(result))).resolves.toMatchObject({ omp: { status: 'unknown' } });
  });

  // Final review #1: `omp models --json` prints ~350 bytes per model, so a user with a few
  // provider keys (OpenRouter alone lists 561 models on v18.4.11) overflowed execFile's 256 KiB
  // default and the probe answered `unknown`, hiding a logged-in OMP from every picker. This runs
  // the REAL default command seam against a fake binary, because the buffer lives there.
  it.skipIf(process.platform === 'win32')('reads a models list larger than 256 KiB through the real command seam', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-omp-status-'));
    const bin = join(dir, 'omp');
    writeFileSync(bin, [
      '#!/usr/bin/env node',
      "const models = Array.from({ length: 1200 }, (_, i) => ({ provider: 'openrouter', id: `vendor/model-${i}`, name: 'x'.repeat(280) }));",
      "process.stdout.write(JSON.stringify({ models }) + '\\n');",
    ].join('\n'));
    chmodSync(bin, 0o755);
    const keys = ['HSQ_CLAUDE_BIN', 'HSQ_CODEX_BIN', 'HSQ_OPENCODE_BIN', 'HSQ_PI_BIN', 'HSQ_OMP_BIN'] as const;
    const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
    try {
      // Every other provider points at a path that cannot exist, so this case never spawns a
      // real CLI from the developer's PATH.
      for (const key of keys) process.env[key] = join(dir, 'missing', key);
      process.env.HSQ_OMP_BIN = bin;
      const service = new ProviderAuthService();
      await expect(statuses(service)).resolves.toMatchObject({ omp: { status: 'connected' } });
    } finally {
      for (const key of keys) {
        if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds its login command from HSQ_OMP_BIN and the `login` subcommand', () => {
    const previous = process.env.HSQ_OMP_BIN;
    try {
      delete process.env.HSQ_OMP_BIN;
      expect(new ProviderAuthService({ platform: 'linux' }).loginCommand('omp')).toBe("'omp' login");
      process.env.HSQ_OMP_BIN = '/tools/omp custom';
      expect(new ProviderAuthService({ platform: 'linux' }).loginCommand('omp')).toBe("'/tools/omp custom' login");
    } finally {
      if (previous === undefined) delete process.env.HSQ_OMP_BIN; else process.env.HSQ_OMP_BIN = previous;
    }
  });
});

describe('ProviderAuthService', () => {
  it('always returns every registered runner in descriptor order', async () => {
    const service = new ProviderAuthService({ runCommand: runner() });

    await expect(service.status()).resolves.toMatchObject({
      providers: BUILT_IN_RUNNER_IDS.map(provider => ({ provider })),
    });
    expect(PROVIDER_IDS).toEqual([...BUILT_IN_RUNNER_IDS]);
  });

  it('runs every runner\'s status command concurrently with a 10 second timeout', async () => {
    const calls: Array<{ executable: string; args: readonly string[]; timeoutMs: number }> = [];
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const runCommand = vi.fn(async (executable, args, timeoutMs) => {
      calls.push({ executable, args, timeoutMs });
      await waiting;
      return resultFor(executable);
    });
    const service = new ProviderAuthService({ runCommand });
    const pending = service.status();

    // bound: the provider command callback must publish this step before the next action.
    await vi.waitFor(() => expect(calls).toHaveLength(ROSTER), { timeout: 10_000 });
    expect(calls).toEqual(PROVIDER_IDS.map(id => ({ ...goldens[id]!.command, timeoutMs: 10_000 })));
    release();
    await expect(pending).resolves.toBeDefined();
  });

  it('maps an ENOENT command failure to not-installed', async () => {
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'codex'
        ? { stdout: '', stderr: '', exitCode: null, errorCode: 'ENOENT' }
        : resultFor(executable)),
    });

    await expect(statuses(service)).resolves.toMatchObject({ codex: { status: 'not-installed' } });
  });

  it.each(['ETIMEDOUT', 'EACCES'])('maps %s to unknown without exposing raw output', async (errorCode) => {
    const secret = 'provider-auth-sentinel-secret';
    const service = new ProviderAuthService({
      runCommand: runner((executable) => executable === 'codex'
        ? {
          stdout: errorCode === 'EACCES' ? 'Logged in using ChatGPT' : secret,
          stderr: secret,
          exitCode: null,
          errorCode,
          timedOut: errorCode === 'ETIMEDOUT',
        }
        : resultFor(executable)),
    });

    const response = await service.status();
    const codex = response.providers.find(({ provider }) => provider === 'codex');
    expect(codex).toMatchObject({ provider: 'codex', status: 'unknown' });
    expect(codex?.hint).not.toContain(secret);
    expect(JSON.stringify(response)).not.toContain(secret);
  });

  describe('cache lifetime is asymmetric on purpose', () => {
    it('keeps a connected answer for nine minutes and re-probes after ten', async () => {
      let now = 1_000;
      const runCommand = runner();
      const service = new ProviderAuthService({ runCommand, now: () => now });

      await service.status();
      now += 9 * 60_000;
      await service.status();
      // One probe per provider, from the first call only.
      expect(runCommand).toHaveBeenCalledTimes(ROSTER);
      now += 60_001;
      await service.status();
      expect(runCommand).toHaveBeenCalledTimes(2 * ROSTER);
    });

    it('re-checks a NOT-connected answer sooner, so a terminal login is noticed on its own', async () => {
      // Squawk cannot see `claude auth login` happen, so a card that says disconnected has to find
      // out for itself. A minute, not seconds: every expiry costs a background probe now that
      // reading revalidates behind the answer, and a polling cockpit would turn a five-second
      // window into a spawn every five seconds forever.
      let now = 1_000;
      const runCommand = runner((executable) =>
        executable === 'claude'
          ? { stdout: '{"loggedIn":false}', stderr: '', exitCode: 1 }
          : resultFor(executable));
      const service = new ProviderAuthService({ runCommand, now: () => now });

      await service.status();
      now += 59_999;
      await service.status();
      expect(runCommand).toHaveBeenCalledTimes(ROSTER); // still inside the short window
      now += 2;
      await service.status();
      expect(runCommand).toHaveBeenCalledTimes(2 * ROSTER); // past it → re-probed
    });

    it('serves the stale answer immediately and refreshes BEHIND it, never in front', async () => {
      // The bug this fixes: `GET /api/v1/providers/status` awaited the re-probe, so every lapse of
      // the window made one reader pay ~0.8s (~3s on a slower box) for an endpoint the cockpit
      // polls. Measured on the built server before the change: 3ms, 3ms, then 817ms.
      let now = 1_000;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let probes = 0;
      const service = new ProviderAuthService({
        now: () => now,
        runCommand: async (executable) => {
          probes += 1;
          if (probes > ROSTER) await gate; // only the SECOND round of probes hangs
          return resultFor(executable);
        },
      });

      await service.status();
      now += 11 * 60_000; // past even the long window

      // Resolves while the refresh is still hanging — that is the whole point.
      await expect(service.status()).resolves.toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({ provider: 'claude', status: 'connected' }),
        ]),
      });
      expect(probes).toBe(2 * ROSTER); // …and it did kick the refresh off

      // A reader arriving mid-revalidation is served from cache too, not attached to the probe.
      await expect(service.status()).resolves.toBeDefined();
      expect(probes).toBe(2 * ROSTER); // no second refresh piled on top
      release();
    });

    it('applies the same asymmetry per account', async () => {
      let now = 1_000;
      const runCommand = runner((_executable, _args) => connectedResults.claude!);
      const service = new ProviderAuthService({ runCommand, now: () => now });

      await service.profileStatus('claude', { id: 'work', configDir: '/work' });
      now += 9 * 60_000;
      await service.profileStatus('claude', { id: 'work', configDir: '/work' });
      expect(runCommand).toHaveBeenCalledTimes(1);
    });
  });

  it('refresh bypasses a completed cache entry', async () => {
    const runCommand = runner();
    const service = new ProviderAuthService({ runCommand, now: () => 1_000 });

    await service.status();
    await service.status({ refresh: true });
    expect(runCommand).toHaveBeenCalledTimes(2 * ROSTER);
  });

  it('keeps one incident id until an explicit matching clear and creates a new id afterward', async () => {
    const ids = ['incident-1', 'incident-2'];
    const service = new ProviderAuthService({
      platform: 'linux',
      runCommand: runner(),
      createAuthFailureId: () => ids.shift()!,
    });

    const first = service.reportRuntimeAuthFailure('claude');
    expect(first).not.toBeNull();
    if (!first) throw new Error('runtime incident was not created');
    expect(first).toEqual({
      transitioned: true,
      generation: 1,
      status: {
        provider: 'claude',
        status: 'disconnected',
        hint: 'Authentication failed during a task. Recheck this account.',
        authFailureId: 'incident-1',
      },
    });
    expect(service.reportRuntimeAuthFailure('claude')).toEqual({
      transitioned: false,
      generation: 2,
      status: first.status,
    });
    await expect(service.status()).resolves.toMatchObject({
      providers: expect.arrayContaining([
        expect.objectContaining({ provider: 'claude', authFailureId: 'incident-1' }),
      ]),
    });

    expect(service.clearRuntimeAuthFailure('claude', 'stale')).toBe(false);
    expect(service.clearRuntimeAuthFailure('claude', first.status.authFailureId)).toBe(true);

    expect(service.reportRuntimeAuthFailure('claude')).toMatchObject({
      status: { authFailureId: 'incident-2' },
    });
    expect(service.clearRuntimeAuthFailure('claude', first.status.authFailureId)).toBe(false);
    await expect(service.status()).resolves.toMatchObject({
      providers: expect.arrayContaining([
        expect.objectContaining({ provider: 'claude', authFailureId: 'incident-2' }),
      ]),
    });
  });

  it('does not clear a runtime latch when an ordinary fresh probe finds credentials', async () => {
    const service = new ProviderAuthService({ runCommand: runner() });
    const report = service.reportRuntimeAuthFailure('claude');
    expect(report).not.toBeNull();
    if (!report) throw new Error('runtime incident was not created');
    const incident = report.status.authFailureId;

    await expect(service.status({ refresh: true })).resolves.toMatchObject({
      providers: expect.arrayContaining([expect.objectContaining({
        provider: 'claude',
        status: 'disconnected',
        authFailureId: incident,
      })]),
    });
    expect(service.clearRuntimeAuthFailure('claude', incident)).toBe(true);
    await expect(service.status()).resolves.toMatchObject({
      providers: expect.arrayContaining([
        expect.objectContaining({ provider: 'claude', status: 'connected' }),
      ]),
    });
  });

  describe('a latch verifies itself against the provider CLI', () => {
    const loggedOutClaude: ProviderCommandResult = {
      stdout: '{"loggedIn":false}',
      stderr: '',
      exitCode: 1,
    };

    it('clears the incident when the CLI is still logged in', async () => {
      const runCommand = runner();
      const service = new ProviderAuthService({ runCommand, createAuthFailureId: () => 'incident-1' });
      service.reportRuntimeAuthFailure('claude');

      await expect(service.verifyRuntimeAuthFailure('claude'))
        .resolves.toEqual({ provider: 'claude', status: 'connected' });
      // Only the rejected provider is asked — the other four were never accused of anything.
      expect(runCommand).toHaveBeenCalledTimes(1);
      expect(runCommand).toHaveBeenCalledWith('claude', ['auth', 'status', '--json'], 10_000);
      await expect(statuses(service)).resolves.toMatchObject({ claude: { status: 'connected' } });
    });

    it('keeps the incident when the CLI confirms the credentials are gone', async () => {
      const service = new ProviderAuthService({
        runCommand: runner((executable) => (executable === 'claude' ? loggedOutClaude : resultFor(executable))),
        createAuthFailureId: () => 'incident-1',
      });
      service.reportRuntimeAuthFailure('claude');

      await expect(service.verifyRuntimeAuthFailure('claude')).resolves.toBeNull();
      await expect(service.status()).resolves.toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({ provider: 'claude', status: 'disconnected', authFailureId: 'incident-1' }),
        ]),
      });
    });

    it.each(['unknown', 'not-installed'] as const)(
      'treats an inconclusive probe (%s) as no evidence of health',
      async (kind) => {
        const claudeResult: ProviderCommandResult = kind === 'not-installed'
          ? { stdout: '', stderr: '', exitCode: null, errorCode: 'ENOENT' }
          : { stdout: 'not json at all', stderr: '', exitCode: 0 };
        const service = new ProviderAuthService({
          runCommand: runner((executable) => (executable === 'claude' ? claudeResult : resultFor(executable))),
          createAuthFailureId: () => 'incident-1',
        });
        service.reportRuntimeAuthFailure('claude');

        await expect(service.verifyRuntimeAuthFailure('claude')).resolves.toBeNull();
        await expect(service.status()).resolves.toMatchObject({
          providers: expect.arrayContaining([
            expect.objectContaining({ provider: 'claude', status: kind === 'not-installed' ? kind : 'disconnected', authFailureId: 'incident-1' }),
          ]),
        });
      },
    );

    it('spawns at most one probe per provider per cooldown window', async () => {
      const ids = ['incident-1', 'incident-2', 'incident-3'];
      let now = 1_000;
      const runCommand = runner();
      const service = new ProviderAuthService({
        runCommand,
        now: () => now,
        createAuthFailureId: () => ids.shift()!,
      });

      service.reportRuntimeAuthFailure('claude');
      await expect(service.verifyRuntimeAuthFailure('claude')).resolves.not.toBeNull();
      expect(runCommand).toHaveBeenCalledTimes(1);

      // The run keeps failing: a fresh latch inside the window must not buy a fresh spawn.
      service.reportRuntimeAuthFailure('claude');
      now += 59_000;
      await expect(service.verifyRuntimeAuthFailure('claude')).resolves.toBeNull();
      expect(runCommand).toHaveBeenCalledTimes(1);

      now += 2_000;
      await expect(service.verifyRuntimeAuthFailure('claude')).resolves.not.toBeNull();
      expect(runCommand).toHaveBeenCalledTimes(2);
    });

    it('arms one deferred re-check when the cooldown declines a verification', async () => {
      let now = 1_000;
      const retries: Array<{ fn: () => void; delay: number }> = [];
      let cancelled = 0;
      const runCommand = runner();
      const service = new ProviderAuthService({
        runCommand,
        now: () => now,
        scheduleRuntimeRetry: (fn, delayMs) => {
          const entry = { fn, delay: delayMs };
          retries.push(entry);
          return () => {
            cancelled += 1;
            const index = retries.indexOf(entry);
            if (index >= 0) retries.splice(index, 1);
          };
        },
        createAuthFailureId: () => 'incident-1',
      });

      // The first incident verifies clean and clears.
      service.reportRuntimeAuthFailure('claude');
      await expect(service.verifyRuntimeAuthFailure('claude')).resolves.not.toBeNull();
      expect(runCommand).toHaveBeenCalledTimes(1);

      // A second incident inside the window is declined — but must not become a dead end: the
      // watcher only fires on the latch edge, so without a deferred re-check this incident
      // would stand until Settings' Try again no matter what the credentials did.
      service.reportRuntimeAuthFailure('claude');
      now += 59_000;
      await expect(service.verifyRuntimeAuthFailure('claude')).resolves.toBeNull();
      expect(runCommand).toHaveBeenCalledTimes(1);
      expect(retries).toEqual([expect.objectContaining({ delay: 1_000 })]);

      // Later declined requests re-arm the one retry instead of stacking another.
      now += 500;
      await expect(service.verifyRuntimeAuthFailure('claude')).resolves.toBeNull();
      expect(retries).toEqual([expect.objectContaining({ delay: 500 })]);
      expect(cancelled).toBe(1);

      // The window closes, the deferred re-check runs, and the standing incident gets its own
      // answer — no human in the loop.
      now += 500;
      retries[0]!.fn();
      // bound: the provider command callback must publish this step before the next action.
      await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(2), { timeout: 10_000 });
      await expect(service.status()).resolves.toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({ provider: 'claude', status: 'connected' }),
        ]),
      });
    });

    it('keeps cooldown retries independent and drops a superseded generation', async () => {
      let now = 0;
      const retries = new Set<() => void>();
      const runCommand = runner(() => now < 60_000 ? loggedOutClaude : connectedResults.claude!);
      const service = new ProviderAuthService({
        runCommand,
        now: () => now,
        scheduleRuntimeRetry: (fn) => {
          retries.add(fn);
          return () => retries.delete(fn);
        },
      });
      for (const id of ['a', 'b']) {
        const profile = { id, configDir: `/${id}` };
        service.reportRuntimeAuthFailure('claude', id);
        await service.verifyRuntimeAuthFailure('claude', profile);
        for (let i = 0; i < 2; i++) {
          service.reportRuntimeAuthFailure('claude', id);
          await service.verifyRuntimeAuthFailure('claude', profile);
        }
      }
      expect(runCommand).toHaveBeenCalledTimes(2);
      expect(retries.size).toBe(2);
      const newer = service.reportRuntimeAuthFailure('claude', 'a');
      now = 60_000;
      for (const retry of retries) retry();
      // bound: wait for B's deferred probe to publish its answer.
      await vi.waitFor(() => expect(service.peekProfileStatus('claude', 'b')?.status).toBe('connected'));
      expect(runCommand).toHaveBeenCalledTimes(3);
      expect(service.peekProfileStatus('claude', 'a')).toEqual(newer?.status);
    });

    it('does not apply an old account check after the same id is reused', async () => {
      const service = new ProviderAuthService({ runCommand: runner() });
      service.reportRuntimeAuthFailure('claude', 'work');
      const pending = service.recheckAccount('claude', { id: 'work', configDir: '/old' });
      service.discardAccount('claude', 'work');
      expect(service.runtimeFailureId('claude', 'work')).toBeUndefined();
      await expect(pending).resolves.toMatchObject({ status: 'unknown' });
      expect(service.peekProfileStatus('claude', 'work')).toBeUndefined();
    });

    it('shows a cold named failure only on the rejected account', async () => {
      const service = new ProviderAuthService({ runCommand: runner() });
      const report = service.reportRuntimeAuthFailure('claude', 'work')!;
      expect(service.peekProfileStatus('claude', 'work')).toMatchObject({
        profileId: 'work', status: 'disconnected', authFailureId: report.status.authFailureId,
      });
      await expect(service.profileStatus('claude', { id: 'work', configDir: '/work' })).resolves.toEqual(report.status);
      expect(service.peekProfileStatus('codex', 'work')).toBeUndefined();
      await expect(statuses(service)).resolves.toMatchObject({ claude: { status: 'connected' } });
      expect(service.clearRuntimeAuthFailure('claude', report.status.authFailureId)).toBe(false);
      expect(service.clearRuntimeAuthFailure('claude', report.status.authFailureId, 'work')).toBe(true);
    });

    it('overlays a rejection arriving during a named probe without touching the default', async () => {
      const service = new ProviderAuthService({ runCommand: runner() });
      const profile = { id: 'work', configDir: '/work' };
      const pending = service.profileStatus('claude', profile);
      const report = service.reportRuntimeAuthFailure('claude', 'work')!;
      await expect(pending).resolves.toEqual(report.status);
      await expect(service.profileStatus('claude', profile)).resolves.toEqual(report.status);
      expect(service.runtimeFailureId('claude')).toBeUndefined();
      await expect(service.verifyRuntimeAuthFailure('claude')).resolves.toBeNull();
      expect(service.peekProfileStatus('claude', 'work')).toEqual(report.status);
    });

    it('rechecks through cooldown, keeping unknown distinct from logout', async () => {
      const profile = { id: 'work', configDir: '/work' };
      const runCommand = vi.fn<RunProviderCommand>()
        .mockResolvedValueOnce(loggedOutClaude)
        .mockRejectedValueOnce(new Error('probe failed'))
        .mockResolvedValueOnce(connectedResults.claude!);
      const service = new ProviderAuthService({ runCommand });
      const report = service.reportRuntimeAuthFailure('claude', profile.id)!;
      await service.verifyRuntimeAuthFailure('claude', profile);
      await expect(service.recheckAccount('claude', profile)).resolves.toMatchObject({
        profileId: 'work', status: 'unknown', authFailureId: report.status.authFailureId,
      });
      expect(service.runtimeFailureId('claude', profile.id)).toBe(report.status.authFailureId);
      await expect(service.recheckAccount('claude', profile)).resolves.toMatchObject({ status: 'connected' });
      expect(service.runtimeFailureId('claude', profile.id)).toBeUndefined();
      expect(runCommand).toHaveBeenLastCalledWith('claude', ['auth', 'status', '--json'], 10_000, {
        CLAUDE_CONFIG_DIR: '/work',
      });
    });

    it('does not offer sign-in when a named recheck finds no CLI', async () => {
      const service = new ProviderAuthService({
        runCommand: runner(() => ({ stdout: '', stderr: '', exitCode: null, errorCode: 'ENOENT' })),
      });
      const report = service.reportRuntimeAuthFailure('claude', 'work')!;
      await expect(service.recheckAccount('claude', { id: 'work', configDir: '/work' })).resolves.toMatchObject({
        status: 'not-installed', authFailureId: report.status.authFailureId,
      });
    });

    it('keeps a repeated default rejection during recheck without changing its id', async () => {
      const service = new ProviderAuthService({ runCommand: runner() });
      const first = service.reportRuntimeAuthFailure('claude', 'default')!;
      const checking = service.recheckAccount('claude');
      const newer = service.reportRuntimeAuthFailure('claude')!;
      expect(newer.transitioned).toBe(false);
      expect(service.runtimeFailureGeneration('claude', 'default')).toBeGreaterThan(first.generation);
      expect(service.runtimeFailureId('claude')).toBe(first.status.authFailureId);
      await expect(checking).resolves.toMatchObject({ status: 'unknown', authFailureId: first.status.authFailureId });
    });

    it.each(['none', 'targeted', 'all'])('does not cache or clear from a stale successful recheck (eviction: %s)', async eviction => {
      const profile = { id: 'work', configDir: '/work' };
      let release!: (result: ProviderCommandResult) => void;
      const older = new Promise<ProviderCommandResult>((resolve) => { release = resolve; });
      const runCommand = vi.fn<RunProviderCommand>().mockReturnValueOnce(older).mockResolvedValueOnce(loggedOutClaude);
      const service = new ProviderAuthService({ runCommand });
      const report = service.reportRuntimeAuthFailure('claude', 'work')!;
      const checking = service.recheckAccount('claude', profile);
      await expect(service.recheckAccount('claude', profile)).resolves.toEqual(report.status);
      if (eviction === 'targeted') service.forgetProfileStatus('claude', profile.id);
      if (eviction === 'all') service.forgetProfileStatus();
      release(connectedResults.claude!);
      await expect(checking).resolves.toMatchObject({ status: 'unknown', authFailureId: report.status.authFailureId });
      expect(service.clearRuntimeAuthFailure('claude', report.status.authFailureId, 'work')).toBe(true);
      expect(service.peekProfileStatus('claude', 'work')?.status).toBe(eviction === 'none' ? 'disconnected' : undefined);
    });

    it('answers only the generation a check was asked about', async () => {
      // The runtime watcher resolves the failing account ASYNC before checking: a newer failure
      // can advance the incident during that wait. A check that observed the older generation
      // must stand down instead of probing and clearing the newer incident it never saw.
      const runCommand: RunProviderCommand = vi.fn(async () => connectedResults.claude!);
      const service = new ProviderAuthService({
        runCommand,
        now: () => 1_000,
        createAuthFailureId: () => 'incident-1',
      });

      service.reportRuntimeAuthFailure('claude', 'a');
      // A newer failure arrives while the watcher is still resolving the account.
      service.reportRuntimeAuthFailure('claude', 'a');

      await expect(service.verifyRuntimeAuthFailure(
        'claude',
        { id: 'a', configDir: '/a' },
        { generation: 1 },
      )).resolves.toBeNull();
      expect(runCommand).not.toHaveBeenCalled();
      // A check that observed the CURRENT generation proceeds as usual.
      await expect(service.verifyRuntimeAuthFailure(
        'claude',
        { id: 'a', configDir: '/a' },
        { generation: 2 },
      )).resolves.toEqual({ provider: 'claude', status: 'connected', profileId: 'a' });
      await expect(service.status()).resolves.toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({ provider: 'claude', status: 'connected' }),
        ]),
      });
    });

    it('never answers an older question: a rejection arriving mid-probe survives', async () => {
      const ids = ['incident-1', 'incident-2'];
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      const runCommand = vi.fn(async (executable: string) => {
        await waiting;
        return resultFor(executable);
      });
      const service = new ProviderAuthService({ runCommand, createAuthFailureId: () => ids.shift()! });
      service.reportRuntimeAuthFailure('claude');

      const verifying = service.verifyRuntimeAuthFailure('claude');
      // bound: the provider command callback must publish this step before the next action.
      await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      // Recovery began, then the user acknowledged incident-1 and the runner rejected them again.
      expect(service.clearRuntimeAuthFailure('claude', 'incident-1')).toBe(true);
      service.reportRuntimeAuthFailure('claude');
      release();

      await expect(verifying).resolves.toBeNull();
      await expect(service.status()).resolves.toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({ provider: 'claude', status: 'disconnected', authFailureId: 'incident-2' }),
        ]),
      });
    });

    it('never clears a newer failure reported while the probe was in flight', async () => {
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      const runCommand = vi.fn(async (executable: string) => {
        await waiting;
        return resultFor(executable);
      });
      const service = new ProviderAuthService({ runCommand, createAuthFailureId: () => 'incident-1' });
      service.reportRuntimeAuthFailure('claude');

      const verifying = service.verifyRuntimeAuthFailure('claude');
      // bound: the provider command callback must publish this step before the next action.
      await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      // A second run on the same account fails while the
      // self-check is in flight. The latch does not transition (same incident id), so the watcher
      // will never re-check what this answer would wrongly clear; the answer must not clear it.
      service.reportRuntimeAuthFailure('claude');
      release();

      await expect(verifying).resolves.toBeNull();
      await expect(service.status()).resolves.toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({ provider: 'claude', status: 'disconnected', authFailureId: 'incident-1' }),
        ]),
      });
    });

    it('collapses concurrent self-checks onto the one already in flight', async () => {
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      const runCommand = vi.fn(async (executable: string) => {
        await waiting;
        return resultFor(executable);
      });
      const service = new ProviderAuthService({ runCommand, createAuthFailureId: () => 'incident-1' });
      service.reportRuntimeAuthFailure('claude');

      const first = service.verifyRuntimeAuthFailure('claude');
      // bound: the provider command callback must publish this step before the next action.
      await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(1), { timeout: 10_000 });
      await expect(service.verifyRuntimeAuthFailure('claude')).resolves.toBeNull();
      release();

      await expect(first).resolves.toEqual({ provider: 'claude', status: 'connected' });
      expect(runCommand).toHaveBeenCalledTimes(1);
    });

    it('folds the verified row into the cache instead of uncovering an older answer', async () => {
      // What the cockpit last heard about Claude, then what the CLI says when the latch is checked.
      const claudeAnswers: ProviderCommandResult[] = [
        { stdout: 'not json at all', stderr: '', exitCode: 0 },
        { stdout: '{"loggedIn":true}', stderr: '', exitCode: 0 },
      ];
      const service = new ProviderAuthService({
        runCommand: runner((executable) => (
          executable === 'claude'
            ? claudeAnswers.shift() ?? connectedResults.claude!
            : resultFor(executable)
        )),
        now: () => 1_000,
        createAuthFailureId: () => 'incident-1',
      });

      await expect(statuses(service)).resolves.toMatchObject({ claude: { status: 'unknown' } });
      service.reportRuntimeAuthFailure('claude');
      await expect(service.verifyRuntimeAuthFailure('claude'))
        .resolves.toEqual({ provider: 'claude', status: 'connected' });

      // peekStatus never spawns, so this is the cache itself: dropping the latch must not put the
      // stale `unknown` back on screen in place of the answer the self-check just got.
      expect(service.peekStatus()).toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({ provider: 'claude', status: 'connected' }),
        ]),
      });
    });

    it('verifies the named account the failing step ran under, not the default login', async () => {
      const runCommand = runner();
      const service = new ProviderAuthService({ runCommand, createAuthFailureId: () => 'incident-1' });
      service.reportRuntimeAuthFailure('claude', 'work');

      const row = await service.verifyRuntimeAuthFailure('claude', { id: 'work', configDir: '/work' });

      expect(row).toEqual({ provider: 'claude', status: 'connected', profileId: 'work' });
      expect(runCommand).toHaveBeenCalledWith('claude', ['auth', 'status', '--json'], 10_000, {
        CLAUDE_CONFIG_DIR: '/work',
      });
      expect(runCommand).toHaveBeenCalledTimes(1);
      // The answer is filed under the account it belongs to…
      expect(service.peekProfileStatus('claude', 'work')).toEqual(row);
      // …never under the provider row a named account must not speak for.
      expect(service.peekStatus()).toBeUndefined();
    });

    it('keeps the incident when the named account confirms the logout', async () => {
      // The DEFAULT login is fine — that answer must not clear an incident raised by `work`.
      const runCommand: RunProviderCommand = vi.fn(async (_executable, _args, _timeout, env) => (
        env?.CLAUDE_CONFIG_DIR === '/work' ? loggedOutClaude : resultFor('claude')
      ));
      const service = new ProviderAuthService({ runCommand, createAuthFailureId: () => 'incident-1' });
      service.reportRuntimeAuthFailure('claude', 'work');

      await expect(service.verifyRuntimeAuthFailure('claude', { id: 'work', configDir: '/work' }))
        .resolves.toBeNull();
      // The account's own cache learns the logout, so the start gate cannot start it on an older
      // connected answer (hearsay-tools/squawk#4116).
      expect(service.peekProfileStatus('claude', 'work')).toMatchObject({ provider: 'claude', status: 'disconnected', profileId: 'work' });
      await expect(service.status()).resolves.toMatchObject({
        providers: expect.arrayContaining([
          expect.objectContaining({ provider: 'claude', status: 'connected' }),
        ]),
      });
    });

    it('survives a full probe that lands after the recovery', async () => {
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      let claudeCalls = 0;
      const runCommand = vi.fn(async (executable: string) => {
        await waiting;
        if (executable !== 'claude') return resultFor(executable);
        // Call 1 belongs to the in-flight full probe and answers `unknown`;
        // call 2 is the self-check, and it is the newer truth.
        claudeCalls += 1;
        return claudeCalls === 1
          ? { stdout: 'not json at all', stderr: '', exitCode: 0 }
          : connectedResults.claude!;
      });
      const service = new ProviderAuthService({ runCommand, createAuthFailureId: () => 'incident-1' });

      const background = service.status();
      // bound: the provider command callback must publish this step before the next action.
      await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(ROSTER), { timeout: 10_000 });
      service.reportRuntimeAuthFailure('claude');
      const verifying = service.verifyRuntimeAuthFailure('claude');
      // bound: the provider command callback must publish this step before the next action.
      await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(ROSTER + 1), { timeout: 10_000 });
      release();

      await expect(verifying).resolves.toEqual({ provider: 'claude', status: 'connected' });
      await background;
      // The full probe landed last with `unknown` for Claude; the correction must survive it —
      // a latch that clears and then reads `unknown` again trades the red banner for a grey one.
      // bound: the provider command callback must publish this step before the next action.
      await vi.waitFor(() => {
        expect(service.peekStatus()).toMatchObject({
          providers: expect.arrayContaining([
            expect.objectContaining({ provider: 'claude', status: 'connected' }),
          ]),
        });
      }, { timeout: 10_000 });
    });

    it('does not let an older in-flight probe overwrite the verified row', async () => {
      let release!: () => void;
      const waiting = new Promise<void>((resolve) => { release = resolve; });
      let gate = false;
      let claudeCalls = 0;
      const runCommand = vi.fn(async (executable: string) => {
        if (gate) await waiting;
        if (executable !== 'claude') return resultFor(executable);
        claudeCalls += 1;
        // Call 1: the cached cold answer (`unknown`). Call 2: the refresh probe, gathered BEFORE
        // the recovery. Call 3: the self-check, connected.
        return claudeCalls === 1
          ? { stdout: 'not json at all', stderr: '', exitCode: 0 }
          : claudeCalls === 2
            ? loggedOutClaude
            : connectedResults.claude!;
      });
      const service = new ProviderAuthService({ runCommand, createAuthFailureId: () => 'incident-1' });

      await expect(statuses(service)).resolves.toMatchObject({ claude: { status: 'unknown' } });
      gate = true;
      const refresh = service.status({ refresh: true });
      // bound: the provider command callback must publish this step before the next action.
      await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(2 * ROSTER), { timeout: 10_000 });
      service.reportRuntimeAuthFailure('claude');
      const verifying = service.verifyRuntimeAuthFailure('claude');
      // bound: the provider command callback must publish this step before the next action.
      await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(2 * ROSTER + 1), { timeout: 10_000 });
      release();

      await expect(verifying).resolves.toEqual({ provider: 'claude', status: 'connected' });
      await refresh;
      // bound: the provider command callback must publish this step before the next action.
      await vi.waitFor(() => {
        expect(service.peekStatus()).toMatchObject({
          providers: expect.arrayContaining([
            expect.objectContaining({ provider: 'claude', status: 'connected' }),
          ]),
        });
      }, { timeout: 10_000 });
    });

    it('fences a verified account row against an older profile probe landing late', async () => {
      // The per-account probe is already in flight when the self-check answers; the older answer
      // must not overwrite the newer verified row in the per-account cache — the same fence the
      // default cache's generation guard provides.
      let releaseProfileProbe!: () => void;
      let releaseVerification!: () => void;
      const profileProbeGate = new Promise<void>((resolve) => { releaseProfileProbe = resolve; });
      const verificationGate = new Promise<void>((resolve) => { releaseVerification = resolve; });
      let claudeCalls = 0;
      const runCommand = vi.fn(async (executable: string, _args, _timeout, _env) => {
        if (executable !== 'claude') return resultFor(executable);
        claudeCalls += 1;
        // Call 1: the account probe, gathered BEFORE the recovery. Call 2: the self-check.
        if (claudeCalls === 1) {
          await profileProbeGate;
          return { stdout: '{"loggedIn":false}', stderr: '', exitCode: 1 };
        }
        await verificationGate;
        return connectedResults.claude!;
      });
      const service = new ProviderAuthService({ runCommand, createAuthFailureId: () => 'incident-1' });

      const profileProbe = service.profileStatus('claude', { id: 'work', configDir: '/work' });
      // bound: the provider command callback must publish this step before the next action.
      await vi.waitFor(() => expect(claudeCalls).toBe(1), { timeout: 10_000 });
      service.reportRuntimeAuthFailure('claude', 'work');
      const verifying = service.verifyRuntimeAuthFailure('claude', { id: 'work', configDir: '/work' });
      // bound: the provider command callback must publish this step before the next action.
      await vi.waitFor(() => expect(claudeCalls).toBe(2), { timeout: 10_000 });

      releaseVerification();
      await expect(verifying)
        .resolves.toEqual({ provider: 'claude', status: 'connected', profileId: 'work' });
      // The older account probe lands afterwards; the cache must keep the verified answer.
      releaseProfileProbe();
      await expect(profileProbe).resolves.toMatchObject({ status: 'disconnected' });
      expect(service.peekProfileStatus('claude', 'work'))
        .toEqual({ provider: 'claude', status: 'connected', profileId: 'work' });
    });

    it('is a no-op when nothing was latched', async () => {
      const runCommand = runner();
      const service = new ProviderAuthService({ runCommand });

      await expect(service.verifyRuntimeAuthFailure('claude')).resolves.toBeNull();
      expect(runCommand).not.toHaveBeenCalled();
    });

    it.each(['HSQ_DRY_RUN', 'HSQ_AGENT_MODELS_LOCKED'])(
      'probes nothing under %s=1',
      async (variable) => {
        const runCommand = runner();
        const service = new ProviderAuthService({ runCommand });
        expect(service.reportRuntimeAuthFailure('claude')).not.toBeNull();
        process.env[variable] = '1';

        await expect(service.verifyRuntimeAuthFailure('claude')).resolves.toBeNull();
        expect(runCommand).not.toHaveBeenCalled();
      },
    );
  });

  it('applies a runtime failure that arrives while an ordinary probe is in flight', async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const runCommand = vi.fn(async (executable: string) => {
      await waiting;
      return resultFor(executable);
    });
    const service = new ProviderAuthService({ runCommand });

    const pending = service.status();
    // bound: the provider command callback must publish this step before the next action.
    await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(ROSTER), { timeout: 10_000 });
    service.reportRuntimeAuthFailure('claude');
    release();

    await expect(pending.then(({ providers }) => providers[0])).resolves.toMatchObject({
      provider: 'claude',
      status: 'disconnected',
    });
  });

  it('keeps exact HSQ_AGENT_MODELS_LOCKED=1 connected without credential probes or runtime invalidation', async () => {
    process.env.HSQ_AGENT_MODELS_LOCKED = '1';
    const runCommand = runner();
    const createAuthFailureId = vi.fn(() => 'unused-incident');
    const service = new ProviderAuthService({ runCommand, createAuthFailureId });

    expect(providerAuthChecksDisabled()).toBe(true);
    expect(service.reportRuntimeAuthFailure('claude')).toBeNull();
    await expect(service.status({ refresh: true })).resolves.toEqual({
      providers: PROVIDER_IDS.map(provider => ({ provider, status: 'connected' })),
    });
    expect(runCommand).not.toHaveBeenCalled();
    expect(createAuthFailureId).not.toHaveBeenCalled();
  });

  it('reads every named account connected under HSQ_AGENT_MODELS_LOCKED=1, as status() does', async () => {
    const runCommand = runner();
    const service = new ProviderAuthService({ runCommand });
    process.env.HSQ_AGENT_MODELS_LOCKED = '1';

    // A named account must not read signed out while its provider reads connected
    // (hearsay-tools/squawk#4116): the cockpit would drop it and the start would switch accounts.
    await expect(service.profileStatus('claude', { id: 'work', configDir: '/work' }))
      .resolves.toEqual({ provider: 'claude', status: 'connected', profileId: 'work' });
    expect(service.peekProfileStatus('claude', 'work')).toEqual({ provider: 'claude', status: 'connected', profileId: 'work' });
    expect(runCommand).not.toHaveBeenCalled();
  });

  it.each(['0', 'true', 'yes', ''])(
    'does not disable provider checks for HSQ_AGENT_MODELS_LOCKED=%j',
    (value) => {
      process.env.HSQ_AGENT_MODELS_LOCKED = value;
      expect(providerAuthChecksDisabled()).toBe(false);
    },
  );

  it('coalesces ordinary and refresh callers while a probe is in flight', async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const runCommand = vi.fn(async (executable: string) => {
      await waiting;
      return resultFor(executable);
    });
    const service = new ProviderAuthService({ runCommand });

    const ordinary = service.status();
    const refresh = service.status({ refresh: true });
    expect(refresh).toBe(ordinary);
    // bound: the provider command callback must publish this step before the next action.
    await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(ROSTER), { timeout: 10_000 });
    release();
    await expect(Promise.all([ordinary, refresh])).resolves.toHaveLength(2);
    await expect(ordinary).resolves.toMatchObject({
      providers: expect.arrayContaining([expect.objectContaining({ provider: 'claude', status: 'connected' })]),
    });
    expect(runCommand).toHaveBeenCalledTimes(ROSTER);
  });

  it('gives ordinary callers one shared visible promise for a fresh probe after a latch', async () => {
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const runCommand = vi.fn(async (executable: string) => {
      await waiting;
      return resultFor(executable);
    });
    const service = new ProviderAuthService({ runCommand });
    service.reportRuntimeAuthFailure('claude');

    const refresh = service.status({ refresh: true });
    const ordinary = service.status();

    expect(refresh).toBe(ordinary);
    // bound: the provider command callback must publish this step before the next action.
    await vi.waitFor(() => expect(runCommand).toHaveBeenCalledTimes(ROSTER), { timeout: 10_000 });
    release();
    await expect(ordinary.then(({ providers }) => providers[0])).resolves.toMatchObject({
      provider: 'claude',
      status: 'disconnected',
    });
  });

  it('uses HSQ_CODEX_BIN and HSQ_OPENCODE_BIN for both probe and login commands', async () => {
    process.env.HSQ_CODEX_BIN = '/tools/codex custom';
    process.env.HSQ_OPENCODE_BIN = '/tools/opencode custom';
    const runCommand = runner();
    const service = new ProviderAuthService({ runCommand, platform: 'linux' });

    await service.status();
    expect(runCommand).toHaveBeenCalledWith('/tools/codex custom', ['login', 'status'], 10_000);
    expect(runCommand).toHaveBeenCalledWith('/tools/opencode custom', ['auth', 'list'], 10_000);
    expect(service.loginCommand('codex')).toBe("'/tools/codex custom' login");
    expect(service.loginCommand('opencode')).toBe("'/tools/opencode custom' auth login");
  });

  it('uses HSQ_PI_BIN for the model-availability probe and interactive login', async () => {
    process.env.HSQ_PI_BIN = '/tools/pi custom';
    const runCommand = runner((executable) =>
      executable === '/tools/pi custom' ? connectedResults.pi! : resultFor(executable));
    const service = new ProviderAuthService({ runCommand, platform: 'linux' });

    await service.status();
    expect(runCommand).toHaveBeenCalledWith('/tools/pi custom', ['--list-models'], 10_000);
    expect(service.loginCommand('pi')).toBe("'/tools/pi custom' /login");
  });

  it('leaves Claude verification argv unchanged when permission env vars are set', async () => {
    process.env.HSQ_CLAUDE_PERMISSION_MODE = 'bypass';
    process.env.HSQ_CLAUDE_SETTING_SOURCES = 'user,project,local';
    const runCommand = runner();
    const service = new ProviderAuthService({ runCommand, platform: 'linux' });

    await service.status();
    expect(runCommand).toHaveBeenCalledWith('claude', ['auth', 'status', '--json'], 10_000);
    expect(service.loginCommand('claude')).toBe("'claude' auth login");
  });

  it('uses the documented HSQ_CLAUDE_BIN override for both probe and login commands', async () => {
    process.env.HSQ_CLAUDE_BIN = '/tools/claude custom';
    const runCommand = runner((executable) =>
      executable === '/tools/claude custom' ? connectedResults.claude! : resultFor(executable));
    const service = new ProviderAuthService({ runCommand, platform: 'linux' });

    await service.status();
    expect(runCommand).toHaveBeenCalledWith('/tools/claude custom', ['auth', 'status', '--json'], 10_000);
    expect(service.loginCommand('claude')).toBe("'/tools/claude custom' auth login");
  });

  it('renders POSIX and Windows login commands safely for executable special characters', () => {
    process.env.HSQ_CODEX_BIN = "a path/'codex'";
    process.env.HSQ_OPENCODE_BIN = 'C:\\Program Files\\op%en&co!de".exe';

    expect(new ProviderAuthService({ platform: 'linux' }).loginCommand('codex'))
      .toBe("'a path/'\\''codex'\\''' login");
    expect(new ProviderAuthService({ platform: 'win32' }).loginCommand('opencode'))
      .toBe('"C:\\Program Files\\op^%en^&co^!de^".exe" auth login');
  });

  it('reports every provider connected in HSQ_DRY_RUN without executing a command', async () => {
    process.env.HSQ_DRY_RUN = '1';
    const runCommand = runner();
    const createAuthFailureId = vi.fn(() => 'unused-incident');
    const service = new ProviderAuthService({ runCommand, createAuthFailureId });
    expect(service.reportRuntimeAuthFailure('claude')).toBeNull();
    expect(createAuthFailureId).not.toHaveBeenCalled();

    await expect(service.status()).resolves.toEqual({
      providers: PROVIDER_IDS.map(provider => ({ provider, status: 'connected' })),
    });
    expect(runCommand).not.toHaveBeenCalled();
  });

  describe('per-account status (spec 2026-07-29-agent-profiles)', () => {
    it('probes an account with its own config dir in the environment', async () => {
      const runCommand = runner();
      const service = new ProviderAuthService({ runCommand });

      const row = await service.profileStatus('claude', { id: 'work', configDir: '/home/u/.claude-klaudiusz' });

      expect(row).toEqual({ provider: 'claude', status: 'connected', profileId: 'work' });
      expect(runCommand).toHaveBeenCalledWith('claude', ['auth', 'status', '--json'], 10_000, {
        CLAUDE_CONFIG_DIR: '/home/u/.claude-klaudiusz',
      });
    });

    it('keeps `status()` byte-identical — the default probe still gets THREE arguments', async () => {
      const runCommand = runner();
      const service = new ProviderAuthService({ runCommand });
      await service.status();
      // `runCommand` is an injected seam; handing every existing implementation a trailing
      // `undefined` would change the zero-config path for no gain.
      expect(runCommand).toHaveBeenCalledWith('claude', ['auth', 'status', '--json'], 10_000);
    });

    it('never carries `profileId` on the rows `status()` builds', async () => {
      const service = new ProviderAuthService({ runCommand: runner() });
      const { providers } = await service.status();
      expect(providers.every((row) => !('profileId' in row))).toBe(true);
    });

    it('keeps peeking after the probe window closes — a peek blocks nothing', async () => {
      // The window exists to stop a stale NEGATIVE from blocking a run. A peek only fills in a dot
      // on a settings page, so applying it there made the cache expire in 5s on any machine with
      // one provider logged out (most of them) and put the shell-out back on the page load.
      let now = 1_000;
      let spawns = 0;
      const service = new ProviderAuthService({
        now: () => now,
        runCommand: async (executable) => {
          spawns += 1;
          return executable === 'claude'
            ? { stdout: '{"loggedIn":false}', stderr: '', exitCode: 1 }
            : resultFor(executable);
        },
      });

      await service.status();
      await service.profileStatus('claude', { id: 'work', configDir: '/work' });
      const before = spawns;
      now += 60 * 60_000; // an hour later

      expect(service.peekStatus()?.providers).toHaveLength(ROSTER);
      expect(service.peekProfileStatus('claude', 'work')).toBeDefined();
      expect(spawns).toBe(before); // …and still nothing spawned
    });

    it('peeks the cache without probing, and reports a miss rather than spawning', async () => {
      // The accounts listing reads through these: a peek that spawned would put a CLI shell-out
      // back on a page load, which is the regression this pair exists to prevent.
      let spawns = 0;
      const service = new ProviderAuthService({
        runCommand: async (executable) => {
          spawns += 1;
          return resultFor(executable);
        },
      });

      expect(service.peekStatus()).toBeUndefined();
      expect(service.peekProfileStatus('claude', 'work')).toBeUndefined();
      expect(spawns).toBe(0);

      await service.status();
      await service.profileStatus('claude', { id: 'work', configDir: '/work' });
      const before = spawns;
      expect(service.peekStatus()?.providers).toHaveLength(ROSTER);
      expect(service.peekProfileStatus('claude', 'work')?.profileId).toBe('work');
      expect(spawns).toBe(before);
    });

    it('caches per (provider, account) — two logins never read each other\'s answer', async () => {
      let calls = 0;
      const runCommand: RunProviderCommand = vi.fn(async (executable, args, _timeout, env) => {
        calls += 1;
        // The work account is signed out; the personal one is not.
        return env?.CLAUDE_CONFIG_DIR === '/work'
          ? { stdout: '{"loggedIn":false}', stderr: '', exitCode: 1 }
          : connectedResults.claude!;
      });
      const service = new ProviderAuthService({ runCommand });

      const work = await service.profileStatus('claude', { id: 'work', configDir: '/work' });
      const client = await service.profileStatus('claude', { id: 'client', configDir: '/client' });
      expect(work.status).toBe('disconnected');
      expect(client.status).toBe('connected');
      expect(calls).toBe(2);

      // Both answers are cached independently, on the same asymmetric lifetime `status()` uses
      // (`cacheTtlFor`) — not a flat 5s window; that spelling is what this file's own
      // "cache lifetime is asymmetric on purpose" block replaced.
      expect((await service.profileStatus('claude', { id: 'work', configDir: '/work' })).status)
        .toBe('disconnected');
      expect(calls).toBe(2);

      service.forgetProfileStatus();
      await service.profileStatus('claude', { id: 'work', configDir: '/work' });
      expect(calls).toBe(3);
    });

    it('forgets ONE account, leaving the rest of the warmed cache alone', async () => {
      // This cache is pre-warmed at boot and meant to survive, so evicting every account because
      // one was repointed (or re-checked) would throw away knowledge that is still true.
      let calls = 0;
      const service = new ProviderAuthService({
        runCommand: async () => {
          calls += 1;
          return connectedResults.claude!;
        },
      });
      await service.profileStatus('claude', { id: 'work', configDir: '/work' });
      await service.profileStatus('claude', { id: 'client', configDir: '/client' });
      await service.profileStatus('codex', { id: 'work', configDir: '/codex-klaudiusz' });
      expect(calls).toBe(3);

      service.forgetProfileStatus('claude', 'work');
      // Same id under a different provider is a different account, and is untouched.
      expect(service.peekProfileStatus('codex', 'work')).toBeDefined();
      expect(service.peekProfileStatus('claude', 'client')).toBeDefined();
      expect(service.peekProfileStatus('claude', 'work')).toBeUndefined();

      await service.profileStatus('claude', { id: 'client', configDir: '/client' });
      await service.profileStatus('codex', { id: 'work', configDir: '/codex-klaudiusz' });
      expect(calls).toBe(3);
      await service.profileStatus('claude', { id: 'work', configDir: '/work' });
      expect(calls).toBe(4);
    });

    it('answers connected per account in HSQ_DRY_RUN without executing a command', async () => {
      process.env.HSQ_DRY_RUN = '1';
      const runCommand = runner();
      const service = new ProviderAuthService({ runCommand });
      await expect(service.profileStatus('claude', { id: 'work', configDir: '/work' })).resolves.toEqual({
        provider: 'claude',
        status: 'connected',
        profileId: 'work',
      });
      expect(runCommand).not.toHaveBeenCalled();
    });

    it('aims the login command at the account, and refuses a dir it cannot embed safely', () => {
      const posix = new ProviderAuthService({ platform: 'linux' });
      expect(posix.loginCommand('claude', '/home/u/.claude-klaudiusz'))
        .toBe("export CLAUDE_CONFIG_DIR='/home/u/.claude-klaudiusz'; 'claude' auth login");
      expect(posix.loginCommand('claude', null)).toBe("'claude' auth login");

      const win = new ProviderAuthService({ platform: 'win32' });
      expect(win.loginCommand('codex', 'C:\\codex-klaudiusz'))
        .toBe('set "CODEX_HOME=C:\\codex-klaudiusz" && "codex" login');
      // Fail closed rather than sign the user into a different account than the one they clicked.
      expect(win.loginCommand('codex', 'C:\\bad"dir')).toBeNull();
    });

    it('aims a pi login at the account folder', () => {
      expect(new ProviderAuthService({ platform: 'linux' }).loginCommand('pi', '/home/u/.pi-work/agent'))
        .toBe("export PI_CODING_AGENT_DIR='/home/u/.pi-work/agent'; 'pi' /login");
    });

    it('adds nothing for OpenCode and omp, which carry no named accounts', () => {
      const posix = new ProviderAuthService({ platform: 'linux' });
      expect(posix.loginCommand('opencode', '/oc-work')).toBe("'opencode' auth login");
      expect(posix.loginCommand('omp', '/home/u/.omp/profiles/work')).toBe("'omp' login");
    });
  });
});
