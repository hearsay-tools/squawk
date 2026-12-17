import { z } from 'zod';

export const cockpitItemIdSchema = z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/);
const text = (limit: number) => z.string().regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
  .refine(value => value.trim() === value && [...value].length <= limit);

/** A literal handler, never a URL template. Setup also checks plugin ownership and method. */
const route = z.strictObject({
  kind: z.literal('route'),
  path: z.string().regex(/^\/api\/v1(?:\/[a-zA-Z0-9_-]+)+$/),
});
export const builtInPage = z.enum(['/activity']);
export const RESERVED_SCREEN_SEGMENTS = [
  'activity', 'api', 'git', 'github', 'needs-you', 'new', 'settings', 'skills', 'tasks', 'tools', 'workflows',
] as const;
const reserved = new RegExp(`^\\/(?:${RESERVED_SCREEN_SEGMENTS.join('|')})(?:\\/|$)`);
export const cockpitScreenSchema = z.strictObject({
  id: cockpitItemIdSchema,
  scope: z.enum(['project', 'workspace']),
  title: text(80),
  route: z.string().regex(/^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/).refine(path => !reserved.test(path)),
  entryUrl: z.string().regex(/^\/api\/v1\/cockpit\/screens\/[a-z][a-z0-9._-]*\/entry\.mjs$/),
  styleUrl: z.string().regex(/^\/api\/v1\/cockpit\/screens\/[a-z][a-z0-9._-]*\/style\.css$/).optional(),
});
export type CockpitScreen = z.infer<typeof cockpitScreenSchema>;
const page = z.union([builtInPage, cockpitScreenSchema.shape.route]);
const screenChild = z.string().regex(/^\/[a-z0-9-]+(?:\/[a-zA-Z0-9_-]+)+$/).refine(path => !reserved.test(path));
const navigationTarget = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('page'), path: page }), route,
]);
export const cockpitNavigationItemSchema = z.strictObject({
  id: cockpitItemIdSchema,
  scope: z.enum(['project', 'workspace']),
  label: text(80),
  icon: text(80),
  order: z.int(),
  mobile: z.enum(['tab', 'more', 'secondary']).optional(),
  target: navigationTarget,
});
export type CockpitNavigationItem = z.infer<typeof cockpitNavigationItemSchema>;

export const cockpitTaskTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('page'), path: z.union([page, screenChild]) }), route,
]);
export const cockpitTaskLineSchema = z.strictObject({
  id: cockpitItemIdSchema,
  text: text(240),
  link: z.strictObject({ label: text(240), target: cockpitTaskTargetSchema }).optional(),
}).refine(line => !line.link || [...line.text, ' ', ...line.link.label].length <= 240);
export type CockpitTaskLine = z.infer<typeof cockpitTaskLineSchema>;
export const cockpitTaskItemsSchema = z.object({ lines: z.array(cockpitTaskLineSchema) });

export const RESERVED_TASK_FILTER_IDS = ['all', 'direct'] as const;
export const cockpitTaskFilterIdSchema = cockpitItemIdSchema.refine(
  id => id !== 'all' && id !== 'direct',
  'reserved task filter id',
);
export const cockpitTaskFilterItemSchema = z.strictObject({
  id: cockpitTaskFilterIdSchema,
  label: text(40),
  emptyText: text(160).optional(),
  order: z.int(),
});
export type CockpitTaskFilterItem = z.infer<typeof cockpitTaskFilterItemSchema>;

export const MAX_COCKPIT_TASK_ROW_LABELS = 4;
export const cockpitTaskRowLabelSchema = z.strictObject({
  id: cockpitItemIdSchema,
  text: text(80),
  icon: text(80).optional(),
  title: text(160).optional(),
  sidebarMark: z.boolean().optional(),
  searchText: text(160).optional(),
});
export type CockpitTaskRowLabel = z.infer<typeof cockpitTaskRowLabelSchema>;
