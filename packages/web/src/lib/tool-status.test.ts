// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { RUNNERS_RESPONSE } from '@/test/runners.testkit'
import { toolRecovery } from './tool-status'

describe('toolRecovery', () => {
  it('offers nothing for a tool that works', () => {
    expect(toolRecovery({ name: 'codex', available: true, version: '0.9' }, RUNNERS_RESPONSE)).toBeNull()
  })

  it("sends a missing runner to its card on global Settings → Agents", () => {
    expect(toolRecovery({ name: 'codex', available: false }, RUNNERS_RESPONSE)).toEqual({
      kind: 'settings',
      to: '/settings/global/agents#agent-codex',
      label: 'Set up',
    })
  })

  it('sends missing git and gh to their install guides, because Settings → Agents has no card for them', () => {
    expect(toolRecovery({ name: 'git', available: false, hint: 'install git' }, RUNNERS_RESPONSE)).toEqual({
      kind: 'external',
      href: 'https://git-scm.com/downloads',
      label: 'Install guide',
    })
    expect(toolRecovery({ name: 'gh', available: false }, RUNNERS_RESPONSE)).toEqual({
      kind: 'external',
      href: 'https://cli.github.com/',
      label: 'Install guide',
    })
  })

  it('offers no link for an unknown tool, or for a runner before the runners list answers', () => {
    expect(toolRecovery({ name: 'mystery', available: false }, RUNNERS_RESPONSE)).toBeNull()
    expect(toolRecovery({ name: 'codex', available: false }, undefined)).toBeNull()
  })
})
