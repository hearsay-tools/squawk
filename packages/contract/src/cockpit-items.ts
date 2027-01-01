import { z } from 'zod';
import { utf8Bytes } from './utf8.ts';

export const cockpitItemIdSchema = z.string().regex(/^[a-z][a-z0-9._-]{0,79}$/);
const text = (limit: number) => z.string().regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u)
  .refine(value => value.trim() === value && [...value].length <= limit);

/** A literal handler, never a URL template. Setup also checks plugin ownership and method. */
const route = z.strictObject({
  kind: z.literal('route'),
  path: z.string().regex(/^\/api\/v1(?:\/[a-zA-Z0-9_-]+)+$/),
});
export const RESERVED_SCREEN_SEGMENTS = [
  'api', 'finished', 'git', 'github', 'hosts', 'needs-you', 'new', 'settings', 'skills', 'tasks', 'tools', 'workflows', 'working',
] as const;
const reserved = new RegExp(`^\\/(?:${RESERVED_SCREEN_SEGMENTS.join('|')})(?:\\/|$)`);
export const MAX_COCKPIT_SCREEN_SUB_ROUTES = 16;
export const MAX_COCKPIT_SCREEN_WORKSPACE_EVENTS = 16;
export const CORE_WORKSPACE_EVENT_NAMES = [
  'project-added',
  'project-updated',
  'project-removed',
  'checkout-progress',
  'project-ready',
  'cockpit-items-changed',
  'cockpit-row-labels-changed',
  'health',
  'provider-status',
  'run-summary',
  'run-deleted',
  'usage',
  'ping',
  'ready',
  'host-run-summary',
  'host-run-deleted',
  'host-usage',
  'hosts-changed',
] as const;
const coreWorkspaceEventSet = new Set<string>(CORE_WORKSPACE_EVENT_NAMES);
const reservedSubRouteParams = new Set(['screenId', 'path', 'projectId', '__proto__', 'constructor', 'prototype']);

function hasValidSubRouteParams(path: string): boolean {
  const seen = new Set<string>();
  for (const segment of path.split('/')) {
    if (!segment.startsWith(':')) continue;
    const name = segment.slice(1);
    if (reservedSubRouteParams.has(name) || seen.has(name)) return false;
    seen.add(name);
  }
  return true;
}

export const cockpitScreenSubRoutePathSchema = z.string()
  .regex(/^(?:[a-zA-Z0-9_-]+|:[a-zA-Z_][a-zA-Z0-9_]*)(?:\/(?:[a-zA-Z0-9_-]+|:[a-zA-Z_][a-zA-Z0-9_]*))*$/)
  .refine(value => [...value].length <= 160, 'sub-route path exceeds 160 characters')
  .refine(hasValidSubRouteParams, 'invalid or duplicate sub-route parameter');

export const cockpitScreenSubRouteSchema = z.strictObject({
  path: cockpitScreenSubRoutePathSchema,
  title: text(80).optional(),
  checkEntity: z.boolean().optional(),
});
export type CockpitScreenSubRoute = z.infer<typeof cockpitScreenSubRouteSchema>;

export const cockpitScreenWorkspaceEventSchema = cockpitItemIdSchema.refine(
  name => !coreWorkspaceEventSet.has(name),
  'reserved core workspace event name',
);

export const cockpitScreenSchema = z.strictObject({
  id: cockpitItemIdSchema,
  scope: z.enum(['project', 'workspace']),
  title: text(80),
  route: z.string().regex(/^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/).refine(path => !reserved.test(path)),
  entryUrl: z.string().regex(/^\/api\/v1\/cockpit\/screens\/[a-z][a-z0-9._-]*\/entry\.mjs$/),
  styleUrl: z.string().regex(/^\/api\/v1\/cockpit\/screens\/[a-z][a-z0-9._-]*\/style\.css$/).optional(),
  subRoutes: z.array(cockpitScreenSubRouteSchema)
    .max(MAX_COCKPIT_SCREEN_SUB_ROUTES)
    .refine(routes => new Set(routes.map(route => route.path)).size === routes.length, 'duplicate sub-route path')
    .optional(),
  workspaceEvents: z.array(cockpitScreenWorkspaceEventSchema)
    .max(MAX_COCKPIT_SCREEN_WORKSPACE_EVENTS)
    .refine(events => new Set(events).size === events.length, 'duplicate workspace event')
    .optional(),
});
export type CockpitScreen = z.infer<typeof cockpitScreenSchema>;

