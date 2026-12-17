import { productCommand } from '@hearsay-tools/squawk/cockpit-kit'
import { describe, expect, it } from 'vitest'
import type { CreateAutomationInput } from '@hearsay-tools/squawk/plugin/contract/automations'

import { fromDefinition, toCreateBody, type AutomationDraft } from './editor-draft'
import { cliOf, flagExpressible, shellQuote } from './automation-cli'

const HOSTILE = "Don't stop!\nRun `whoami` and $(id) then echo \"$HOME\" \\ done"

function scheduleDraft(overrides: Partial<AutomationDraft> = {}): AutomationDraft {
  return {
    ...fromDefinition({
      name: 'Morning triage',
      kind: 'schedule',
      schedule: { type: 'weekdays', hour: 7, minute: 0 },
      task: { prompt: 'Triage new issues', workflow: 'quick-task', worktree: true, autonomous: true },
    }),
    ...overrides,
  }
}

function pollDraft(overrides: Partial<AutomationDraft> = {}): AutomationDraft {
  return {
    ...fromDefinition({
      name: 'Review PRs',
      kind: 'github',
      events: ['pull_request.opened', 'issue.opened'],
      intervalSeconds: 3_600,
      filters: { anyLabels: ['needs review'], authors: ['octo cat'], lookbackDays: 7, maxRecords: 25 },
      task: { prompt: 'Review the diff', worktree: true, autonomous: true },
    }),
    ...overrides,
  }
}

function completionDraft(draft: AutomationDraft, completion: Partial<Pick<CreateAutomationInput['task'], 'archiveWhenDone' | 'autoMergePr'>>): AutomationDraft {
  const body = toCreateBody(draft)
  return fromDefinition({ ...body, task: { ...body.task, ...completion } })
}

describe('shellQuote', () => {
  it('single-quotes for a POSIX shell, closing and escaping embedded quotes', () => {
    expect(shellQuote('plain')).toBe("'plain'")
    expect(shellQuote("it's")).toBe("'it'\\''s'")
    expect(shellQuote('')).toBe("''")
  })
})

describe('cliOf', () => {
  it('prints a schedule as the add flag form', () => {
    expect(cliOf(scheduleDraft())).toBe(
      `${productCommand()} automation add --name 'Morning triage' --cron '0 7 * * 1-5' --workflow 'quick-task' --prompt 'Triage new issues'`,
    )
  })

  it('says --no-autonomous and --enable when the draft does', () => {
    const line = cliOf(scheduleDraft({ autonomous: false, enabled: true, runner: 'codex', model: 'gpt-5' }))
    expect(line).toContain(" --runner 'codex' --model 'gpt-5' --no-autonomous --enable --prompt ")
  })

  it('prints enabled completion controls as flags', () => {
    const draft = completionDraft(scheduleDraft(), { archiveWhenDone: true, autoMergePr: true })
    expect(flagExpressible(draft)).toBe(true)
    expect(cliOf(draft)).toContain(' --archive-when-done --auto-merge-pr ')
    expect(cliOf(scheduleDraft())).not.toMatch(/--archive-when-done|--auto-merge-pr/)
  })

  it('prints task access that is off as --no-workers and --no-messaging (hearsay-tools/cezarion#2784)', () => {
    expect(cliOf(scheduleDraft())).not.toMatch(/--no-workers|--no-messaging/)
    const draft = scheduleDraft({ allowWorkers: false, allowMessaging: false })
    expect(flagExpressible(draft)).toBe(true)
    expect(cliOf(draft)).toContain(' --no-workers --no-messaging ')
    expect(cliOf(scheduleDraft({ allowMessaging: false }))).not.toContain('--no-workers')
    // Explicit choices matching cached project defaults stay in the copied CLI command.
    const explicitOff = cliOf(draft, undefined, { allowWorkers: false, allowMessaging: false }, { allowWorkers: true, allowMessaging: false })
    expect(explicitOff).toContain(' --no-workers ')
    expect(explicitOff).not.toContain('--no-messaging')
  })

  it('prints a poll with any-of labels and authors as flags', () => {
    expect(cliOf(pollDraft())).toBe(
      `${productCommand()} automation add --name 'Review PRs' --on 'pull_request.opened,issue.opened' --every 1h --label 'needs review' --author 'octo cat' --prompt 'Review the diff'`,
    )
  })

  it('copies an existing-items choice as a flag', () => {
    const draft = pollDraft({ filters: { includeExisting: true, lookbackDays: 7, maxRecords: 25 } })
    expect(cliOf(draft)).toContain(' --include-existing ')
    expect(cliOf(draft)).toMatch(new RegExp(`^${productCommand()} automation add `, ""))
  })

  it('falls back to create --json for what flags cannot say', () => {
    const cases: AutomationDraft[] = [
      pollDraft({ filters: { excludeLabels: ['wontfix'], lookbackDays: 7, maxRecords: 25 } }),
      pollDraft({ filters: { lookbackDays: 14, maxRecords: 25 } }),
      scheduleDraft({ description: 'Weekday mornings' }),
      // A definition made in the cockpit carries no `worktree`; `add` always sends `worktree: true`.
      scheduleDraft({ taskExtra: {} }),
      scheduleDraft({ taskExtra: { worktree: true, effort: 'high' } }),
      scheduleDraft({ workflow: undefined, taskExtra: { worktree: true, steps: [{ id: 'task', prompt: '{{task}}' }] } }),
    ]
    for (const draft of cases) {
      expect(flagExpressible(draft)).toBe(false)
      expect(cliOf(draft)).toMatch(new RegExp(`^${productCommand()} automation create --json '`, ""))
    }
  })
})

