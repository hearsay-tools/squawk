import { sealTestRunners } from './runner-registry.testkit.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
import { codexRunner } from '../runners/codex/definition.ts';
import { opencodeRunner } from '../runners/opencode/definition.ts';
import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCodexExecutable } from '../runners/codex/codex-app-server-transport.ts';
import './created-runners.testkit.ts';
import { driveSeam } from './harness-parity-core.testkit.ts';
import { OpencodeServerRunner } from '../runners/opencode/opencode-server-runner.ts';

sealTestRunners(claudeRunner, codexRunner, opencodeRunner);

afterEach(() => vi.unstubAllEnvs());
it('selects bundled Codex and OpenCode mocks in dry runs without host binaries', () => {
  vi.stubEnv('HSQ_DRY_RUN', '1');
  vi.stubEnv('HSQ_CODEX_BIN', undefined);
  vi.stubEnv('HSQ_OPENCODE_BIN', undefined);
  const codex = resolveCodexExecutable();
  const opencode = (new OpencodeServerRunner() as unknown as { bin: string }).bin;
  expect(codex).toMatch(/scripts\/mock-codex-app-server\.mjs$/);
  expect(opencode).toMatch(/scripts\/mock-opencode-serve\.mjs$/);
  expect(existsSync(codex)).toBe(true);
  expect(existsSync(opencode)).toBe(true);
});
it('preserves explicit binary overrides during dry runs', () => {
  vi.stubEnv('HSQ_DRY_RUN', '1');
  vi.stubEnv('HSQ_CODEX_BIN', '/configured/codex');
  vi.stubEnv('HSQ_OPENCODE_BIN', '/configured/opencode');
  expect(resolveCodexExecutable()).toBe('/configured/codex');
  expect(resolveCodexExecutable('/explicit/codex')).toBe('/explicit/codex');
  expect((new OpencodeServerRunner() as unknown as { bin: string }).bin).toBe('/configured/opencode');
  expect((new OpencodeServerRunner({ bin: '/explicit/opencode' }) as unknown as { bin: string }).bin).toBe('/explicit/opencode');
});
it('dry-run OpenCode Continue in the same cwd resumes without HSQ_MOCK_ARGS_FILE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cez-dry-opencode-cwd-'));
  const store = join(tmpdir(), `cez-mock-opencode-sessions-${createHash('sha256').update(dir).digest('hex')}.json`);
  try {
    const first = await driveSeam('opencode', 'baseline', { spec: { cwd: dir } });
    expect(first.v1.filter(event => event.type === 'error')).toEqual([]);
    const session = first.v1.find(event => event.type === 'session');
    expect(session).toEqual(expect.objectContaining({ type: 'session', sessionId: expect.stringMatching(/^ses_mock_/), resumed: false }));
    const sessionId = (session as { sessionId: string }).sessionId;
    const second = await driveSeam('opencode', 'baseline', {
      spec: { cwd: dir, resume: true, sessionId },
    });
    expect(second.v1.filter(event => event.type === 'error')).toEqual([]);
    expect(second.v1.filter(event => event.type === 'note' && String(event.message).includes('no longer exists'))).toEqual([]);
    expect(second.v1.find(event => event.type === 'session')).toEqual(expect.objectContaining({ sessionId, resumed: true }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(store, { force: true });
  }
}, 30_000);
