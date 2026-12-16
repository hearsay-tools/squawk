import { z } from 'zod';

export const cockpitItemIdSchema = z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/);
const text = (limit: number) => z.string().regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
  .refine(value => value.trim() === value && [...value].length <= limit);

/** A literal handler, never a URL template. Setup also checks plugin ownership and method. */
const route = z.strictObject({
  kind: z.literal('route'),
  path: z.string().regex(/^\/api\/v1(?:\/[a-zA-Z0-9_-]+)+$/),
});
export const builtInPage = z.enum(['/activity', '/reports', '/automations']);
const reserved = /^\/(?:activity|api|git|github|new|settings|skills|tasks|tools|workflows|reports|automations)(?:\/|$)/;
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
export const automationLogPage = z.string().regex(/^\/automations\/[a-zA-Z0-9_-]+\/log$/);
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
  z.strictObject({ kind: z.literal('page'), path: z.union([page, automationLogPage, screenChild]) }), route,
]);
export const cockpitTaskLineSchema = z.strictObject({
  id: cockpitItemIdSchema,
  text: text(240),
  link: z.strictObject({ label: text(240), target: cockpitTaskTargetSchema }).optional(),
}).refine(line => !line.link || [...line.text, ' ', ...line.link.label].length <= 240);
export type CockpitTaskLine = z.infer<typeof cockpitTaskLineSchema>;
export const cockpitTaskItemsSchema = z.object({ lines: z.array(cockpitTaskLineSchema) });
