import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
// @vitest-environment node

import { describe, expect, it } from 'vitest'

import type { RunStatus } from '@open-mercato/cezar-api-client'

import { draftPrForgeReason, gitActionPolicy, projectForgeInfo, type GitActionState } from './git-actions'

/**
 * The git action policy, pinned row by row. The toolbar renders whatever this function
 * returns, so these tables ARE the toolbar's behavior spec: every disabled entry must carry
 * its human reason, hosted mode must HIDE the terminal handoff (not disable it), and the
 * Draft PR → View PR flip must follow the PR URL exactly.
 */

/** A healthy local-mode baseline: worktree + changes + github forge + remote + session. */
const base: GitActionState = {
  run: { status: RUN_STATUS.review },
  hasWorktree: true,
  branch: 'cez/abc12345',
  changedFiles: 3,
  remote: 'git@github.com:acme/demo.git',
  forge: { kind: 'github', available: true },
  localHandoff: true,
  hasSession: true,
}

/** A usage-limit hold: `waiting` with no session, until its resume (hearsay-tools/squawk#1865). */
const hold = { status: RUN_STATUS.waiting, autoResumeAt: '2026-11-13T12:00:00.000Z' }

const withState = (extra: Partial<GitActionState>): GitActionState => ({ ...base, ...extra })

const find = (state: GitActionState, id: string) => {
  const bar = gitActionPolicy(state)
  return [bar.primary, ...bar.secondary, ...bar.menu].find((a) => a.id === id)
}

describe('gitActionPolicy — slots', () => {
  it('without a PR: Commit is primary, Push + Draft PR secondary, terminal in the menu', () => {
    const bar = gitActionPolicy(base)
    expect(bar.primary).toEqual({ id: 'commit', label: 'Commit', enabled: true })
    expect(bar.secondary.map((a) => a.id)).toEqual(['push', 'create-pr'])
    expect(bar.menu.map((a) => a.id)).toEqual(['open-terminal'])
  })

  it('with a PR URL: View PR takes primary (with the href) and Draft PR disappears', () => {
    const bar = gitActionPolicy(withState({ prUrl: 'https://github.com/acme/demo/pull/7' }))
    expect(bar.primary).toEqual({
      id: 'view-pr',
      label: 'View PR',
      enabled: true,
      href: 'https://github.com/acme/demo/pull/7',
    })
    expect(bar.secondary.map((a) => a.id)).toEqual(['commit', 'push'])
    expect(bar.secondary.every((a) => a.id !== 'create-pr')).toBe(true)
  })

  it.each([false, true])('shows View PR only without the review strip (reviewStrip: %s)', (reviewStrip) => {
    const bar = gitActionPolicy(withState({ prUrl: 'https://github.com/acme/demo/pull/7', reviewStrip }))
    const actions = [bar.primary, ...bar.secondary]
    expect(actions.some(action => action.id === 'view-pr')).toBe(!reviewStrip)
    expect(actions.filter(action => action.id === 'commit')).toHaveLength(1)
    expect(actions.filter(action => action.id === 'push')).toHaveLength(1)
  })

  it('leaves Draft PR to the review strip while the strip is on the page (hearsay-tools/squawk#4665)', () => {
    const bar = gitActionPolicy(withState({ run: { status: RUN_STATUS.review }, reviewStrip: true }))
    expect(bar.primary.id).toBe('commit')
    expect(bar.secondary.map((a) => a.id)).toEqual(['push'])
    expect(bar.menu.map((a) => a.id)).toEqual(['open-terminal'])
  })

  it('draws the primary as outline only while the run waits at review, where Accept is the CTA', () => {
    expect(gitActionPolicy(withState({ run: { status: RUN_STATUS.running } })).primaryVariant).toBe('primary')
    expect(gitActionPolicy(withState({ run: { status: RUN_STATUS.review } })).primaryVariant).toBe('outline')
    expect(gitActionPolicy(withState({ run: { status: RUN_STATUS.review }, prUrl: 'https://github.com/acme/demo/pull/7' })).primaryVariant).toBe('outline')
    expect(gitActionPolicy(withState({ run: { status: RUN_STATUS.done } })).primaryVariant).toBe('primary')
  })

  it('every disabled action carries a reason — no mute buttons anywhere', () => {
    // A worst-case state: no worktree, no forge, no remote, hosted off, no session.
    const bar = gitActionPolicy(
      withState({
        hasWorktree: false,
        branch: undefined,
        changedFiles: undefined,
        remote: undefined,
        forge: null,
        hasSession: false,
      }),
    )
    for (const action of [bar.primary, ...bar.secondary, ...bar.menu]) {
      if (!action.enabled) {
        expect(action.reason, `${action.id} must explain itself`).toBeTruthy()
      }
    }
  })
})

