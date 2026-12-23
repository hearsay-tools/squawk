import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configuredSpawnGrantSchema, DEFAULT_ROOT_SPAWN_GRANT, SPAWN_GRANT_MAX_DEPTH, spawnGrantDepth, type ConfiguredSpawnGrant } from '@open-mercato/cezar-contract/spawn-grant';
import { afterEach, describe, expect, it } from 'vitest';
import { effectiveRootSpawnGrant, projectRootSpawnGrant, readProjectTaskGrantsSync, resolveProjectSpawnGrant, resolveProjectTaskAccess, resolveRootSpawnGrant } from './task-grants-config.ts';

const temps: string[] = [];

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'squawk-task-grants-'));
  temps.push(dir);
  return dir;
}

function writeProjectConfig(repoRoot: string, folder: '.ai/squawk' | '.ai/cezar', data: unknown): void {
  const dir = join(repoRoot, folder);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
}

afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('task-grants-config', () => {
  it('defaults to allowWorkers=true, allowMessaging=true, and built-in spawn grant when no config exists', () => {
    const repo = makeRepo();
    expect(readProjectTaskGrantsSync(repo)).toEqual({
      allowWorkers: true,
      allowMessaging: true,
      spawnGrant: undefined,
      wakeLimit: undefined,
    });
    expect(projectRootSpawnGrant(repo)).toBeUndefined();
    expect(resolveProjectSpawnGrant({})).toEqual(DEFAULT_ROOT_SPAWN_GRANT);
    expect(resolveProjectTaskAccess({})).toEqual({ allowWorkers: true, allowMessaging: true });
  });

  it('reads .ai/squawk/config.json and supports up to 3 delegation hops (4 task layers: Root -> L1 -> L2 -> L3)', () => {
    const repo = makeRepo();
    const threeHop: ConfiguredSpawnGrant = {
      kinds: ['owned-isolated', 'shared'],
      live: 10,
      children: {
        kinds: ['owned-isolated', 'shared'],
        live: 3,
        children: {
          kinds: ['shared'],
          live: 2,
        },
      },
    };
    writeProjectConfig(repo, '.ai/squawk', { allowWorkers: false, allowMessaging: false, spawnGrant: threeHop });

    const grants = readProjectTaskGrantsSync(repo);
    expect(grants).toEqual({ allowWorkers: false, allowMessaging: false, spawnGrant: threeHop, wakeLimit: undefined });
    expect(spawnGrantDepth(threeHop)).toBe(SPAWN_GRANT_MAX_DEPTH);
    expect(projectRootSpawnGrant(repo)).toEqual(threeHop);
  });

  it('ignores legacy .ai/cezar/config.json and reads only .ai/squawk/config.json', () => {
    const repo = makeRepo();
    writeProjectConfig(repo, '.ai/cezar', { allowWorkers: false, allowMessaging: false });
    expect(readProjectTaskGrantsSync(repo)).toEqual({
      allowWorkers: true,
      allowMessaging: true,
      spawnGrant: undefined,
      wakeLimit: undefined,
    });
  });

  it('rejects 4-hop spawnGrant and degrades only invalid keys without dropping valid siblings', () => {
    const repo = makeRepo();
    const fourHop = {
      kinds: ['shared'],
      live: 1,
      children: {
        kinds: ['shared'],
        live: 1,
        children: {
          kinds: ['shared'],
          live: 1,
          children: { kinds: ['shared'], live: 1 },
        },
      },
    };
    expect(configuredSpawnGrantSchema.safeParse(fourHop).success).toBe(false);

    writeProjectConfig(repo, '.ai/squawk', {
      allowWorkers: false,
      allowMessaging: 'nope',
      spawnGrant: fourHop,
    });
    expect(readProjectTaskGrantsSync(repo)).toEqual({
      allowWorkers: false,
      allowMessaging: true,
      spawnGrant: undefined,
      wakeLimit: undefined,
    });
  });

  it.each([
    [100, 100], ['none', 'none'], [0, undefined], [10_001, undefined], ['100', undefined], [2.5, undefined], [null, undefined],
  ])('reads wakeLimit %j as %j', (stored, expected) => {
    const repo = makeRepo();
    writeProjectConfig(repo, '.ai/squawk', { allowWorkers: false, wakeLimit: stored });
    expect(readProjectTaskGrantsSync(repo)).toMatchObject({ allowWorkers: false, wakeLimit: expected });
  });

  it('degrades malformed JSON to built-in defaults without throwing', () => {
    const repo = makeRepo();
    writeProjectConfig(repo, '.ai/squawk', '{broken json');
    expect(readProjectTaskGrantsSync(repo)).toEqual({
      allowWorkers: true,
      allowMessaging: true,
      spawnGrant: undefined,
      wakeLimit: undefined,
    });
  });

  it('prefers workflow spawnGrant over project config (including zero-grant tightening) and falls back cleanly', () => {
    const repo = makeRepo();
    const projectGrant: ConfiguredSpawnGrant = { kinds: ['shared'], live: 2 };
    const workflowGrant: ConfiguredSpawnGrant = {
      kinds: ['owned-isolated', 'shared'],
      live: 12,
      children: { kinds: ['owned-isolated', 'shared'], live: 4, children: { kinds: ['shared'], live: 1 } },
    };
    const zeroGrant: ConfiguredSpawnGrant = { kinds: [], live: 0 };
    writeProjectConfig(repo, '.ai/squawk', { spawnGrant: projectGrant });

    expect(resolveRootSpawnGrant(repo, undefined)).toEqual(projectGrant);
    expect(effectiveRootSpawnGrant(repo, undefined)).toEqual(projectGrant);
    expect(resolveRootSpawnGrant(repo, workflowGrant)).toEqual(workflowGrant);
    expect(effectiveRootSpawnGrant(repo, workflowGrant)).toEqual(workflowGrant);
    expect(resolveRootSpawnGrant(repo, zeroGrant)).toEqual(zeroGrant);
    expect(effectiveRootSpawnGrant(repo, zeroGrant)).toEqual(zeroGrant);
    expect(effectiveRootSpawnGrant(makeRepo(), undefined)).toEqual(DEFAULT_ROOT_SPAWN_GRANT);
  });
});
