import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { codexRunner } from './codex/definition.ts';
import { buildCodexAppServerEnv } from './codex/codex-app-server-transport.ts';
import { ompRunner } from './omp/definition.ts';
import { buildOmpRunnerEnv } from './omp/omp-runner.ts';
import { opencodeRunner } from './opencode/definition.ts';
import { opencodeServeLaunch } from './opencode/opencode-minimal.ts';
import { piRunner } from './pi/definition.ts';
import { buildPiRunnerEnv } from './pi/pi-runner.ts';
import { clearRuntimeSecrets } from '../core/secret-redaction.ts';
import { registerTrustedAccountEnv } from '../core/provider-key-names.ts';
import type { AgentRunSpec } from '@hearsay-tools/squawk/plugin';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, describe, expect, it, vi } from 'vitest';

sealTestRunners(codexRunner, ompRunner, opencodeRunner, piRunner);

const roots: string[] = [];
afterEach(() => {
  clearRuntimeSecrets();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function account(): string {
  const root = mkdtempSync(join(tmpdir(), 'cez-adapter-provider-'));
  roots.push(root);
  mkdirSync(join(root, 'codex'));
  mkdirSync(join(root, 'pi'));
  mkdirSync(join(root, 'omp'));
  mkdirSync(join(root, 'opencode'));
  writeFileSync(join(root, 'codex', 'config.toml'), '[model_providers.custom]\nenv_key = "CUSTOM_CODEX_ADAPTER"\n');
  writeFileSync(join(root, 'pi', 'models.json'), '{"providers":{"custom":{"apiKey":"CUSTOM_PI_ADAPTER"}}}');
  writeFileSync(join(root, 'omp', 'models.yml'), 'providers:\n  custom:\n    apiKey: CUSTOM_OMP_ADAPTER\n');
  writeFileSync(join(root, 'opencode', 'opencode.jsonc'), '{"provider":{"custom":{"options":{"apiKey":"{env:CUSTOM_OPENCODE_ADAPTER}"}}}}');
  return root;
}

describe('selected provider grants through runner adapter env builders', () => {
  it('keeps cloned overlays bound to the selected runner and home', () => {
    const root = account();
    const cases = [
      ['codex', 'CUSTOM_CODEX_ADAPTER', 'codex', join(root, 'codex'), buildCodexAppServerEnv],
      ['pi', 'CUSTOM_PI_ADAPTER', 'pi', join(root, 'pi'), buildPiRunnerEnv],
      ['omp', 'CUSTOM_OMP_ADAPTER', 'omp', join(root, 'omp'), buildOmpRunnerEnv],
    ] as const;
    for (const [backend, key, value, home, build] of cases) {
      vi.stubEnv(key, value);
      const overlay = { PATH: process.env.PATH ?? '/bin' };
      registerTrustedAccountEnv(overlay, backend, home);
      const env = build({ ...overlay });
      expect(env[key]).toBe(value);
      expect(build({ ...overlay, OTHER_TOOL_ENV: '1' })[key]).toBe(value);
      clearRuntimeSecrets();
      vi.unstubAllEnvs();
    }
  });

  it('keeps provider grants on OpenCode serve launch with tools, minimal mode and resume', () => {
    const root = account();
    vi.stubEnv('CUSTOM_OPENCODE_ADAPTER', 'opencode-adapter-value-long');
    const overlay = { PATH: process.env.PATH ?? '/bin', OPENCODE_CONFIG_DIR: join(root, 'opencode') };
    registerTrustedAccountEnv(overlay, 'opencode', join(root, 'opencode'));
    const spec = {
      env: { ...overlay, OPENCODE_CONFIG_CONTENT: '{}' },
      minimal: true,
      resume: true,
      squawkTools: { name: 'squawk', command: 'node', args: ['tool.js'] },
    } as unknown as AgentRunSpec;
    const launch = opencodeServeLaunch(spec, 40123);
    expect(launch.env.CUSTOM_OPENCODE_ADAPTER).toBe('opencode-adapter-value-long');
    expect(launch.env.OPENCODE_DISABLE_PROJECT_CONFIG).toBe('1');
    expect(JSON.parse(launch.env.OPENCODE_CONFIG_CONTENT!)).toMatchObject({ tools: { '*': false }, permission: { '*': 'deny' } });
  });
});