export const cockpitScreenEntityQuerySchema = z.object({
  screenId: cockpitItemIdSchema,
  path: cockpitScreenSubRoutePathSchema,
}).catchall(z.string());
export type CockpitScreenEntityQuery = z.infer<typeof cockpitScreenEntityQuerySchema>;

export const cockpitScreenEntityResponseSchema = z.strictObject({
  exists: z.boolean().nullable(),
});
export type CockpitScreenEntityResponse = z.infer<typeof cockpitScreenEntityResponseSchema>;
const page = cockpitScreenSchema.shape.route;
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

export const MAX_COCKPIT_TASK_TABS = 100;
export const MAX_COCKPIT_TASK_TAB_MATCH_IDS = 64;
export const cockpitTaskTabTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('artifact'), artifactId: text(80) }),
  z.strictObject({ kind: z.literal('page'), path: z.union([cockpitScreenSchema.shape.route, screenChild]) }),
  route,
]);
export type CockpitTaskTabTarget = z.infer<typeof cockpitTaskTabTargetSchema>;
export const cockpitTaskTabSchema = z.strictObject({
  id: text(80),
  title: text(120),
  matchIds: z.array(text(80)).max(MAX_COCKPIT_TASK_TAB_MATCH_IDS).optional(),
  target: cockpitTaskTabTargetSchema,
});
export type CockpitTaskTab = z.infer<typeof cockpitTaskTabSchema>;
export const cockpitTaskTabGroupSchema = z.strictObject({
  id: cockpitItemIdSchema,
  label: text(80).optional(),
  icon: text(80).optional(),
  targetKind: z.literal('artifact').optional(),
  truncated: z.boolean().optional(),
  incomplete: z.boolean().optional(),
  tabs: z.array(cockpitTaskTabSchema).max(MAX_COCKPIT_TASK_TABS),
});
export type CockpitTaskTabGroup = z.infer<typeof cockpitTaskTabGroupSchema>;
export const MAX_COCKPIT_TASK_ACTIONS = 8;
// Named recursion stops Hono's JSONParsed from expanding z.json() indefinitely (TS2589)
// in both route parity and the web client. Keep the same JSON input and output.
type PayloadValue = string | number | boolean | null | PayloadList | PayloadObject;
interface PayloadList extends Array<PayloadValue> {}
interface PayloadObject { [key: string]: PayloadValue }
// Keep Zod’s original input so emitted request declarations need no private type names.
const payloadValue: z.ZodType<PayloadValue, z.input<ReturnType<typeof z.json>>> = z.json();
const payload = z.record(z.string(), payloadValue).refine(value =>
  utf8Bytes(JSON.stringify(value)) <= 4096, 'Action payload exceeds 4 KiB').optional();
export const cockpitTaskRequestSchema = z.strictObject({ providerId: cockpitItemIdSchema, payload });
export type CockpitTaskRequest = z.infer<typeof cockpitTaskRequestSchema>;
export const cockpitTaskActionSchema = z.strictObject({
  id: cockpitItemIdSchema, order: z.int(), label: text(60), icon: text(80),
  meta: text(80).optional(), metaTitle: text(240).optional(), destructive: z.boolean().optional(),
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('dialog'), providerId: cockpitItemIdSchema, componentId: cockpitItemIdSchema, title: text(80), dialogSlot: cockpitItemIdSchema.optional(), payload }),
    cockpitTaskRequestSchema.extend({ kind: z.literal('request'), actionId: cockpitItemIdSchema, successToast: text(120).optional() }),
  ]),
});
export type CockpitTaskAction = z.infer<typeof cockpitTaskActionSchema>;
export const MAX_COCKPIT_TASK_BADGES = 4;
export const cockpitTaskBadgeSchema = z.strictObject({
  id: cockpitItemIdSchema, order: z.int(), icon: text(80), label: text(120), title: text(320).optional(),
  tone: z.enum(['neutral', 'success', 'pending', 'danger']).optional(),
});
export type CockpitTaskBadge = z.infer<typeof cockpitTaskBadgeSchema>;

export const cockpitTaskItemsSchema = z.object({
  lines: z.array(cockpitTaskLineSchema),
  badges: z.array(cockpitTaskBadgeSchema).max(MAX_COCKPIT_TASK_BADGES).default([]),
  actions: z.array(cockpitTaskActionSchema).max(MAX_COCKPIT_TASK_ACTIONS).default([]),
  tabGroups: z.array(cockpitTaskTabGroupSchema).default([]),
});
export type CockpitTaskItems = z.infer<typeof cockpitTaskItemsSchema>;

