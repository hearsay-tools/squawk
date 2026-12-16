// @vitest-environment node
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import type { CreateAutomationInput } from '@open-mercato/cezar-api-client'

import { productCommand } from '@/lib/product-name'
// Product-level round-trip test: screen-src forbids node:* and server imports, so this test
// runs the screen's copied shell line through a real POSIX shell and the real CLI parser.
import { runAutomationCommand } from '../../../cezar/src/features/automations/automation-cli.ts'
import { cliOf, shellQuote } from '../../../cezar/src/features/automations/screen-src/automation-cli.ts'
import { fromDefinition, toCreateBody, type AutomationDraft } from '../../../cezar/src/features/automations/screen-src/editor-draft.ts'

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

function completionDraft(
  draft: AutomationDraft,
  completion: Partial<Pick<CreateAutomationInput['task'], 'archiveWhenDone' | 'autoMergePr'>>,
): AutomationDraft {
  const body = toCreateBody(draft)
  return fromDefinition({ ...body, task: { ...body.task, ...completion } })
}

describe('Copy as CLI round-trips through a real shell into the automation request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cez-copy-as-cli-'))
  const stub = join(dir, 'argv.mjs')
  writeFileSync(
    stub,
    'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), env: { CEZ_COCKPIT_URL: process.env.CEZ_COCKPIT_URL, CEZ_PROJECT_ID: process.env.CEZ_PROJECT_ID, HSQ_COCKPIT_URL: process.env.HSQ_COCKPIT_URL, HSQ_PROJECT_ID: process.env.HSQ_PROJECT_ID } }))\n',
  )
  const ADDRESS = { origin: 'http://127.0.0.1:4391', projectId: "it's-a-project" }
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  /**
   * The copied line, run by `sh` with `<cmd> automation` swapped for a stub that echoes argv and
   * the address it received — from an ordinary shell with ambient CEZ_* stripped and HSQ_* poisoned.
   */
  function shellRun(line: string): { argv: string[]; env: NodeJS.ProcessEnv } {
    const marker = `${productCommand()} automation `
    const at = line.indexOf(marker)
    expect(at).toBeGreaterThan(0)
    const command = `${line.slice(0, at)}${shellQuote(process.execPath)} ${shellQuote(stub)} ${line.slice(at + marker.length)}`
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('CEZ_')))
    return JSON.parse(
      execFileSync('sh', ['-c', command], {
        encoding: 'utf8',
        env: { ...env, HSQ_COCKPIT_URL: 'http://wrong', HSQ_PROJECT_ID: 'wrong' },
      }),
    ) as { argv: string[]; env: NodeJS.ProcessEnv }
  }

  /** What `<cmd> automation` would POST for that argv and env — its own parser, body builder and transport seam. */
  async function posted(argv: string[], env: NodeJS.ProcessEnv): Promise<{ url: string; body: Record<string, unknown> }> {
    let body: Record<string, unknown> | undefined
    let url = ''
    const out: string[] = []
    const code = await runAutomationCommand(argv, env, {
      stdout: (line) => out.push(line),
      http: async (target, init) => {
        url = target
        body = init?.body as Record<string, unknown>
        return { status: 201, data: { automation: { id: 'a1', name: 'x', enabled: false, revision: 1 } } }
      },
    })
    expect(code, out.join('\n')).toBe(0)
    return { url, body: body! }
  }

  /** `enable: false` and an absent `enable` both create a paused automation. */
  const paused = (body: object) => {
    const { enable, ...rest } = body as { enable?: boolean }
    return enable ? { ...rest, enable } : rest
  }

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

  it.each(drafts)('%s', async (_name, draft, form) => {
    const { argv, env } = shellRun(cliOf(draft, ADDRESS))
    expect(argv[0]).toBe(form)
    expect(env).toEqual({
      CEZ_COCKPIT_URL: ADDRESS.origin,
      CEZ_PROJECT_ID: ADDRESS.projectId,
      HSQ_COCKPIT_URL: ADDRESS.origin,
      HSQ_PROJECT_ID: ADDRESS.projectId,
    })
    const request = await posted(argv, env)
    expect(request.url).toBe(`${ADDRESS.origin}/api/v1/p/${encodeURIComponent(ADDRESS.projectId)}/automations`)
    expect(paused(request.body)).toEqual(paused(toCreateBody(draft)))
  })
})
