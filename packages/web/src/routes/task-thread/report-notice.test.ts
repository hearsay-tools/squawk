// @vitest-environment node
import { describe, expect, it } from 'vitest'

import { REPORT_MISSING, reportLinkState, reportLinkTitle, reportMissingMessage } from './report-notice'

// The notice after the redirect for a report the task does not have (hearsay-tools/squawk#4800);
// State restore row 'Open /tasks/:id/report/:reportId; the task has no report with that id'.
describe('the notice for a report the task does not have', () => {
  it('names the report when the link carried its title', () => {
    expect(reportMissingMessage(reportLinkTitle(reportLinkState('Release findings')))).toBe('Report missing or deleted: Release findings')
  })

  it('a typed, pasted or bookmarked URL has no state: the notice shows without a title', () => {
    expect(reportMissingMessage(reportLinkTitle(null))).toBe(REPORT_MISSING)
    expect(reportMissingMessage(reportLinkTitle(undefined))).toBe('Report missing or deleted')
  })

  it.each([
    ['another page state', { readerFrom: '/tasks/r1' }],
    ['a title that is not a string', { reportTitle: 7 }],
    ['a blank title', { reportTitle: '  ' }],
    ['a string', 'Release findings'],
  ])('reads %s as no title', (_name, state) => {
    expect(reportLinkTitle(state)).toBeUndefined()
  })

  it('trims the title', () => {
    expect(reportLinkTitle({ reportTitle: ' Release findings ' })).toBe('Release findings')
  })
})
