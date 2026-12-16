import { expect, it } from 'vitest';
import { builtInPage, cockpitScreenSchema, cockpitNavigationItemSchema, cockpitTaskLineSchema } from './cockpit-items.ts';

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

it('lets plugins own the Reports and Automations pages and reserves /needs-you', () => {
  expect(builtInPage.safeParse('/reports').success).toBe(false);
  expect(cockpitScreenSchema.shape.route.safeParse('/reports').success).toBe(true);
  expect(builtInPage.safeParse('/automations').success).toBe(false);
  expect(cockpitScreenSchema.shape.route.safeParse('/automations').success).toBe(true);
  expect(cockpitScreenSchema.shape.route.safeParse('/needs-you').success).toBe(false);
  expect(cockpitScreenSchema.shape.route.safeParse('/needs-you/sub').success).toBe(false);
  expect(cockpitScreenSchema.shape.route.safeParse('/needs-you-extra').success).toBe(true);
});
