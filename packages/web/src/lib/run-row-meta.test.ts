// @vitest-environment node
import { RUN_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit';
import { WAIT_KIND } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit';
import { describe, expect, it } from 'vitest'
import type { RunSummary } from '@open-mercato/cezar-api-client'
import { deriveAttention, type Attention, type AttentionRung } from '@/lib/attention'
import { metaStateWord, runRowFact } from '@/lib/run-row-meta'
import { summaryOf } from '@/test/run-summary-fixture'

const NOW = Date.parse('2026-07-14T12:00:00.000Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const ahead = (ms: number) => new Date(NOW + ms).toISOString()

function run(over: Partial<RunSummary> = {}): RunSummary {
  return {
    ...summaryOf({
      id: 'r1',
      title: 'Task',
      workflow: 'default',
      task: 'task',
      status: RUN_STATUS.done,
      createdAt: ago(60_000),
      tokensUsed: 0,
      archived: false,
      steps: [],
    }),
    ...over,
  }
}

/** The rung of each label below: the state word decides on the rung and prints the label. */
const RUNG_OF: Record<string, AttentionRung> = {
  'needs you': 'needs-you', done: 'done', cancelled: 'cancelled', failed: 'failed', running: 'running',
  'needs review': 'needs-review', 'needs permission': 'needs-permission', 'waiting on 2 workers': 'waiting-on-workers',
  'waiting on worker replies': 'waiting-on-workers', 'waiting on parent reply': 'waiting-on-workers', queued: 'queued',
  'usage limit': 'usage-limit', monitoring: 'monitoring', 'waiting for a command': 'waiting-for-command',
  'waiting for CI': 'waiting-for-ci', 'waiting for merge': 'waiting-for-merge', 'waiting for feedback': 'waiting-for-feedback', 'resuming': 'waiting-for-capacity',
}

/** Only `rung` and `label` are read by the state word; the rest of an attention is the dot's business. */
const labelled = (label: string): Attention => ({ rung: RUNG_OF[label]!, bucket: 'none', tone: 'neutral', shape: 'ring', pulse: false, label })

/** The clock text the meta line prints for a time: the time alone on today's date, the date too otherwise. */
function clockText(at: string): string {
  const sameDay = new Date(at).toDateString() === new Date(NOW).toDateString()
  return new Intl.DateTimeFormat(undefined, sameDay ? { timeStyle: 'short' } : { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(at))
}

const timer = (at: string) => ({ kind: WAIT_KIND.timer, waitId: '00000000-0000-4000-8000-0000000000d1', at })
const commandWait = (deadline: string) => ({ kind: WAIT_KIND.process, waitId: '00000000-0000-4000-8000-0000000000d2', pid: 4242, deadline })

describe('metaStateWord (#617: the states the glyph alone cannot say)', () => {
  const plain = run()

  it.each(['needs you', 'failed', 'running', 'done', 'cancelled'])('says nothing for %s: the glyph is the whole story', (label) => {
    expect(metaStateWord(labelled(label), null, plain, NOW)).toBeUndefined()
  })

  it.each([
    ['needs review', 'Needs review'],
    ['needs permission', 'Needs permission'],
    ['waiting on 2 workers', 'Waiting for 2 workers'],
    ['waiting on worker replies', 'Waiting for worker replies'],
    ['waiting on parent reply', 'Waiting for parent reply'],
    ['waiting for CI', 'Waiting for CI'],
    ['waiting for merge', 'Waiting for merge'],
    ['waiting for feedback', 'Waiting for feedback'],
    ['resuming', 'Resuming'],
  ])(
    'says the canonical attention label for %s',
    (label, expected) => {
      expect(metaStateWord(labelled(label), null, plain, NOW)).toBe(expected)
    },
  )

  describe('queued', () => {
    it.each([
      [1, 'Queued #1'],
      [2, 'Queued #2'],
      [null, 'Queued'],
    ])('with position %s reads %j', (position, word) => {
      expect(metaStateWord(labelled('queued'), position, plain, NOW)).toBe(word)
    })
  })

  describe('usage limit', () => {
    it.each([
      ['a resume time in the future', ahead(12 * 60_000), 'Usage limit, resumes in 12m'],
      ['a resume time already due', ago(60_000), 'Usage limit'],
      ['no resume time', undefined, 'Usage limit'],
      ['an unreadable resume time', 'soon', 'Usage limit'],
    ])('with %s', (_name, autoResumeAt, word) => {
      expect(metaStateWord(labelled('usage limit'), null, run({ autoResumeAt }), NOW)).toBe(word)
    })
    it('names a provider-error hold (hearsay-tools/squawk#3337)', () => {
      expect(metaStateWord(labelled('usage limit'), null, run({ autoResumeAt: ahead(12 * 60_000), autoResumeReason: 'provider-error' }), NOW))
        .toBe('Provider error, resumes in 12m')
    })
  })

  describe('monitoring', () => {
    it.each([
      ['a timer wait with a readable time', timer(ahead(5 * 60_000)), `Monitoring, next check ${clockText(ahead(5 * 60_000))}`],
      ['a timer wait with an unreadable time', timer('later'), 'Monitoring'],
      ['a wait that is not a timer', commandWait(ahead(60_000)), 'Monitoring'],
      ['no wait at all', undefined, 'Monitoring'],
    ])('with %s', (_name, waitingOn, word) => {
      expect(metaStateWord(labelled('monitoring'), null, run({ waitingOn }), NOW)).toBe(word)
    })

    it.each([undefined, ahead(60_000)])('uses the plugin summary without a timer label for deadline %s', (deadline) => {
      const record = run({ status: RUN_STATUS.waiting, waitingOn: { kind: WAIT_KIND.plugin, pluginKind: 'deploy', waitId: '00000000-0000-4000-8000-0000000000d3', summary: 'Waiting for staging', ...(deadline ? { deadline } : {}) } })
      expect(metaStateWord(deriveAttention(record), null, record, NOW)).toBe('Waiting for staging')
    })

    it('names the timer only for the monitoring label', () => {
      expect(metaStateWord(labelled('running'), null, run({ waitingOn: timer(ahead(5 * 60_000)) }), NOW)).toBeUndefined()
    })
  })

  describe('waiting for a command', () => {
    it.each([
      ['a process wait with a readable deadline', commandWait(ahead(30 * 60_000)), `Waiting for command, until ${clockText(ahead(30 * 60_000))}`],
      ['a process wait with an unreadable deadline', commandWait('later'), 'Waiting for command'],
      ['a wait that is not a process', timer(ahead(60_000)), 'Waiting for command'],
      ['no wait at all', undefined, 'Waiting for command'],
    ])('with %s', (_name, waitingOn, word) => {
      expect(metaStateWord(labelled('waiting for a command'), null, run({ waitingOn }), NOW)).toBe(word)
    })

    it('names the deadline only for that label', () => {
      expect(metaStateWord(labelled('running'), null, run({ waitingOn: commandWait(ahead(30 * 60_000)) }), NOW)).toBeUndefined()
    })
  })

  it('shows Will finish on merge for a Pending Finish waiting-for-merge run', () => {
    const pending = run({
      status: RUN_STATUS.waiting,
      pendingFinish: true,
      waitingOn: {
        kind: WAIT_KIND.pr,
        waitId: '00000000-0000-4000-8000-0000000000e1',
        prUrl: 'https://github.com/hearsay-tools/squawk/pull/42',
        repository: 'hearsay-tools/squawk',
        prNumber: 42,
        until: 'merge',
        wakeOn: ['check_failed'],
        deadline: ahead(3_600_000),
      },
    })
    expect(metaStateWord(deriveAttention(pending), null, pending, NOW)).toBe('Will finish on merge')
  })
})

describe('runRowFact: the wait word, else the time since the start or the finish', () => {
  const fact = (over: RunSummary, queuePosition: number | null = null) =>
    runRowFact({ run: over, attention: deriveAttention(over), queuePosition, now: NOW })

  it.each([
    ['a running task, from its start', run({ status: RUN_STATUS.running, createdAt: ago(5 * 60_000) }), '5m'],
    ['a finished task, from its finish', run({ createdAt: ago(3 * 3_600_000), finishedAt: ago(2 * 60_000) }), '2m'],
    ['a failed task, whose glyph says that it failed', run({ status: RUN_STATUS.failed, finishedAt: ago(38 * 60_000) }), '38m'],
  ])('gives the time of %s', (_name, over, text) => {
    expect(fact(over)).toBe(text)
  })

  it('gives the wait word and no time while the task waits', () => {
    expect(fact(run({ status: RUN_STATUS.waiting, waitingOn: timer(ahead(5 * 60_000)) }))).toBe(`Monitoring, next check ${clockText(ahead(5 * 60_000))}`)
    expect(fact(run({ status: RUN_STATUS.queued }), 3)).toBe('Queued #3')
  })

  it('names the pull request a running task watches', () => {
    expect(fact(run({
      status: RUN_STATUS.running,
      waitingOn: {
        kind: WAIT_KIND.pr,
        waitId: '00000000-0000-4000-8000-0000000000e2',
        prUrl: 'https://github.com/hearsay-tools/squawk/pull/77',
        repository: 'hearsay-tools/squawk',
        prNumber: 77,
        until: 'merge',
        wakeOn: ['feedback', 'check_failed'],
        deadline: ahead(3_600_000),
      },
    }))).toBe('Watching PR #77')
  })
})
