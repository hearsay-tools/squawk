// real-clock: static ISO timestamps in schema fixtures are not compared to current time
import { describe, expect, it } from 'vitest';
import {
  HOST_NOT_CONNECTED_REASON,
  HOST_STATES,
  createHostInputSchema,
  hostEntrySchema,
  hostIdSchema,
  hostServerEnsureResultSchema,
  hostServerInstallRuntimeResultSchema,
  hostServerResumeResultSchema,
  hostServerStatusResultSchema,
  hostServerStopResultSchema,
  hostStarterInstallIdSchema,
  hostsRegistryFileSchema,
  slugHostId,
  updateHostInputSchema,
} from './hosts.ts';

describe('hosts contract (hearsay-tools/squawk#4537)', () => {
  it('enforces the host id grammar and refuses "local"', () => {
    expect(hostIdSchema.safeParse('prod-1').success).toBe(true);
    expect(hostIdSchema.safeParse('a').success).toBe(true);
    expect(hostIdSchema.safeParse('a'.repeat(32)).success).toBe(true);

    expect(hostIdSchema.safeParse('local').success).toBe(false);
    expect(hostIdSchema.safeParse('').success).toBe(false);
    expect(hostIdSchema.safeParse('-bad').success).toBe(false);
    expect(hostIdSchema.safeParse('BadUpper').success).toBe(false);
    expect(hostIdSchema.safeParse('a'.repeat(33)).success).toBe(false);
    expect(hostIdSchema.safeParse('has_underscore').success).toBe(false);
  });

  it('derives host ids from SSH aliases and refuses aliases that slug to invalid ids', () => {
    expect(slugHostId('Dev.Box_01')).toBe('dev-box-01');
    expect(slugHostId('---prod---')).toBe('prod');
    expect(slugHostId('a'.repeat(40))).toBe('a'.repeat(32));

    expect(createHostInputSchema.safeParse({ sshAlias: 'gpu.box' }).success).toBe(true);
    expect(createHostInputSchema.safeParse({ sshAlias: 'local' }).success).toBe(false);
    expect(createHostInputSchema.safeParse({ sshAlias: 'local', id: 'local-box' }).success).toBe(true);
    expect(createHostInputSchema.safeParse({ sshAlias: '___' }).success).toBe(false);
    expect(createHostInputSchema.safeParse({ sshAlias: '-oProxyCommand=bad' }).success).toBe(false);
    expect(createHostInputSchema.safeParse({ sshAlias: 'has space' }).success).toBe(false);
    const maxAlias = 'a'.repeat(255);
    expect(createHostInputSchema.safeParse({ sshAlias: maxAlias }).success).toBe(true);
    expect(hostEntrySchema.safeParse({
      id: slugHostId(maxAlias),
      label: maxAlias,
      kind: 'ssh',
      sshAlias: maxAlias,
      addedAt: '2026-11-30T12:00:00.000Z',
    }).success).toBe(true);
  });

  it('validates HostEntry and rejects duplicate ids in hosts.json', () => {
    const entry = {
      id: 'box-1',
      label: 'Build Box',
      kind: 'ssh' as const,
      sshAlias: 'build-box',
      port: 4322,
      addedAt: '2026-11-30T12:00:00.000Z',
    };
    expect(hostEntrySchema.parse(entry)).toEqual(entry);
    expect(hostsRegistryFileSchema.safeParse({ hosts: [entry] }).success).toBe(true);
    expect(hostsRegistryFileSchema.safeParse({ hosts: [entry, entry] }).success).toBe(false);
    expect(HOST_NOT_CONNECTED_REASON).toBe('not connected yet');
  });

  it('requires at least one patch field on updateHostInputSchema', () => {
    expect(updateHostInputSchema.safeParse({}).success).toBe(false);
    expect(updateHostInputSchema.safeParse({ label: 'New' }).success).toBe(true);
    expect(updateHostInputSchema.safeParse({ port: null }).success).toBe(true);
    expect(updateHostInputSchema.safeParse({ port: 0 }).success).toBe(false);
    expect(updateHostInputSchema.safeParse({ port: 70000 }).success).toBe(false);
  });

  it('validates hsq host-server JSON contracts without widening HOST_STATES in S3a (hearsay-tools/squawk#4539)', () => {
    expect(HOST_STATES).toEqual(['unreachable']);
    expect(hostStarterInstallIdSchema.safeParse('home-1').success).toBe(true);
    expect(hostStarterInstallIdSchema.safeParse('').success).toBe(false);
    expect(hostStarterInstallIdSchema.safeParse('bad\nid').success).toBe(false);

    expect(hostServerEnsureResultSchema.parse({
      status: 'ready',
      ownership: 'managed',
      port: 4321,
      pid: 1234,
      version: '0.19.0',
      starterInstallId: 'main-home-1',
      managedByStarter: true,
      startMethod: 'systemd-user',
    }).status).toBe('ready');
    expect(hostServerEnsureResultSchema.parse({
      status: 'paused',
      starterInstallId: 'main-home-1',
    }).status).toBe('paused');
    expect(hostServerEnsureResultSchema.parse({
      status: 'unreachable',
      port: 4322,
      reason: 'no server on port 4322',
    }).status).toBe('unreachable');
    expect(hostServerEnsureResultSchema.parse({
      status: 'several-servers',
      ports: [4321, 4322],
      reason: 'multiple unmanaged servers are running',
    }).status).toBe('several-servers');
    expect(hostServerEnsureResultSchema.parse({
      status: 'cannot-persist',
      operatorCommand: 'loginctl enable-linger alice',
      reason: 'linger is disabled and logind terminates user processes',
    }).status).toBe('cannot-persist');
    expect(hostServerEnsureResultSchema.parse({
      status: 'error',
      code: 'unreadable-store',
      error: 'corrupt database',
      dbPath: '/state/host-server.db',
    }).status).toBe('error');

    expect(hostServerStatusResultSchema.parse({
      ok: true,
      version: '0.19.0',
      installId: 'remote-home-1',
      dbPath: '/state/host-server.db',
      paused: false,
      claim: null,
      leases: [],
      state: 'stopped',
    }).state).toBe('stopped');

    expect(hostServerStopResultSchema.parse({
      ok: true,
      action: 'stop',
      starterInstallId: 'main-home-1',
      paused: true,
      stopped: true,
      pid: 999,
      phase: 'starting',
      port: null,
      reason: 'stopped',
    }).stopped).toBe(true);

    expect(hostServerResumeResultSchema.parse({
      ok: true,
      action: 'resume',
      starterInstallId: 'main-home-1',
      paused: false,
      wasPaused: true,
    }).wasPaused).toBe(true);

    expect(hostServerInstallRuntimeResultSchema.parse({
      ok: true,
      action: 'install-runtime',
      version: '0.19.0',
      runtimeDir: '/data/runtime/0.19.0',
      alreadyInstalled: false,
      prunedVersions: ['0.18.0'],
    }).prunedVersions).toEqual(['0.18.0']);
  });
});
