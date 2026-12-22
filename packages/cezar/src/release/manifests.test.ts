import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  isPublishable,
  publicationManifests,
  RELEASE_MANIFEST_DIRS,
  releaseRunCommand,
  stampManifestSet,
  type ManifestLike,
  type ReleaseManifests,
} from './manifests.ts';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../../..');

const set = (): ReleaseManifests => ({
  contract: { name: '@scope/contract', version: '0.1.5' },
  apiClient: { name: '@scope/client', version: '0.1.5' },
  cezar: {
    name: '@scope/impl',
    bin: { hsq: 'dist/hsq.js' },
    version: '0.1.5',
    devDependencies: { '@scope/client': '^0.1.5' },
  },
  web: {
    name: '@scope/web',
    version: '0.1.5',
    private: true,
    dependencies: { '@scope/client': '^0.1.5', react: '^19.0.0' },
    devDependencies: { '@scope/impl': '^0.1.5' },
  },
  reports: {
    name: '@scope/reports',
    version: '0.1.5',
    private: true,
    engines: { squawk: '^0.1.5', node: '>=24' },
    devDependencies: { '@hearsay-tools/squawk': '^0.1.5', react: '^19.0.0' },
  },
});

describe('RELEASE_MANIFEST_DIRS', () => {
  it('covers every npm workspace so a new workspace cannot escape the stamped set', () => {
    const root = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
      workspaces: string[];
    };
    expect(root.workspaces.length).toBeGreaterThan(0);
    const stamped = Object.values(RELEASE_MANIFEST_DIRS);
    for (const workspace of root.workspaces) {
      expect(stamped, `workspace ${workspace} is not in RELEASE_MANIFEST_DIRS`).toContain(workspace);
    }
  });
});

describe('stampManifestSet', () => {
  it('stamps the cockpit and re-pins its intra-release ranges', () => {
    const stamped = stampManifestSet(set(), '0.1.6', (v) => `^${v}`);

    expect(stamped.web.version).toBe('0.1.6');
    expect(stamped.web.private).toBe(true);
    expect(isPublishable(stamped.web)).toBe(false);
    expect(stamped.web.dependencies).toEqual({ '@scope/client': '^0.1.6', react: '^19.0.0' });
    expect(stamped.web.devDependencies).toEqual({ '@scope/impl': '^0.1.6' });
  });

  it('moves the bundled plugin with the published service: version, dev dependency and squawk range only', () => {
    const { reports } = set();
    expect(stampManifestSet(set(), '0.2.0', (v) => `^${v}`).reports).toEqual({
      ...reports, version: '0.2.0',
      engines: { squawk: '^0.2.0', node: '>=24' },
      devDependencies: { '@hearsay-tools/squawk': '^0.2.0', react: '^19.0.0' },
    });
    expect(stampManifestSet(set(), '0.2.0-dev.7', (v) => v).reports?.engines).toEqual({ squawk: '0.2.0-dev.7', node: '>=24' });
  });

  it('stamps the three release fields of the real Reports manifest and leaves it unpublished', () => {
    const real = JSON.parse(readFileSync(join(repoRoot, RELEASE_MANIFEST_DIRS.reports, 'package.json'), 'utf8')) as ManifestLike;
    const service = JSON.parse(readFileSync(join(repoRoot, RELEASE_MANIFEST_DIRS.cezar, 'package.json'), 'utf8')) as ManifestLike;
    const fields = ({ version, engines, devDependencies }: ManifestLike) => [version, engines?.squawk, devDependencies?.['@hearsay-tools/squawk']];
    expect(fields(real)).toEqual([service.version, `^${service.version}`, `^${service.version}`]);
    const stamped = stampManifestSet({ ...set(), reports: real }, '99.0.0', (v) => `^${v}`).reports!;
    expect(fields(stamped)).toEqual(['99.0.0', '^99.0.0', '^99.0.0']);
    expect(isPublishable(stamped)).toBe(false);
  });

  it('stamps an older checkout that has no Reports package', () => {
    const { reports: _, ...older } = set();
    expect(Object.keys(stampManifestSet(older, '0.1.6', (v) => `^${v}`))).toEqual(['contract', 'apiClient', 'cezar', 'web']);
  });

  it('stamps every key in RELEASE_MANIFEST_DIRS', () => {
    const stamped = stampManifestSet(set(), '0.1.6', (v) => `^${v}`);
    for (const key of Object.keys(RELEASE_MANIFEST_DIRS) as (keyof ReleaseManifests)[]) {
      expect(stamped[key]!.version).toBe('0.1.6');
    }
  });
});


describe('release identities', () => {
  it('runs the scoped package with its hsq binary, because npm refuses an unscoped `hsq` alias', () => {
    expect(releaseRunCommand(publicationManifests(set()), 'nightly')).toBe('npx -p @hearsay-tools/squawk@nightly hsq');
  });
  it('does not republish command aliases from a rollback checkout', () => {
    const source = set();
    const bin = { hsq: 'dist/hsq.js', cez: 'dist/index.js', cezarion: 'dist/index.js' };
    source.cezar.bin = bin;
    expect(publicationManifests(source).cezar.bin).toEqual({ hsq: 'dist/hsq.js' });
    expect(source.cezar.bin).toHaveProperty('cez');
    source.cezar.bin = { cez: 'dist/index.js' };
    expect(() => publicationManifests(source)).toThrow(/hsq/);
  });
  it('projects the published service name without changing workspace names or dependency keys', () => {
    const source = set();
    const published = publicationManifests(source);
    expect(published.cezar.name).toBe('@hearsay-tools/squawk');
    expect(source.cezar.name).toBe('@scope/impl');
    expect(published.web).toBe(source.web);
    expect(published.apiClient).toBe(source.apiClient);
    expect(published.cezar.devDependencies).toEqual(source.cezar.devDependencies);
  });
});
