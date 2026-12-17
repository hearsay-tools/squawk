import { describe, expect, it } from 'vitest';
import { MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE, MAX_COCKPIT_TASK_FILTERS } from './cockpit-items.ts';
import { forgeInfoSchema, healthResponseSchema } from './health.ts';

/** Health `forge.kind` is an open forge id (hearsay-tools/squawk#4471); GitHub keeps its bytes. */
describe('forgeInfoSchema', () => {
  it.each([
    [{ kind: 'github' }],
    [{ kind: 'github', available: true }],
    [{ kind: 'github', available: false, reason: 'gh not found' }],
  ])('sends the same bytes for %j', (forge) => {
    expect(JSON.stringify(forgeInfoSchema.parse(forge))).toBe(JSON.stringify(forge));
  });

  it('accepts a plugin forge id and refuses an empty one', () => {
    expect(forgeInfoSchema.parse({ kind: 'gitea', available: true }).kind).toBe('gitea');
    expect(forgeInfoSchema.safeParse({ kind: '' }).success).toBe(false);
  });
});

describe('healthResponseSchema place bounds', () => {
  const baseHealth = {
    version: '0.19.0',
    repoRoot: '/repo',
    repo: { root: '/repo', branch: 'main' },
    checks: [],
    defaultRunner: 'claude' as const,
    forge: null,
    capabilities: {
      localHandoff: true,
      settingsAdmin: true,
      remoteSettingsAdmin: false,
      preview: true,
      tokenMetrics: true,
      tokenUsageMetrics: true,
      costMetrics: true,
    },
    projects: [],
    bootProject: null,
    plugins: { loaded: [], failed: [] },
  };

  const makeFilter = (i: number) => ({ id: `filter-${i}`, label: `Filter ${i}`, order: i });
  const makeAction = (page: string, i: number) => ({
    id: `action-${i}`,
    page,
    label: `Action ${i}`,
    order: i,
    target: { kind: 'route' as const, path: `/api/v1/action-${i}` },
  });

  it('enforces the cockpitTaskFilters count cap and rejects reserved filter ids', () => {
    expect(healthResponseSchema.safeParse({
      ...baseHealth,
      cockpitTaskFilters: Array.from({ length: MAX_COCKPIT_TASK_FILTERS }, (_, i) => makeFilter(i)),
    }).success).toBe(true);

    expect(healthResponseSchema.safeParse({
      ...baseHealth,
      cockpitTaskFilters: Array.from({ length: MAX_COCKPIT_TASK_FILTERS + 1 }, (_, i) => makeFilter(i)),
    }).success).toBe(false);

    expect(healthResponseSchema.safeParse({
      ...baseHealth,
      cockpitTaskFilters: [{ id: 'direct', label: 'Direct', order: 0 }],
    }).success).toBe(false);
  });

  it('enforces the per-page cockpitPageActions cap while allowing full quotas on distinct pages', () => {
    const eightPerPage = [
      ...Array.from({ length: MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE }, (_, i) => makeAction('/tasks', i)),
      ...Array.from({ length: MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE }, (_, i) => makeAction('/reports', i)),
    ];
    expect(healthResponseSchema.safeParse({
      ...baseHealth,
      cockpitPageActions: eightPerPage,
    }).success).toBe(true);

    const nineOnOnePage = Array.from(
      { length: MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE + 1 },
      (_, i) => makeAction('/tasks', i),
    );
    expect(healthResponseSchema.safeParse({
      ...baseHealth,
      cockpitPageActions: nineOnOnePage,
    }).success).toBe(false);
  });
});
