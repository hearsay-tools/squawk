import { expect, it } from 'vitest';
import {
  cockpitNewTaskOptionsSchema,
  cockpitNavigationItemSchema,
  cockpitScreenSchema,
  cockpitSettingsSectionSchema,
  cockpitTaskFilterIdSchema,
  cockpitTaskItemsSchema,
  cockpitTaskLineSchema,
  cockpitTaskTabGroupSchema,
  cockpitTaskTabSchema,
  MAX_COCKPIT_TASK_FILTERS,
  MAX_COCKPIT_TASK_TAB_MATCH_IDS,
  MAX_COCKPIT_TASK_TABS,
} from './cockpit-items.ts';

const item = {
  id: 'notes', scope: 'project', icon: 'unknown', order: 75, label: 'Notes',
  target: { kind: 'route', path: '/api/v1/notes' },
};

it('bounds labels and only accepts a literal handler path or a page destination', () => {
  const accepts = (patch: object) => cockpitNavigationItemSchema.safeParse({ ...item, ...patch }).success;
  expect(accepts({ label: '📝'.repeat(80) })).toBe(true);
  expect(accepts({ target: { kind: 'page', path: '/reports' } })).toBe(true);
  for (const label of [null, '', '  ', 'a'.repeat(81), 'a\nb']) expect(accepts({ label })).toBe(false);
  for (const path of ['//example.org', '/api/v1/../secret', '/api/v1/*', '/api/v1/:id', '/api/v1/a?b']) {
    expect(accepts({ target: { kind: 'route', path } })).toBe(false);
  }
  expect(accepts({ target: { kind: 'page', path: '/settings' } })).toBe(false);
  expect(accepts({ order: true })).toBe(false);
});

it('counts link text and its separator in the line limit', () => {
  const link = { label: 'Automation', target: { kind: 'page', path: '/automations/abc-123/log' } };
  const accepts = (text: string) => cockpitTaskLineSchema.safeParse({ id: 'source', text, link }).success;
  expect(accepts('a'.repeat(229))).toBe(true);
  expect(accepts('a'.repeat(230))).toBe(false);
  link.target.path = '/automations/../log';
  expect(accepts('Origin')).toBe(false);
});

it('lets plugins own the Reports and Automations pages and reserves core routes', () => {
  expect(cockpitScreenSchema.shape.route.safeParse('/reports').success).toBe(true);
  expect(cockpitScreenSchema.shape.route.safeParse('/automations').success).toBe(true);
  for (const segment of ['/needs-you', '/working', '/finished']) {
    expect(cockpitScreenSchema.shape.route.safeParse(segment).success).toBe(false);
    expect(cockpitScreenSchema.shape.route.safeParse(`${segment}/sub`).success).toBe(false);
    expect(cockpitScreenSchema.shape.route.safeParse(`${segment}-extra`).success).toBe(true);
  }
});

it('lets no plugin settings section read or write a core API root', () => {
  const accepts = (readRoute: string, writeRoute: string) => cockpitSettingsSectionSchema.safeParse({
    id: 'notes', order: 1, scope: 'global', title: 'Notes', description: 'Notes', icon: 'note', kind: 'fields', readRoute, writeRoute, writeMethod: 'PUT',
    fields: [{ id: 'on', type: 'toggle', label: 'On', hint: 'Use notes.' }],
  }).success;
  expect(accepts('/api/v1/notes/read', '/api/v1/notes/write')).toBe(true);
  for (const root of ['plugins', 'Plugins', 'runner-install']) {
    expect(accepts('/api/v1/notes/read', `/api/v1/${root}/operations`)).toBe(false);
    expect(accepts(`/api/v1/${root}/installed`, '/api/v1/notes/write')).toBe(false);
  }
});

it('validates task tab targets, bounds, and defaults tabGroups and actions to empty on legacy payloads', () => {
  expect(cockpitTaskItemsSchema.parse({ lines: [] })).toEqual({ lines: [], tabGroups: [], actions: [], badges: [] });
  const artifactTab = {
    id: '0b7f3c1e-1d2a-4c55-9a10-6f8e2b9c4d21',
    title: 'Quarterly report',
    matchIds: ['0b7f3c1e-1d2a-4c55-9a10-6f8e2b9c4d21', '11111111-1111-4111-8111-111111111111'],
    target: { kind: 'artifact' as const, artifactId: '0b7f3c1e-1d2a-4c55-9a10-6f8e2b9c4d21' },
  };
  expect(cockpitTaskTabSchema.safeParse(artifactTab).success).toBe(true);
  expect(cockpitTaskTabSchema.safeParse({
    id: 'screen-tab',
    title: 'Inspect',
    target: { kind: 'page', path: '/notes/detail' },
  }).success).toBe(true);
  expect(cockpitTaskTabSchema.safeParse({
    id: 'route-tab',
    title: 'Raw',
    target: { kind: 'route', path: '/api/v1/notes' },
  }).success).toBe(true);
  expect(cockpitTaskTabSchema.safeParse({
    id: 'bad-page',
    title: 'Bad',
    target: { kind: 'page', path: '/working' },
  }).success).toBe(false);
  expect(cockpitTaskTabSchema.safeParse({
    ...artifactTab,
    title: 'x'.repeat(121),
  }).success).toBe(false);
  expect(cockpitTaskTabSchema.safeParse({
    ...artifactTab,
    matchIds: Array.from({ length: MAX_COCKPIT_TASK_TAB_MATCH_IDS + 1 }, (_, i) => `m-${i}`),
  }).success).toBe(false);
  expect(cockpitTaskTabGroupSchema.safeParse({
    id: 'reports',
    label: 'Reports',
    icon: 'file-text',
    targetKind: 'artifact',
    truncated: true,
    tabs: Array.from({ length: MAX_COCKPIT_TASK_TABS }, (_, i) => ({ ...artifactTab, id: `t-${i}` })),
  }).success).toBe(true);
  expect(cockpitTaskTabGroupSchema.safeParse({
    id: 'reports',
    tabs: Array.from({ length: MAX_COCKPIT_TASK_TABS + 1 }, (_, i) => ({ ...artifactTab, id: `t-${i}` })),
  }).success).toBe(false);
});

