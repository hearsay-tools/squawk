import { describe, expect, it } from 'vitest';
import {
  ARTIFACT_KEY_MAX,
  artifactGroupKey,
  artifactKeySchema,
  compareArtifactVersions,
  groupArtifacts,
  publishedArtifactSchema,
  type PublishedArtifact,
} from './artifacts.ts';
import { reportSchema } from './reports.ts';

const RUN_ID = '12345678-1234-4234-8234-123456789012';
const SHA = 'a'.repeat(64);

const T1 = new Date(Date.UTC(2025, 5, 1, 10, 0, 0)).toISOString();
const T2 = new Date(Date.UTC(2025, 5, 1, 10, 2, 0)).toISOString();
const T3 = new Date(Date.UTC(2025, 5, 1, 10, 5, 0)).toISOString();

function makeArtifact(overrides: Partial<PublishedArtifact> = {}): PublishedArtifact {
  return {
    id: 'c0b82ee1-57c0-4bd4-b8b8-4b55f77ba230',
    runId: RUN_ID,
    name: 'plan.html',
    sourcePath: '/tmp/plan.html',
    createdAt: T1,
    size: 100,
    sha256: SHA,
    ...overrides,
  };
}

describe('artifact grouping contract', () => {
  it('validates explicit artifact keys and keeps key optional for legacy snapshots', () => {
    expect(artifactKeySchema.parse('auto-merge-plan')).toBe('auto-merge-plan');
    expect(artifactKeySchema.parse('a'.repeat(ARTIFACT_KEY_MAX))).toHaveLength(ARTIFACT_KEY_MAX);
    for (const bad of ['', '   ', ' leading', 'trailing ', 'has\nnewline', 'has\0nul', 'a'.repeat(ARTIFACT_KEY_MAX + 1)]) {
      expect(artifactKeySchema.safeParse(bad).success).toBe(false);
    }

    const legacy = makeArtifact();
    expect(publishedArtifactSchema.parse(legacy)).toEqual(legacy);
    expect(Object.keys(publishedArtifactSchema.parse(legacy))).not.toContain('key');

    const keyed = makeArtifact({ key: 'auto-merge-plan' });
    expect(publishedArtifactSchema.parse(keyed)).toEqual(keyed);
  });

  it('namespaces explicit keys separately from source paths', () => {
    const byPath = makeArtifact({ sourcePath: '/tmp/plan.html' });
    const byKey = makeArtifact({ sourcePath: '/tmp/other.html', key: '/tmp/plan.html' });
    expect(artifactGroupKey(byPath)).toBe('path:/tmp/plan.html');
    expect(artifactGroupKey(byKey)).toBe('key:/tmp/plan.html');
    expect(artifactGroupKey(byPath)).not.toBe(artifactGroupKey(byKey));
  });

  it('orders versions oldest-to-newest and groups newest-latest-first', () => {
    const v1 = makeArtifact({ id: '00000000-0000-4000-8000-000000000001', createdAt: T1 });
    const v2 = makeArtifact({ id: '00000000-0000-4000-8000-000000000002', createdAt: T3 });
    const tied = makeArtifact({ id: '00000000-0000-4000-8000-000000000003', createdAt: T3 });
    const other = makeArtifact({
      id: '00000000-0000-4000-8000-000000000004',
      name: 'other.html',
      sourcePath: '/tmp/other.html',
      createdAt: T2,
    });

    expect(compareArtifactVersions(v1, v2)).toBeLessThan(0);
    expect(compareArtifactVersions(v2, tied)).toBeLessThan(0);

    const groups = groupArtifacts([v2, other, v1, tied]);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.groupKey).toBe('path:/tmp/plan.html');
    expect(groups[0]!.latest.id).toBe(tied.id);
    expect(groups[0]!.versions.map(v => v.id)).toEqual([v1.id, v2.id, tied.id]);
    expect(groups[1]!.groupKey).toBe('path:/tmp/other.html');
    expect(groups[1]!.latest.id).toBe(other.id);
    expect(groups[1]!.versions.map(v => v.id)).toEqual([other.id]);
  });

  it('validates grouped report metadata fields on reportSchema', () => {
    const valid = {
      id: '00000000-0000-4000-8000-000000000002',
      runId: RUN_ID,
      name: 'plan.html',
      title: 'Auto-merge plan',
      createdAt: T3,
      size: 256,
      taskTitle: 'Plan task',
      taskStatus: 'done' as const,
      groupKey: 'path:/tmp/plan.html',
      versionCount: 2,
      versionIds: [
        '00000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-000000000002',
      ],
    };
    expect(reportSchema.parse(valid)).toEqual(valid);
    expect(reportSchema.safeParse({ ...valid, groupKey: '' }).success).toBe(false);
    expect(reportSchema.safeParse({ ...valid, versionCount: 0 }).success).toBe(false);
    expect(reportSchema.safeParse({ ...valid, versionIds: [] }).success).toBe(false);
    expect(reportSchema.safeParse({ ...valid, versionIds: ['not-a-uuid'] }).success).toBe(false);
  });
});
