import { BUILT_IN_RUNNER_IDS } from './built-in-runner-ids.testkit.ts';
import { Home } from '../home/home.ts';
import { testHome, useTestHome } from '../home/test-home.testkit.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { driveSeam } from './harness-parity.testkit.ts';
import { mockEnvRecording } from './mock-env-record.testkit.ts';

afterEach(() => vi.unstubAllEnvs());
for (const backend of BUILT_IN_RUNNER_IDS) {
  it.each(['0', '1'])(`${backend} native child omits the cockpit home with full-env=%s`, async (full) => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-child-home-'));
    try {
      useTestHome(Home.sandbox(testHome().rootOverride ?? testHome().root));
      vi.stubEnv('CEZ_AGENT_ENV_FULL', full);
      vi.stubEnv('CEZ_ENV_PASSTHROUGH', 'CEZ_HOME');
      const recording = mockEnvRecording(dir, ['CEZ_HOME']);
      const obs = await driveSeam(backend, 'baseline', { spec: { env: recording.env } });
      expect(obs.v1.filter(event => event.type === 'error')).toEqual([]);
      expect(recording.seenByMock(backend)).toEqual({ CEZ_HOME: null });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }, 30_000); // bound: native mock startup and runner teardown on a loaded host.
}
