// real-clock: static ISO timestamps in schema fixtures are not compared to current time
import { describe, expect, it } from 'vitest';
import {
  HOST_NOT_CONNECTED_REASON,
  createHostInputSchema,
  hostEntrySchema,
  hostIdSchema,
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
});