export const MAX_COCKPIT_TASK_FILTERS = 16;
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
  sidebarOnly: z.boolean().optional(),
  sidebarMark: z.boolean().optional(),
  searchText: text(160).optional(),
});
export type CockpitTaskRowLabel = z.infer<typeof cockpitTaskRowLabelSchema>;

export const MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE = 8;
export const cockpitPageActionSchema = z.strictObject({
  id: cockpitItemIdSchema,
  page: z.string().regex(/^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/),
  label: text(60),
  order: z.int(),
  target: cockpitTaskTargetSchema,
});
export type CockpitPageAction = z.infer<typeof cockpitPageActionSchema>;

export const MAX_COCKPIT_SETTINGS_SECTIONS = 16;
const reservedSettings = new Set([
  'appearance', 'agents', 'agent-defaults', 'agent-config', 'session-context', 'resources', 'worktrees',
  'projects', 'preferences', 'prompt-templates', 'github-login', 'plugins', 'general', 'skills', 'global',
]);
const fieldBase = {
  id: cockpitItemIdSchema.refine(id => !['constructor', 'prototype'].includes(id)),
  label: text(80), hint: text(240), more: text(600).optional(), advanced: z.boolean().optional(),
};
const uniqueIds = (items: { id: string }[]) => new Set(items.map(item => item.id)).size === items.length;
export const cockpitSettingsFieldSchema = z.discriminatedUnion('type', [
  z.strictObject({ ...fieldBase, type: z.literal('toggle') }),
  z.strictObject({
    ...fieldBase, type: z.literal('select'),
    options: z.array(z.strictObject({ value: text(80), label: text(80), description: text(160).optional() }))
      .min(1).max(32).refine(options => new Set(options.map(o => o.value)).size === options.length),
  }),
  z.strictObject({
    ...fieldBase, type: z.literal('number'), min: z.number(), max: z.number(), step: z.number().positive().optional(),
    integer: z.boolean().optional(), placeholder: text(80).optional(), required: z.boolean().optional(),
  }).refine(f => f.min <= f.max),
  z.strictObject({
    ...fieldBase, type: z.literal('text'), maxLength: z.int().min(1).max(4000), multiline: z.boolean().optional(),
    placeholder: text(160).optional(), required: z.boolean().optional(),
  }),
]);
export type CockpitSettingsField = z.infer<typeof cockpitSettingsFieldSchema>;

// Only literal plugin handler paths. Never let a health entry select a gateway, a
// core resource or a second scope via a parameter, URL escape or dot segment.
const reservedApiRoots = new Set([
  'p', 'hosts', 'cockpit', 'health', 'projects', 'workspace', 'config', 'agent-config', 'session-context',
  'events', 'github', 'repo', 'runs', 'run-summaries', 'workflows', 'worktrees', 'plan', 'plugins', 'providers', 'models',
  'runners', 'runner-install', 'runner-skills', 'ui-state', 'skills', 'open-in', 'open-targets', 'fs', 'home', 'discover',
]);
const projectPrefix = '/api/v1/p/:projectId/';
function settingsPath(path: string, scope: 'project' | 'global'): boolean {
  const prefix = scope === 'project' ? projectPrefix : '/api/v1/';
  const tail = path.slice(prefix.length);
  return path.startsWith(prefix) && /^[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(tail)
    && !reservedApiRoots.has(tail.split('/')[0]!.toLowerCase());
}
const settingsBase = {
  id: cockpitItemIdSchema.refine(id => !reservedSettings.has(id)), order: z.int(), requiresSettingsAdmin: z.boolean().optional(),
};
const sectionBase = {
  ...settingsBase, scope: z.enum(['project', 'global']), title: text(60), description: text(160), icon: text(80),
};
const embeddedBase = { ...settingsBase, section: z.literal('project-general') };
const componentBody = { kind: z.literal('component'), componentId: cockpitItemIdSchema };
const fieldsBody = (limit: number) => ({
  kind: z.literal('fields'), fields: z.array(cockpitSettingsFieldSchema).min(1).max(limit).refine(uniqueIds),
  readRoute: text(512), writeRoute: text(512), writeMethod: z.enum(['PATCH', 'PUT']),
});
function validRoutes(s: { readRoute: string; writeRoute: string; scope?: 'project' | 'global' }) {
  const scope = s.scope ?? 'project';
  return s.readRoute !== s.writeRoute && settingsPath(s.readRoute, scope) && settingsPath(s.writeRoute, scope);
}
export const cockpitSettingsSectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...sectionBase, ...fieldsBody(24) }).refine(validRoutes),
  z.strictObject({ ...sectionBase, ...componentBody }),
]);
export type CockpitSettingsSection = z.infer<typeof cockpitSettingsSectionSchema>;
export const cockpitSettingsSectionsSchema = z.array(cockpitSettingsSectionSchema).max(MAX_COCKPIT_SETTINGS_SECTIONS).refine(uniqueIds);