describe('gitActionPolicy — commit', () => {
  it('enabled when the worktree has changes and the agent is not mid-turn', () => {
    expect(find(base, 'commit')).toEqual({ id: 'commit', label: 'Commit', enabled: true })
  })

  it.each<[Partial<GitActionState>, string]>([
    [{ hasWorktree: false }, 'no worktree'],
    [{ run: { status: RUN_STATUS.running } }, 'still working'],
    [{ changedFiles: undefined }, 'still loading'],
    [{ changedFiles: 0 }, 'no changes to commit'],
  ])('disabled with a reason for %j', (extra, phrase) => {
    const action = find(withState(extra), 'commit')
    expect(action?.enabled).toBe(false)
    expect(action?.reason).toContain(phrase)
  })

  it.each<RunStatus>(['waiting', 'review', 'done', 'failed', 'cancelled'])(
    'stays available while the run is %s (only running blocks it)',
    (status) => {
      expect(find(withState({ run: { status } }), 'commit')?.enabled).toBe(true)
    },
  )
})

describe('gitActionPolicy — push', () => {
  it('enabled with a worktree, a branch and a remote', () => {
    expect(find(base, 'push')).toEqual({ id: 'push', label: 'Push', enabled: true })
  })

  it('the spec sentence, verbatim: no remote configured', () => {
    const action = find(withState({ remote: undefined }), 'push')
    expect(action?.enabled).toBe(false)
    expect(action?.reason).toBe('Push unavailable — no remote configured')
  })

  it.each<[Partial<GitActionState>, string]>([
    [{ hasWorktree: false }, 'no worktree'],
    [{ branch: undefined }, 'no branch'],
    [{ run: { status: RUN_STATUS.running } }, 'still working'],
  ])('disabled with a reason for %j', (extra, phrase) => {
    const action = find(withState(extra), 'push')
    expect(action?.enabled).toBe(false)
    expect(action?.reason).toContain(phrase)
  })
})

describe('gitActionPolicy — create PR', () => {
  it('enabled when parked with a worktree, branch and an available forge', () => {
    expect(find(base, 'create-pr')).toEqual({ id: 'create-pr', label: 'Draft PR', enabled: true })
  })

  it.each<[Partial<GitActionState>, string]>([
    [{ hasWorktree: false }, 'no worktree'],
    [{ branch: undefined }, 'no worktree'],
    [{ forge: null }, 'no supported forge remote'],
    [{ forge: { kind: 'github', available: false, reason: 'gh is not logged in' } }, 'gh is not logged in'],
    [{ forge: { kind: 'github', available: false } }, 'unreachable'],
    [{ run: { status: RUN_STATUS.running } }, 'still active'],
    [{ run: { status: RUN_STATUS.queued } }, 'still active'],
    [{ run: { status: RUN_STATUS.waiting } }, 'still active'],
    [{ run: hold }, 'usage-limit hold'],
  ])('disabled with a reason for %j', (extra, phrase) => {
    const action = find(withState(extra), 'create-pr')
    expect(action?.enabled).toBe(false)
    expect(action?.reason).toContain(phrase)
  })

  // Unknown is not unavailable: the server's refusal on click says why (hearsay-tools/squawk#4684).
  it.each<[string, Partial<GitActionState>]>([
    ['the project forge is not known yet', { forge: undefined }],
    ['the forge availability is not probed yet', { forge: { kind: 'github' } }],
  ])('enabled while %s', (_, extra) => {
    expect(find(withState(extra), 'create-pr')?.enabled).toBe(true)
  })

  it.each<RunStatus>(['review', 'done', 'failed', 'cancelled'])('enabled once the run is %s', (status) => {
    expect(find(withState({ run: { status } }), 'create-pr')?.enabled).toBe(true)
  })
})

