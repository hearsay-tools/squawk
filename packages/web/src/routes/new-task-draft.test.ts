// @vitest-environment jsdom -- uses localStorage
import { afterEach, describe, expect, it, vi } from 'vitest'

import { setApiBaseUrl } from '@open-mercato/cezar-api-client/utils/project-scope'
import {
  clearStartedDraft,
  composerRunModeNote,
  draftStored,
  migrateLegacyBootDraft,
  readDraft,
  resetDraft,
  resolveComposerRunMode,
  resolveComposerTaskAccess,
  resolveComposerWakeLimit,
  writeDraft,
} from './new-task-draft'

afterEach(resetDraft)

describe('resolveComposerRunMode', () => {
  const base = {
    hasGit: true,
    planFirst: false,
    explicitAutonomous: null,
    explicitWorktree: null,
    configuredAutonomous: 'source-dependent' as const,
    configuredWorktree: true,
    source: 'workflow' as const,
  }

  it('combines source fallback, configured policy, and explicit values', () => {
    expect(resolveComposerRunMode(base)).toEqual({ autonomous: false, worktree: true })
    expect(resolveComposerRunMode({ ...base, source: 'skill' })).toEqual({ autonomous: true, worktree: true })
    expect(resolveComposerRunMode({
      ...base,
      configuredAutonomous: true,
      configuredWorktree: false,
      explicitAutonomous: false,
      explicitWorktree: true,
    })).toEqual({ autonomous: false, worktree: true })
  })


  it('keeps plan and no-git constraints authoritative', () => {
    expect(resolveComposerRunMode({ ...base, planFirst: true, explicitAutonomous: true }).autonomous).toBe(false)
    expect(resolveComposerRunMode({ ...base, hasGit: false, explicitWorktree: true }).worktree).toBe(false)
  })

  it('keeps explicit and configured Worktree opt-outs authoritative for ordinary workflows', () => {
    expect(resolveComposerRunMode({ ...base, explicitWorktree: false }).worktree).toBe(false)
    expect(resolveComposerRunMode({ ...base, configuredWorktree: false }).worktree).toBe(false)
  })
})

