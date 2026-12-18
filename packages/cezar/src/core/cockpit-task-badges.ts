import { z } from 'zod';
import { cockpitItemIdSchema, cockpitTaskBadgeSchema, MAX_COCKPIT_TASK_BADGES, type CockpitTaskBadge } from '@open-mercato/cezar-contract/cockpit-items';
import { taskBadgeProviders as providers, type CockpitTaskSummary } from './cockpit-items.ts';
import { isAsyncResult, isSyncFunction } from './cockpit-task-tabs.ts';
import { runPluginSeam, runPluginSeamAsync, withPluginTimeout } from './registry.ts';
import type { ServerProjectHandle } from './server-hook-registry.ts';

type Badge = Omit<CockpitTaskBadge, 'id' | 'order'> | null;
type Describe = (project: ServerProjectHandle, run: CockpitTaskSummary, env: NodeJS.ProcessEnv) => Badge | Promise<Badge>;
const definition = z.strictObject({
  id: cockpitItemIdSchema, order: z.int(),
  enabled: z.custom<(env: NodeJS.ProcessEnv) => boolean>(isSyncFunction).optional(),
  describe: z.custom<Describe>(value => typeof value === 'function'),
});
export type CockpitTaskBadgeDefinition = z.infer<typeof definition>;
const seam = 'Cockpit task badges';

export function prepareTaskBadges(definitions: CockpitTaskBadgeDefinition[]) {
  const pending = definitions.map(raw => definition.parse(raw));
  const ids = new Set<string>();
  for (const badge of pending) {
    if (ids.has(badge.id)) throw new Error(`${seam}: duplicate provider '${badge.id}'.`);
    ids.add(badge.id);
    providers.check(badge.id, badge);
  }
  return () => { for (const badge of pending) providers.register(badge.id, badge); };
}

/** One result per provider; completion order cannot displace an earlier badge. */
export async function cockpitTaskBadges(project: ServerProjectHandle, run: CockpitTaskSummary, env: NodeJS.ProcessEnv): Promise<CockpitTaskBadge[]> {
  if (!providers.isSealed()) return [];
  const entries = providers.values().sort((a, b) => a.order - b.order || (a.id < b.id ? -1 : Number(a.id > b.id)));
  const rows = await Promise.all(entries.map(({ id, order, enabled, describe }) => runPluginSeamAsync(seam, id, async () => {
    if (enabled && !runPluginSeam(seam, id, () => {
      const result = enabled(env);
      return !isAsyncResult(result) && result === true;
    }, false)) return null;
    const value = await withPluginTimeout(Promise.resolve(describe(project, run, env)), 5_000);
    if (!value || 'id' in value || 'order' in value) return null;
    return cockpitTaskBadgeSchema.safeParse({ ...value, id, order }).data ?? null;
  }, null)));
  return rows.filter(row => row !== null).slice(0, MAX_COCKPIT_TASK_BADGES);
}
