import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parseSshConfigAliases, readSshConfigAliases } from './ssh-config.ts';

describe('read-only ~/.ssh/config alias discovery (hearsay-tools/squawk#4537)', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'hsq-ssh-cfg-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('extracts plain aliases, drops wildcards/negations/comments, keeps build#blue, and skips quoted or escaped lines', () => {
    const sample = [
      '# Top comment',
      'Host solo-box',
      'Host prod-1 prod-2 *.internal !bastion-exclude',
      '  HostName 10.0.0.10',
      '  User deploy',
      '',
      'host=gpu.box # inline comment words',
      'HOST = prod-1 -badflag # trailing note',
      'Host build#blue # token-boundary comment',
      'Host "staging-1" quoted-sibling',
      "Host 'single-quoted' sibling-two",
      'Host foo\\ bar escaped-sibling',
      'Host *',
      '  ServerAliveInterval 60',
    ].join('\n');
    expect(parseSshConfigAliases(sample)).toEqual(['solo-box', 'prod-1', 'prod-2', 'gpu.box', 'build#blue']);
  });

  it('reads ~/.ssh/config without modifying it and returns [] when absent without creating it', () => {
    expect(readSshConfigAliases({ env: { HOME: root } })).toEqual([]);
    expect(existsSync(join(root, '.ssh'))).toBe(false);

    const sshDir = join(root, '.ssh');
    const configPath = join(sshDir, 'config');
    mkdirSync(sshDir, { recursive: true });
    const content = 'Host box-a\n  HostName 10.0.0.1\n';
    writeFileSync(configPath, content, 'utf8');
    const beforeStat = statSync(configPath);

    expect(readSshConfigAliases({ env: { HOME: root } })).toEqual(['box-a']);
    expect(readFileSync(configPath, 'utf8')).toBe(content);
    expect(statSync(configPath).mtimeMs).toBe(beforeStat.mtimeMs);
  });
});