export const MAX_COCKPIT_SETTINGS_FIELDS = 8;
export const cockpitSettingsEmbeddedFieldSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...embeddedBase, ...fieldsBody(12) }).refine(validRoutes),
  z.strictObject({ ...embeddedBase, ...componentBody }),
]);
export type CockpitSettingsEmbeddedField = z.infer<typeof cockpitSettingsEmbeddedFieldSchema>;
export const cockpitSettingsFieldsSchema = z.array(cockpitSettingsEmbeddedFieldSchema).max(MAX_COCKPIT_SETTINGS_FIELDS).refine(uniqueIds);

export function validSettingsNumber(field: Extract<CockpitSettingsField, { type: 'number' }>, value: number): boolean {
  if (!Number.isFinite(value) || value < field.min || value > field.max || (field.integer && !Number.isSafeInteger(value))) return false;
  if (!field.step) return true;
  const steps = (value - field.min) / field.step;
  // Rounding grows with the step count. Bound the allowance so it cannot
  // swallow a meaningful fraction of a step on a very large grid.
  const tolerance = Math.min(1e-4, Math.max(1e-8, Math.abs(steps) * Number.EPSILON * 2));
  return Math.abs(Math.round(steps) - steps) < tolerance;
}

/** A partial read is valid. Only supplied keys can become saved values. */
export function cockpitSettingsReadSchema(fields: CockpitSettingsField[]) {
  const values = z.record(cockpitItemIdSchema, z.union([z.boolean(), z.number(), z.string().max(4000), z.null()]));
  return z.strictObject({ editable: z.boolean().optional(), values: values.refine(record =>
    Object.entries(record).every(([key, value]) => {
      const field = fields.find(f => f.id === key);
      switch (field?.type) {
        case 'toggle': return typeof value === 'boolean';
        case 'select': return field.options.some(o => o.value === value);
        case 'text': return typeof value === 'string' && value.length <= field.maxLength;
        case 'number': return value === null ? !field.required : typeof value === 'number' && validSettingsNumber(field, value);
        default: return false;
      }
    })) });
}

export const cockpitComponentSchema = z.strictObject({
  id: cockpitItemIdSchema,
  place: z.enum(['settings-section', 'settings-field', 'task-dialog']),
  title: text(80),
  exportName: z.string().regex(/^[$_\p{ID_Start}][$\u200C\u200D\p{ID_Continue}]*$/u),
  entryUrl: z.string(),
  styleUrl: z.string().optional(),
}).refine(({ id, entryUrl, styleUrl }) => {
  const base = `/api/v1/cockpit/components/${id}`;
  return entryUrl === `${base}/entry.mjs` && (styleUrl === undefined || styleUrl === `${base}/style.css`);
}, 'expected component assets for this id');
export type CockpitComponent = z.infer<typeof cockpitComponentSchema>;
export const cockpitComponentsSchema = z.array(cockpitComponentSchema).refine(uniqueIds);

export const MAX_COCKPIT_NEW_TASK_OPTIONS = 8;
export const cockpitNewTaskOptionSchema = z.strictObject({
  id: cockpitItemIdSchema, group: z.enum(['run', 'access']), order: z.int(),
  kind: z.literal('toggle'), label: text(60), defaultValue: z.boolean(),
  hint: text(160).optional(), title: text(320).optional(), titleOn: text(320).optional(),
  disabledWhenPlanFirst: z.boolean().optional(),
  slot: cockpitItemIdSchema.optional(), hintSlot: cockpitItemIdSchema.optional(),
});
export type CockpitNewTaskOption = z.infer<typeof cockpitNewTaskOptionSchema>;
export const cockpitNewTaskOptionsSchema = z.array(cockpitNewTaskOptionSchema).max(MAX_COCKPIT_NEW_TASK_OPTIONS)
  .refine(items => new Set(items.map(item => item.id)).size === items.length);
