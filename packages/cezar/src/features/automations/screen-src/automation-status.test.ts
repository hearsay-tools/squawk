// @vitest-environment node
import { it, expect } from 'vitest'
import { ARCHIVED_STATUS } from '@hearsay-tools/squawk/cockpit-kit'
import { automationStatusPresentation } from './automation-status'

it('gives automations canonical repeating and one-time presentations', () => {
  expect(automationStatusPresentation({ enabled: true })).toMatchObject({ label: 'Enabled', tone: 'success' })
  expect(automationStatusPresentation({ enabled: false })).toMatchObject({ label: 'Paused', tone: 'neutral' })
  expect(automationStatusPresentation({ enabled: true, schedule: { type: 'once' }, onceStatus: 'waiting' })).toMatchObject({
    label: 'Scheduled',
    tone: 'running',
    shape: 'ring',
  })
  expect(automationStatusPresentation({ enabled: false, schedule: { type: 'once' }, onceStatus: 'missed' })).toMatchObject({
    category: 'attention',
    label: 'Missed',
    tone: 'pending',
  })
  expect(automationStatusPresentation({ enabled: false, schedule: { type: 'once' }, onceStatus: 'archived' })).toEqual(
    ARCHIVED_STATUS,
  )
})
