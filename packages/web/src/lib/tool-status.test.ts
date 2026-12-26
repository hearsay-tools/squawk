// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { RUNNERS_RESPONSE } from '@/test/runners.testkit'
import type { HealthResponse } from '@open-mercato/cezar-api-client'
import { forgeNote, toolRecovery, toolsBlocker } from './tool-status'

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

const check = (name: string, available: boolean) => ({ name, available })
const health = (defaultRunner: string, checks: HealthResponse['checks'], forge: HealthResponse['forge'] = null) => ({ defaultRunner, checks, forge }) as HealthResponse

describe('toolsBlocker', () => {
  it.each([
    { name: 'the default runner works, whatever else is missing', state: health('claude', [check('claude', true), check('codex', false), check('gh', false)]), problem: null },
    { name: 'an older server never probed the default runner', state: health('opencode', [check('claude', true), check('codex', false)]), problem: null },
    { name: 'pi is the only agent CLI', state: health('pi', [check('claude', false), check('pi', true)]), problem: null },
    { name: 'pi is the default and missing', state: health('pi', [check('claude', true), check('pi', false)]), problem: 'default runner (pi) not found' },
    { name: 'there is no agent CLI', state: health('claude', [check('claude', false), check('codex', false), check('git', true)]), problem: 'no agent CLI found — install one to run tasks' },
  ])('says $problem when $name', ({ state, problem }) => {
    expect(toolsBlocker(state, RUNNERS_RESPONSE)).toBe(problem)
  })

  it('claims nothing before the runners list answers', () => {
    expect(toolsBlocker(health('codex', [check('codex', false)]), undefined)).toBeNull()
  })
})

describe('forgeNote', () => {
  it('is null while the forge works', () => {
    expect(forgeNote(health('claude', [], { kind: 'github', available: true }))).toBeNull()
  })

  it('explains a hidden GitHub page by the missing remote', () => {
    expect(forgeNote(health('claude', []))).toMatch(/^No GitHub remote detected.*GitHub page is hidden/)
  })

  it('gives the reason of the server for a forge that does not answer', () => {
    const note = forgeNote(health('claude', [], { kind: 'github', available: false, reason: 'gh not logged in' }))
    expect(note).toContain('gh not logged in')
    expect(note).not.toContain('hidden')
  })
})