it('exports the task filter limit and rejects reserved filter ids', () => {
  expect(MAX_COCKPIT_TASK_FILTERS).toBe(16);
  expect(cockpitTaskFilterIdSchema.safeParse('automations').success).toBe(true);
  expect(cockpitTaskFilterIdSchema.safeParse('all').success).toBe(false);
  expect(cockpitTaskFilterIdSchema.safeParse('direct').success).toBe(false);
});

const requestKind = 'request' as const;

it('bounds action JSON by encoded bytes and refuses routing fields and invalid rows', () => {
  const request = { kind: requestKind, actionId: 'ping', providerId: 'notes', payload: { x: 'é'.repeat(2044) } };
  const item = { id: 'notes', label: 'Ping', order: 2, icon: 'send', action: request };
  const accepts = (row: unknown) => cockpitTaskItemsSchema.safeParse({ lines: [], actions: [row] }).success;
  expect(accepts(item)).toBe(true);
  for (const change of [{ path: '/api/v1' }, { actionId: '../delete' }, { providerId: undefined }, { payload: { x: `${request.payload.x}x` } }]) {
    expect(accepts({ ...item, action: { ...request, ...change } })).toBe(false);
  }
  expect(accepts({ ...item, label: 'a'.repeat(61) })).toBe(false);
  const dialog = { kind: 'dialog', componentId: 'notes', title: 'Note' };
  expect(accepts({ ...item, action: dialog })).toBe(false);
  expect(accepts({ ...item, action: { ...dialog, providerId: 'notes' } })).toBe(true);
  expect(accepts({ ...item, action: { ...dialog, providerId: 'notes', payload: { x: request.payload.x + 'x' } } })).toBe(false);
  expect(cockpitTaskItemsSchema.safeParse({ lines: [], actions: Array.from({ length: 9 }, (_, i) => ({ ...item, id: `row${i}` })) }).success).toBe(false);
});

it('accepts only bounded plain-text toggle data for each new-task option', () => {
  const option = { id: 'extra', group: 'access', order: 1, kind: 'toggle', label: 'Extra', defaultValue: false };
  const accepts = (patch: object) => cockpitNewTaskOptionsSchema.safeParse([{ ...option, ...patch }]).success;
  expect(accepts({ group: 'run', hintSlot: 'extra-help', titleOn: 'Enabled' })).toBe(true);
  for (const patch of [{ group: 'other' }, { kind: 'component' }, { label: 'x'.repeat(61) }, { titleOn: 'x'.repeat(321) }, { hint: 'bad\n' }, { slot: 'bad slot' }, { script: 'x' }]) expect(accepts(patch)).toBe(false);
  expect(cockpitNewTaskOptionsSchema.safeParse([option, option]).success).toBe(false);
  expect(cockpitNewTaskOptionsSchema.safeParse(Array.from({ length: 9 }, (_, i) => ({ ...option, id: `item${i}` }))).success).toBe(false);
});

it('bounds task badges and accepts only plain data', () => {
  const badge = { id: 'status', order: 1, label: 'x'.repeat(120), title: 'y'.repeat(320), icon: 'i'.repeat(80) };
  const accepts = (...badges: unknown[]) => cockpitTaskItemsSchema.safeParse({ lines: [], badges }).success;
  expect(accepts(badge)).toBe(true);
  for (const invalid of [{ label: badge.label + 'x' }, { title: badge.title + 'x' }, { icon: badge.icon + 'x' },
    { order: 1.5 }, { tone: 'red' }, { href: '/' }, { title: 'first\nsecond' }]) expect(accepts({ ...badge, ...invalid })).toBe(false);
  expect(accepts(...Array.from({ length: 5 }, (_, i) => ({ ...badge, id: `badge${i}` })))).toBe(false);
});
