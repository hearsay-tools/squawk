// @vitest-environment jsdom -- panel storage uses browser-scoped state
import { describe, expect, it } from 'vitest'

import {
  claimPanelStart,
  finishPanelStart,
  hasPanelUnsentInput,
  readNewTaskPanel,
  updateNewTaskPanel,
} from './new-task-panel-state'

describe('new task panel state', () => {
  const scope = { hostId: 'host-a', projectId: 'project-a' }
  it('keeps content keyed by host and project', () => {
    updateNewTaskPanel(scope, { attachments: [{ mediaType: 'text/plain', data: 'x', name: 'x.txt', isImage: false }] })
    expect(readNewTaskPanel(scope).attachments).toHaveLength(1)
    expect(hasPanelUnsentInput()).toBe(true)
  })
  it('allows one start per host and project until it answers', () => {
    expect(claimPanelStart(scope)).toBe(true)
    expect(claimPanelStart(scope)).toBe(false)
    finishPanelStart(scope)
    expect(claimPanelStart(scope)).toBe(true)
    finishPanelStart(scope)
  })
})
