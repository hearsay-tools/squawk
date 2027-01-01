import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { FIXTURE_BIN_ENV, FIXTURE_LOGIN } from '../runners/fixture/data.testkit.ts';
import { fixtureRunner } from '../runners/fixture/definition.testkit.ts';
import { ProviderAuthService } from './provider-auth.ts';
import { sealTestRunners } from './runner-registry.testkit.ts';

// Login data that only a plugin runner declares: a status command whose output grows with the user's
// setup (`login.maxBuffer`) and an executable the user can override.
const STATUS_BYTES = 400 * 1024;
sealTestRunners({
  ...fixtureRunner,
  login: { ...FIXTURE_LOGIN, maxBuffer: 4 * 1024 * 1024, executable: () => process.env[FIXTURE_BIN_ENV] ?? 'fixture-runner' },
  loadLogin: async () => ({ parse: result => (result.exitCode === 0 && result.stdout.length === STATUS_BYTES ? 'connected' : null) }),
});

afterEach(() => vi.unstubAllEnvs());

// The real default command seam, because the buffer lives there.
it.skipIf(process.platform === 'win32')('reads a status larger than 256 KiB when the login declares maxBuffer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cez-login-buffer-'));
  try {
    const bin = join(dir, 'fixture-runner');
    writeFileSync(bin, `#!/usr/bin/env node\nprocess.stdout.write('x'.repeat(${STATUS_BYTES}));\n`);
    chmodSync(bin, 0o755);
    vi.stubEnv(FIXTURE_BIN_ENV, bin);
    const { providers } = await new ProviderAuthService().status();
    expect(providers).toEqual([expect.objectContaining({ provider: 'fixture', status: 'connected' })]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('builds the login command from the overridden executable, quoted', () => {
  const service = new ProviderAuthService({ platform: 'linux' });
  expect(service.loginCommand('fixture')).toBe("'fixture-runner' login");
  vi.stubEnv(FIXTURE_BIN_ENV, '/tools/agent custom');
  expect(service.loginCommand('fixture')).toBe("'/tools/agent custom' login");
});
