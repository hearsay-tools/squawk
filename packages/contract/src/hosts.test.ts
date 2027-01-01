// real-clock: static ISO timestamps in schema fixtures are not compared to current time
import { describe, expect, it } from 'vitest';
import {
  HOST_GATEWAY_ERROR_CODES,
  HOST_NOT_CONNECTED_REASON,
  HOST_STATES,
  createHostInputSchema,
  hostEntrySchema,
  hostGatewayErrorCodeSchema,
  hostGatewayErrorResponseSchema,
  hostIdSchema,
  hostProjectsEntrySchema,
  hostServerActiveTasksResultSchema,
  hostServerEnsureResultSchema,
  hostServerInstallRuntimeResultSchema,
  hostServerResumeResultSchema,
  hostServerStatusResultSchema,
  hostServerStopResultSchema,
  hostStarterInstallIdSchema,
  hostsProjectsResponseSchema,
  hostsRegistryFileSchema,
  hostsSignalsResponseSchema,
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

  it('exposes all spec § 6 HOST_STATES and validates hsq host-server JSON contracts (hearsay-tools/squawk#4539)', () => {
    expect(HOST_STATES).toEqual([
      'connecting',
      'connected',
      'unreachable',
      'needs-node',
      'version-mismatch',
      'not-hosted',
      'identity-changed',
      'several-servers',
      'paused',
      'cannot-persist',
    ]);
    expect(hostStarterInstallIdSchema.safeParse('home-1').success).toBe(true);
    expect(hostStarterInstallIdSchema.safeParse('').success).toBe(false);
    expect(hostStarterInstallIdSchema.safeParse('bad\nid').success).toBe(false);
    expect(hostStarterInstallIdSchema.safeParse('$HOME').success).toBe(false);

    for (const sample of [
      { status: 'ready', ownership: 'managed', port: 4321, pid: 1234, version: '0.19.0', starterInstallId: 'main-1', managedByStarter: true, startMethod: 'systemd-user' },
      { status: 'paused', starterInstallId: 'main-1' },
      { status: 'unreachable', port: 4322, reason: 'no server on port 4322' },
      { status: 'several-servers', ports: [4321, 4322], reason: 'multiple unmanaged servers' },
      { status: 'cannot-persist', operatorCommand: 'loginctl enable-linger alice', reason: 'linger off' },
      { status: 'error', code: 'unreadable-store', error: 'corrupt db', dbPath: '/state/host-server.db' },
      { status: 'error', code: 'unreadable-leases', error: 'lock timeout' },
    ]) {
      expect(hostServerEnsureResultSchema.parse(sample).status).toBe(sample.status);
    }

    expect(hostServerStatusResultSchema.parse({ ok: true, version: '0.19.0', installId: 'remote-1', dbPath: '/state/host-server.db', paused: false, claim: null, leases: [], state: 'stopped' }).state).toBe('stopped');
    expect(hostServerStopResultSchema.parse({ ok: true, action: 'stop', starterInstallId: 'main-1', paused: true, stopped: true, pid: 999, phase: 'starting', port: null, reason: 'stopped' }).stopped).toBe(true);
    expect(hostServerResumeResultSchema.parse({ ok: true, action: 'resume', starterInstallId: 'main-1', paused: false, wasPaused: true }).wasPaused).toBe(true);
    expect(hostServerInstallRuntimeResultSchema.parse({ ok: true, action: 'install-runtime', version: '0.19.0', runtimeDir: '/data/runtime/0.19.0', alreadyInstalled: false, prunedVersions: ['0.18.0'] }).prunedVersions).toEqual(['0.18.0']);
    expect(hostServerActiveTasksResultSchema.parse({ ok: true, action: 'active-tasks', port: 4321, activeCount: 2 }).activeCount).toBe(2);
  });

  it('validates host gateway error codes and hosts projects response contracts (hearsay-tools/squawk#4540)', () => {
    expect(HOST_GATEWAY_ERROR_CODES).toEqual([
      'host-unreachable',
      'host-version-mismatch',
      'host-not-hosted',
      'host-identity-changed',
      'host-several-servers',
      'host-paused',
      'host-upgrade-unsupported',
      'host-unexpected-redirect',
      'host-nested-gateway-unsupported',
    ]);
    for (const code of HOST_GATEWAY_ERROR_CODES) {
      expect(hostGatewayErrorCodeSchema.parse(code)).toBe(code);
      expect(hostGatewayErrorResponseSchema.parse({ code, error: 'Refused' }).code).toBe(code);
    }
    expect(hostGatewayErrorResponseSchema.safeParse({ code: 'unknown', error: 'bad' }).success).toBe(false);

    const project = {
      id: 'alpha',
      name: 'Alpha',
      root: '/repos/alpha',
      addedAt: '2026-11-30T12:00:00.000Z',
      lastOpenedAt: '2026-11-30T12:00:00.000Z',
      source: 'local' as const,
      status: 'ok' as const,
    };
    const hostEntry = hostProjectsEntrySchema.parse({
      id: 'gpu-1',
      label: 'GPU 1',
      state: 'connected',
      projects: [project],
    });
    expect(hostEntry.projects).toHaveLength(1);
    const unreadableEntry = hostProjectsEntrySchema.parse({
      id: 'gpu-2',
      label: 'GPU 2',
      state: 'connected',
      projects: null,
    });
    expect(unreadableEntry.projects).toBeNull();
    const savedEntry = { ...hostEntry, projectsSaved: true };
    expect(hostProjectsEntrySchema.parse(savedEntry)).toEqual(savedEntry);
    const retryingEntry = hostProjectsEntrySchema.parse({
      id: 'gpu-3',
      label: 'GPU 3',
      state: 'connecting',
      previousState: 'unreachable',
      projects: [],
    });
    expect(retryingEntry.previousState).toBe('unreachable');
    const response = hostsProjectsResponseSchema.parse({
      local: { projects: [project], bootProject: 'alpha' },
      hosts: [hostEntry, unreadableEntry, { id: 'offline-1', label: 'Offline', state: 'paused', projects: [] }],
    });
    expect(response.local.bootProject).toBe('alpha');
    expect(response.hosts).toHaveLength(3);
    expect(response.hosts[1]?.projects).toBeNull();
    expect(response.hosts[2]?.projects).toEqual([]);
  });

  it('validates hostsSignalsResponseSchema and reserves signals as a createHostIdSchema route id', () => {
    expect(createHostInputSchema.safeParse({ sshAlias: 'signals' }).success).toBe(false);
    expect(createHostInputSchema.safeParse({ sshAlias: 'box', id: 'signals' }).success).toBe(false);
    expect(hostIdSchema.safeParse('signals').success).toBe(true);

    const parsed = hostsSignalsResponseSchema.parse({
      local: {
        known: true,
        signals: {
          cezar: { needsYou: 2, failedUnread: 0, inMotion: 1, finishedUnread: 3 },
        },
      },
      hosts: [
        {
          id: 'gpu-1',
          state: 'connected',
          known: true,
          signals: { api: { needsYou: 0, failedUnread: 1, inMotion: 2, finishedUnread: 0 } },
        },
        {
          id: 'gpu-2',
          state: 'paused',
          known: false,
          signals: {},
        },
      ],
    });
    expect(parsed.local.signals.cezar?.needsYou).toBe(2);
    expect(parsed.hosts[1]?.known).toBe(false);
    expect(hostsSignalsResponseSchema.safeParse({
      local: { known: true, signals: { cezar: { needsYou: -1, failedUnread: 0, inMotion: 0, finishedUnread: 0 } } },
      hosts: [],
    }).success).toBe(false);
  });
});
