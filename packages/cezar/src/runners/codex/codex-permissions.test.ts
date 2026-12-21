import { sealTestRunners } from '../../core/runner-registry.testkit.ts';
import { claudeRunner } from '../claude/definition.ts';
import { codexRunner } from './definition.ts';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CODEX_MINIMAL_CONFIG } from './codex-thread-config.ts';
import '../../core/created-runners.testkit.ts';
import { driveSeam } from '../../core/harness-parity-core.testkit.ts';
import { seamEventLog } from '../../core/seam-event-log.testkit.ts';

sealTestRunners(claudeRunner, codexRunner);

const directories: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });

// Native JSON-RPC fixtures: Codex ConfigRequirementsReadResponse, generated locally
// with `codex app-server generate-ts --experimental` (2026-09-30), and
// https://learn.chatgpt.com/docs/app-server#read-admin-requirements-configrequirementsread.
const managedCases = [
  { name: 'empty non-null requirements', requirements: {} },
  { name: 'Baseline sandbox allow-list', requirements: { allowedSandboxModes: ['read-only', 'workspace-write'] } },
  { name: 'read-only only', requirements: { allowedSandboxModes: ['read-only'] } },
  { name: 'managed profile default', requirements: { allowedPermissionProfiles: { locked: true }, defaultPermissions: 'locked' } },
  { name: 'managed network', requirements: { network: { enabled: true, allowedDomains: ['example.com'] } } },
];

async function observe(requirements: unknown, resume: boolean, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cez-permissions-')); directories.push(dir);
  const record = join(dir, 'wire.ndjson');
  const log = seamEventLog();
  const obs = await driveSeam('codex', 'baseline', log.drive({
    spec: { resume, sessionId: 'th_mock_1', env: { HSQ_MOCK_ARGS_FILE: record, MOCK_CODEX_REQUIREMENTS: JSON.stringify(requirements), ...extraEnv } },
    whileOpen: async (session, { v1 }) => {
      for (let completed = 1; completed <= 3; completed++) {
        await log.until(() => v1.filter(e => e.type === 'turn-end').length >= completed);
        if (completed < 3) expect(session.sendMessage([{ type: 'text', text: `follow-up ${completed}` }])).toBe(true);
      }
    },
  }));
  const wire = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { obs, wire, thread: wire.find(m => m.method === (resume ? 'thread/resume' : 'thread/start')).params };
}

async function observeMinimal(requirements: unknown, resume: boolean, extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cez-permissions-')); directories.push(dir);
  const record = join(dir, 'wire.ndjson');
  await driveSeam('codex', 'baseline', {
    spec: { minimal: true, resume, sessionId: 'th_mock_1', env: { HSQ_MOCK_ARGS_FILE: record, MOCK_CODEX_REQUIREMENTS: JSON.stringify(requirements), ...extraEnv } },
    sessionOptions: { autoEndAfterFirstTurn: true },
    whileOpen: async session => { await session.result; },
  });
  const wire = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return wire.find(m => m.method === (resume ? 'thread/resume' : 'thread/start')).params;
}

describe('Codex minimal sessions', () => {
  it('starts an ephemeral, read-only thread without hooks, plugins, apps, memories, subagents, project docs or web search', async () => {
    const thread = await observeMinimal(null, false);
    expect(thread.sandbox).toBe('read-only');
    expect(thread.ephemeral).toBe(true);
    expect(thread.config).toMatchObject(CODEX_MINIMAL_CONFIG);
  });
  it('resumes with the same config and sandbox, and sends no ephemeral flag', async () => {
    const thread = await observeMinimal(null, true);
    expect(thread.sandbox).toBe('read-only');
    expect(thread).not.toHaveProperty('ephemeral');
    expect(thread.config).toMatchObject(CODEX_MINIMAL_CONFIG);
  });
  // Read-only never widens an unknown policy; Codex refuses it when the policy forbids it.
  it('runs read-only when the requirements read fails', async () => {
    const thread = await observeMinimal(null, false, { MOCK_CODEX_REQUIREMENTS_ERROR: '1' });
    expect(thread.sandbox).toBe('read-only');
  });
  it.each(managedCases)('leaves a managed policy to Codex: $name', async ({ requirements }) => {
    const thread = await observeMinimal(requirements, false);
    expect(thread).not.toHaveProperty('sandbox');
    expect(thread.config).toMatchObject(CODEX_MINIMAL_CONFIG);
  });
});

