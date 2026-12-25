// @vitest-environment node
import { cockpitSettingsSectionSchema } from '@open-mercato/cezar-api-client/contract/cockpit-items'
import { expect, it } from 'vitest'
import { SETTINGS_SECTIONS } from './registry'

const section = (id: string) => ({
  id, kind: 'fields', title: 'Shop', description: 'Shop settings.', icon: 'puzzle', scope: 'global', order: 1,
  readRoute: '/api/v1/shop/settings', writeRoute: '/api/v1/shop/save', writeMethod: 'PATCH',
  fields: [{ id: 'on', type: 'toggle', label: 'On', hint: 'Turns the shop on.' }],
})

it('accepts a plugin section with an id of its own', () => {
  expect(cockpitSettingsSectionSchema.safeParse(section('shop')).error).toBeUndefined()
})

it.each(SETTINGS_SECTIONS.map(({ id }) => id))('refuses a plugin section that takes the id of the core section %s', id => {
  expect(cockpitSettingsSectionSchema.safeParse(section(id)).success).toBe(false)
})