describe('the new-task draft store', () => {
  it('reports whether the last write reached localStorage', () => {
    expect(draftStored()).toBe(false)
    writeDraft({ ...readDraft(), text: 'stored' })
    expect(draftStored()).toBe(true)
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('Quota exceeded', 'QuotaExceededError')
    })
    try {
      writeDraft({ ...readDraft(), text: 'only in memory' })
      expect(draftStored()).toBe(false)
      expect(readDraft().text).toBe('only in memory')
    } finally {
      setItem.mockRestore()
    }
  })

  it('retains completion choices across navigation, reload and successful starts', () => {
    writeDraft({ ...readDraft('other'), text: 'Ship it', archiveWhenDone: true, autoMergePr: true }, 'other')
    expect(readDraft()).toMatchObject({ archiveWhenDone: false, autoMergePr: false })
    clearStartedDraft('other')
    expect(readDraft('other')).toMatchObject({ text: '', archiveWhenDone: true, autoMergePr: true })
    const stored = localStorage.getItem('cez-new-task-draft:other')!
    resetDraft()
    localStorage.setItem('cez-new-task-draft:other', stored)
    expect(readDraft('other')).toMatchObject({ archiveWhenDone: true, autoMergePr: true })
  })

  it('defaults absent and malformed completion choices to off', () => {
    localStorage.setItem('cez-new-task-draft', JSON.stringify({ archiveWhenDone: 'true', autoMergePr: 1 }))
    expect(readDraft()).toMatchObject({ archiveWhenDone: false, autoMergePr: false })
  })

  it('defaults task access to null (follow project), keeps an explicit choice across starts and reloads', () => {
    expect(readDraft()).toMatchObject({ allowWorkers: null, allowMessaging: null })
    writeDraft({ ...readDraft('other'), text: 'Ship it', allowWorkers: false }, 'other')
    expect(readDraft()).toMatchObject({ allowWorkers: null, allowMessaging: null })
    clearStartedDraft('other')
    const stored = localStorage.getItem('cez-new-task-draft:other')!
    resetDraft()
    localStorage.setItem('cez-new-task-draft:other', stored)
    expect(readDraft('other')).toMatchObject({ allowWorkers: false, allowMessaging: null })
  })

  it('reads absent or malformed task access as null and resolves against project config defaults', () => {
    localStorage.setItem('cez-new-task-draft', JSON.stringify({ allowWorkers: 'false', allowMessaging: 0 }))
    const draft = readDraft()
    expect(draft).toMatchObject({ allowWorkers: null, allowMessaging: null })
    expect(resolveComposerTaskAccess(draft, { effectiveAllowWorkers: false, effectiveAllowMessaging: false })).toEqual({
      allowWorkers: false,
      allowMessaging: false,
      defaultAllowWorkers: false,
      defaultAllowMessaging: false,
    })
    expect(resolveComposerTaskAccess({ allowWorkers: true, allowMessaging: null }, { effectiveAllowWorkers: false, effectiveAllowMessaging: false })).toEqual({
      allowWorkers: true,
      allowMessaging: false,
      defaultAllowWorkers: false,
      defaultAllowMessaging: false,
    })
    expect(
      resolveComposerTaskAccess(
        { allowWorkers: null, allowMessaging: null },
        { effectiveAllowWorkers: false, effectiveAllowMessaging: true },
        { allowWorkers: true, allowMessaging: false },
      ),
    ).toEqual({
      allowWorkers: true,
      allowMessaging: false,
      defaultAllowWorkers: true,
      defaultAllowMessaging: false,
    })
    expect(
      resolveComposerTaskAccess(
        { allowWorkers: false, allowMessaging: true },
        { effectiveAllowWorkers: false, effectiveAllowMessaging: true },
        { allowWorkers: true, allowMessaging: false },
      ),
    ).toEqual({
      allowWorkers: false,
      allowMessaging: true,
      defaultAllowWorkers: true,
      defaultAllowMessaging: false,
    })
  })

  it('migrates pre-v2 default-on access fields to inherit while keeping explicit opt-outs and v2 opt-ins', () => {
    localStorage.setItem('cez-new-task-draft', JSON.stringify({ text: 'Legacy', allowWorkers: true, allowMessaging: false }))
    expect(readDraft()).toMatchObject({ text: 'Legacy', allowWorkers: null, allowMessaging: false })

    writeDraft({ ...readDraft(), allowWorkers: true, allowMessaging: false })
    const stored = localStorage.getItem('cez-new-task-draft')!
    resetDraft()
    localStorage.setItem('cez-new-task-draft', stored)
    expect(readDraft()).toMatchObject({ allowWorkers: true, allowMessaging: false })
  })

  it('starts empty with the never-chosen sentinels', () => {
    expect(readDraft()).toEqual({
      text: '',
      source: null,
      runner: null,
      agentProfile: null,
      model: null,
      effort: null,
      planFirst: false,
      worktree: null,
      autonomous: null,
      archiveWhenDone: false,
      autoMergePr: false,
      allowWorkers: null,
      allowMessaging: null,
      wakeLimit: null,
    })
  })

  it('round-trips a draft through storage and hands out independent copies', () => {
    writeDraft({
      text: 'fix it',
      source: { source: 'skill', ref: 'om-fix' },
      runner: 'codex',
      agentProfile: null,
      model: 'gpt-5-codex',
      effort: 'high',
      planFirst: true,
      worktree: false,
      autonomous: null,
      archiveWhenDone: false,
      autoMergePr: false,
      allowWorkers: true,
      allowMessaging: true, wakeLimit: null,
    })
    const first = readDraft()
    expect(first.text).toBe('fix it')
    expect(first.worktree).toBe(false)
    first.text = 'mutated'
    expect(readDraft().text).toBe('fix it')
    const stored = localStorage.getItem('cez-new-task-draft')!
    resetDraft()
    localStorage.setItem('cez-new-task-draft', stored)
    expect(readDraft()).toMatchObject({ text: 'fix it', source: { source: 'skill', ref: 'om-fix' },
      runner: 'codex', model: 'gpt-5-codex', effort: 'high', worktree: false, planFirst: true,
      autonomous: null, archiveWhenDone: false, autoMergePr: false, allowWorkers: true, allowMessaging: true })
  })

  it('clearStartedDraft spends the text AND the source, keeping the way-of-working pills', () => {
    writeDraft({
      text: 'shipped',
      source: { source: 'skill', ref: 'om-fix' },
      runner: null,
      agentProfile: null,
      model: 'opus',
      effort: 'max',
      planFirst: true,
      worktree: null,
      autonomous: null,
      archiveWhenDone: false,
      autoMergePr: false,
      allowWorkers: true,
      allowMessaging: true, wakeLimit: null,
    })
    clearStartedDraft()
    expect(readDraft()).toEqual({
      text: '',
      // The skill goes with the task it ran: the next `/new` starts with none.
      source: null,
      runner: null,
      agentProfile: null,
      // Runner/model/plan-first are a way of working — they survive, as they always did.
      model: 'opus',
      effort: 'max',
      planFirst: true,
      worktree: null,
      autonomous: null,
      archiveWhenDone: false,
      autoMergePr: false,
      allowWorkers: true,
      allowMessaging: true,
      wakeLimit: null,
    })
  })

  it('normalizes a malformed/older stored value instead of throwing', () => {
    // A cold read (cache null after resetDraft) hitting bad JSON must degrade to EMPTY.
    resetDraft()
    localStorage.setItem('cez-new-task-draft', 'not json at all')
    expect(readDraft()).toEqual({
      text: '',
      source: null,
      runner: null,
      agentProfile: null,
      model: null,
      effort: null,
      planFirst: false,
      worktree: null,
      autonomous: null,
      archiveWhenDone: false,
      autoMergePr: false,
      allowWorkers: null,
      allowMessaging: null,
      wakeLimit: null,
    })

    resetDraft()
    localStorage.setItem('cez-new-task-draft', '{"text":42,"variants":1,"source":"nope","worktree":"x"}')
    expect(readDraft()).toEqual({
      text: '',
      source: null,
      runner: null,
      agentProfile: null,
      model: null,
      effort: null,
      planFirst: false,
      worktree: null,
      autonomous: null,
      archiveWhenDone: false,
      autoMergePr: false,
      allowWorkers: null,
      allowMessaging: null,
      wakeLimit: null,
    })
  })

  it('migrates bare boot drafts (local and host-prefixed) without overwriting an existing project draft', () => {
    try {
      setApiBaseUrl('/api/v1/hosts/remote-b')
      localStorage.setItem('cez-host:remote-b:cez-new-task-draft', JSON.stringify({ text: 'remote boot draft', effort: 'high' }))
      migrateLegacyBootDraft('boot')
      expect(readDraft('boot')).toMatchObject({ text: 'remote boot draft', effort: 'high' })
      expect(localStorage.getItem('cez-host:remote-b:cez-new-task-draft')).toBeNull()

      localStorage.setItem('cez-host:remote-b:cez-new-task-draft', JSON.stringify({ text: 'older draft' }))
      migrateLegacyBootDraft('boot')
      expect(readDraft('boot').text).toBe('remote boot draft')
      expect(localStorage.getItem('cez-host:remote-b:cez-new-task-draft')).toBeNull()
    } finally {
      setApiBaseUrl('')
    }
  })
})