describe('gitActionPolicy — terminal handoff (localHandoff gate)', () => {
  it('hosted mode hides the entry entirely — an empty menu, not a disabled row', () => {
    expect(gitActionPolicy(withState({ localHandoff: false })).menu).toEqual([])
  })

  it.each([['a parked session', base], ['a usage-limit hold', withState({ run: hold })]])('local mode offers it for %s', (_, state) => {
    expect(gitActionPolicy(state).menu).toEqual([
      { id: 'open-terminal', label: 'Open in terminal', enabled: true },
    ])
  })

  it.each<[Partial<GitActionState>, string]>([
    [{ worktreeUnavailable: true }, 'no worktree'],
    [{ hasSession: false }, 'no agent session'],
    [{ run: { status: RUN_STATUS.running } }, 'still active'],
    [{ run: { status: RUN_STATUS.queued } }, 'still active'],
    [{ run: { status: RUN_STATUS.waiting } }, 'still active'],
  ])('disabled with a reason for %j', (extra, phrase) => {
    const [action] = gitActionPolicy(withState(extra)).menu
    expect(action?.enabled).toBe(false)
    expect(action?.reason).toContain(phrase)
  })
})


it('omits terminal handoff when the runner has no interactive CLI', () => {
  expect(gitActionPolicy(withState({ cliHandoff: false })).menu).toEqual([])
})

/** hearsay-tools/squawk#4684: Draft PR reads the task's own project forge. Health's forge
 *  describes the boot project only, so its availability applies there alone. */
describe('projectForgeInfo — the task project decides Draft PR', () => {
  const boot = { id: 'boot' }
  const github = { id: 'web', forge: 'github' }
  const signedOut = { kind: 'github', available: false, reason: 'gh is not logged in' }
  const reasonFor = (...args: Parameters<typeof projectForgeInfo>) => draftPrForgeReason(projectForgeInfo(...args))

  it('boot project without a forge, second project on GitHub', () => {
    expect(reasonFor('boot', [boot, github], 'boot', null)).toContain('no supported forge remote')
    expect(reasonFor('web', [boot, github], 'boot', null)).toBeUndefined()
  })

  it('and the reverse: boot project on GitHub, second project without a forge', () => {
    const projects = [{ id: 'boot', forge: 'github' }, { id: 'web' }]
    const healthForge = { kind: 'github', available: true }
    expect(reasonFor('boot', projects, 'boot', healthForge)).toBeUndefined()
    expect(reasonFor('web', projects, 'boot', healthForge)).toContain('no supported forge remote')
  })

  it("health's availability reaches the boot project only", () => {
    const projects = [{ id: 'boot', forge: 'github' }, github]
    expect(projectForgeInfo('boot', projects, 'boot', signedOut)).toEqual(signedOut)
    expect(projectForgeInfo('web', projects, 'boot', signedOut)).toEqual({ kind: 'github' })
  })

  it('a health forge of another kind does not describe the project', () => {
    expect(projectForgeInfo('boot', [{ id: 'boot', forge: 'gitea' }], 'boot', signedOut)).toEqual({ kind: 'gitea' })
  })

  it('an unknown project is unknown, not forge-less', () => {
    expect(projectForgeInfo('web', [boot], 'boot', null)).toBeUndefined()
    expect(projectForgeInfo('boot', undefined, 'boot', signedOut)).toBeUndefined()
    expect(projectForgeInfo(undefined, [boot], 'boot', signedOut)).toBeUndefined()
  })

  it('a project whose remote git has not named yet is unknown, unless health knows the boot project', () => {
    const waiting = [{ id: 'boot', detailsPending: true as const }, { id: 'web', detailsPending: true as const }]
    expect(projectForgeInfo('web', waiting, 'boot', signedOut)).toBeUndefined()
    expect(projectForgeInfo('boot', waiting, 'boot', signedOut)).toEqual(signedOut)
    expect(projectForgeInfo('boot', waiting, 'boot', null)).toBeUndefined()
  })

  // hearsay-tools/squawk#4516: a server started in a task worktree does not register its repo.
  it('health alone describes an unregistered boot project', () => {
    const available = { kind: 'github', available: true }
    expect(projectForgeInfo('boot', [], 'boot', available)).toEqual(available)
    expect(projectForgeInfo('boot', [], 'boot', null)).toBeNull()
    expect(projectForgeInfo('boot', [], 'boot', undefined)).toBeUndefined()
  })
})