describe('Codex managed permissions (#708)', () => {
  for (const { name, requirements } of managedCases) {
    for (const resume of [false, true]) {
      it(`${name}: ${resume ? 'resume' : 'start'} and subsequent messages preserve managed permissions`, async () => {
        const { obs, wire, thread } = await observe(requirements, resume);
        expect(obs.v1.filter(e => e.type === 'turn-end')).toHaveLength(3);
        expect(obs.v1.filter(e => e.type === 'note' && e.message.includes('disallowed'))).toEqual([]);
        expect(thread).not.toHaveProperty('sandbox');
        expect(thread).not.toHaveProperty('approvalPolicy');
        expect(thread).not.toHaveProperty('permissions');
        for (const turn of wire.filter(m => m.method === 'turn/start')) {
          expect(turn.params).not.toHaveProperty('sandboxPolicy');
          expect(turn.params).not.toHaveProperty('approvalPolicy');
        }
        expect(wire.findIndex(m => m.method === 'configRequirements/read')).toBeLessThan(wire.findIndex(m => m.method.startsWith('thread/')));
      });
    }
  }
  it('retains an allowed saved read-only profile when the managed default allows writes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cez-permissions-')); directories.push(dir);
    const record = join(dir, 'wire.ndjson');
    await driveSeam('codex', 'baseline', {
      spec: { resume: true, sessionId: 'th_mock_1', env: {
        HSQ_MOCK_ARGS_FILE: record, MOCK_CODEX_PERSISTED_PROFILE: ':read-only',
        MOCK_CODEX_REQUIREMENTS: JSON.stringify({ allowedPermissionProfiles: { ':read-only': true, ':workspace': true }, defaultPermissions: ':workspace' }),
      } },
      sessionOptions: { autoEndAfterFirstTurn: true },
      whileOpen: async session => { await expect(session.result).resolves.toMatchObject({ sessionId: 'th_mock_1' }); },
    });
    const wire = readFileSync(record, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(wire.find(m => m.method === 'thread/resume').params).not.toHaveProperty('permissions');
    expect(wire.some(m => m.method === 'turn/start')).toBe(true);
  });
  it.each([false, true])('preserves unmanaged full access, including UID-map constrained containers (resume=%s)', async resume => {
    const { thread } = await observe(null, resume);
    expect(thread.sandbox).toBe('danger-full-access');
    expect(thread).not.toHaveProperty('approvalPolicy');
  });
  it.each([false, true])('retains explicit network restriction (resume=%s)', async resume => {
    vi.stubEnv('HSQ_CODEX_NETWORK', '0');
    const { thread } = await observe(null, resume);
    expect(thread.sandbox).toBe('workspace-write');
    expect(thread.config['sandbox_workspace_write.network_access']).toBe(false);
  });
  it('does not turn a managed read-only policy into workspace-write for network=0', async () => {
    vi.stubEnv('HSQ_CODEX_NETWORK', '0');
    const { thread } = await observe({ allowedSandboxModes: ['read-only'] }, true);
    expect(thread).not.toHaveProperty('sandbox');
  });
  it('refuses an unconfirmed explicit network restriction before starting a model turn', async () => {
    vi.stubEnv('HSQ_CODEX_NETWORK', '0');
    const dir = mkdtempSync(join(tmpdir(), 'cez-permissions-')); directories.push(dir);
    const record = join(dir, 'wire.ndjson');
    await driveSeam('codex', 'baseline', { spec: { env: {
      HSQ_MOCK_ARGS_FILE: record, MOCK_CODEX_REQUIREMENTS: JSON.stringify({ defaultPermissions: 'locked' }), MOCK_CODEX_MANAGED_NETWORK: '1',
    } }, whileOpen: async session => {
      await expect(session.result).rejects.toThrow('HSQ_CODEX_NETWORK=0');
    } });
    expect(readFileSync(record, 'utf8')).not.toContain('"method":"turn/start"');
  });
  it('preserves managed permissions when steering a running turn', async () => {
    const log = seamEventLog();
    const obs = await driveSeam('codex', 'steer-tool', log.drive({
      spec: { env: { MOCK_CODEX_REQUIREMENTS: JSON.stringify({ allowedSandboxModes: ['read-only'] }) } },
      whileOpen: async (session, { v1 }) => {
        await log.until(() => v1.some(e => e.type === 'tool-call'));
        expect(session.sendMessage([{ type: 'text', text: 'managed steering' }])).toBe(true);
        await log.until(() => v1.some(e => e.type === 'turn-end'));
      },
    }));
    expect(obs.result.text).toContain('managed steering');
    expect(obs.v1.filter(e => e.type === 'note' && e.message.includes('disallowed'))).toEqual([]);
  });
  it.each(['MOCK_CODEX_REQUIREMENTS_ERROR', 'MOCK_CODEX_REQUIREMENTS_MALFORMED'])('does not assume full access when discovery is unavailable: %s', async flag => {
    const { thread } = await observe(null, false, { [flag]: '1' });
    expect(thread).not.toHaveProperty('sandbox');
  });
});