describe('composerRunModeNote (#793)', () => {
  // The safe isolated-worktree default stays quiet (Execution settings already states it);
  // only non-default direct-checkout and non-git states surface a note below Start.
  const cases: Array<{ worktree: boolean; hasGit: boolean; expected: string | null }> = [
    {
      worktree: true,
      hasGit: true,
      expected: null,
    },
    {
      worktree: false,
      hasGit: true,
      expected: 'Runs in the repo working tree — your checkout is modified directly.',
    },
    {
      worktree: false,
      hasGit: false,
      expected: 'Runs in place — no git repository detected, so there is no worktree to isolate in.',
    },
  ]

  for (const { worktree, hasGit, expected } of cases) {
    it(`worktree=${worktree}, hasGit=${hasGit}`, () => {
      expect(composerRunModeNote({ worktree, hasGit })).toBe(expected)
    })
  }
})

describe('the wake-up limit of the new-task draft (hearsay-tools/squawk#188)', () => {
  it('keeps a saved limit across a reload and reads anything else as inherit', () => {
    for (const [stored, expected] of [[100, 100], ['none', 'none'], [0, null], ['100', null], [undefined, null]] as const) {
      resetDraft()
      localStorage.setItem('cez-new-task-draft', JSON.stringify({ wakeLimit: stored }))
      expect(readDraft().wakeLimit).toBe(expected)
    }
  })

  it('inherits from the workflow, then the project, then the default', () => {
    expect(resolveComposerWakeLimit({ wakeLimit: 100 }, { wakeLimit: 'none' })).toBe('none')
    expect(resolveComposerWakeLimit({ wakeLimit: 100 }, {})).toBe(100)
    expect(resolveComposerWakeLimit({ wakeLimit: null }, undefined)).toBe(40)
  })
})