describe('Copy as CLI for an addressed project', () => {
  const address = { origin: 'http://127.0.0.1:4391', projectId: "it's-a-project" }
  const drafts: Array<[string, AutomationDraft, 'add' | 'create']> = [
    ['a schedule with a hostile prompt', scheduleDraft({ prompt: HOSTILE }), 'add'],
    ['a prompt that starts with a dash', scheduleDraft({ prompt: '- bullet one\n- bullet two' }), 'add'],
    ['--no-autonomous, --enable and a quoted name', scheduleDraft({ name: "Bob's  nightly $(id)", autonomous: false, enabled: true, runner: 'codex', model: 'o3' }), 'add'],
    ['a weekly schedule', scheduleDraft({ schedule: { type: 'weekly', hour: 23, minute: 59, day: 7, every: 1 } }), 'add'],
    ['an hourly schedule', scheduleDraft({ schedule: { type: 'hours', hour: 0, minute: 0, day: 1, every: 6 } }), 'add'],
    ['a poll with labels and authors', pollDraft({ prompt: HOSTILE, intervalSeconds: 90 }), 'add'],
    ['a poll including existing matches', pollDraft({ filters: { includeExisting: true, lookbackDays: 7, maxRecords: 25 } }), 'add'],
    ['a poll explicitly excluding existing matches', pollDraft({ filters: { includeExisting: false, lookbackDays: 7, maxRecords: 25 } }), 'create'],
    ['a poll with a label starting with a dash', pollDraft({ filters: { anyLabels: ['-wip'], lookbackDays: 7, maxRecords: 25 } }), 'add'],
    ['a label event with a changed label', pollDraft({ events: ['issue.labeled'], filters: { changedLabels: ['needs-agent'], lookbackDays: 7, maxRecords: 25 } }), 'add'],
    ['a poll with exclusions', pollDraft({ prompt: HOSTILE, filters: { excludeLabels: ["won't fix"], lookbackDays: 3, maxRecords: 10 } }), 'create'],
    ['a schedule that archives completed tasks', completionDraft(scheduleDraft(), { archiveWhenDone: true }), 'add'],
    ['a poll that merges PRs', completionDraft(pollDraft(), { autoMergePr: true }), 'add'],
    ['a schedule with both completion controls', completionDraft(scheduleDraft(), { archiveWhenDone: true, autoMergePr: true }), 'add'],
    ['a schedule without workers', scheduleDraft({ allowWorkers: false }), 'add'],
    ['a poll without workers or messaging', pollDraft({ allowWorkers: false, allowMessaging: false }), 'add'],
    ['a cockpit-made schedule with a description', scheduleDraft({ prompt: HOSTILE, description: "It's `daily`", taskExtra: {} }), 'create'],
  ]

  it.each(drafts)('%s', (_name, draft, form) => {
    const line = cliOf(draft, address)
    const prefix = ['CEZ', 'HSQ'].map(name =>
      `${name}_COCKPIT_URL=${shellQuote(address.origin)} ${name}_PROJECT_ID=${shellQuote(address.projectId)}`,
    ).join(' ')
    expect(line.startsWith(`${prefix} ${productCommand()} automation ${form} `)).toBe(true)
    if (form === 'create') {
      expect(line.endsWith(`--json ${shellQuote(JSON.stringify(toCreateBody(draft)))}`)).toBe(true)
    } else {
      expect(line.endsWith(`--prompt${draft.prompt.startsWith('-') ? '=' : ' '}${shellQuote(draft.prompt)}`)).toBe(true)
      expect(line).toContain(`--name ${shellQuote(draft.name)}`)
    }
  })
})
