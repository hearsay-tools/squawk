// real-clock: fixed offsets from test boot for realistic ages in screenshots; no clock-boundary assertions.
import { execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { PrWaitEntry } from '@open-mercato/cezar-api-client'
import type { RunRecord } from '@open-mercato/cezar-api-client/contract/runs'
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { WAIT_KIND, WAIT_PHASE, WAIT_SOURCE, WAIT_VIA } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { AgentBrowser, bootProjectId, fixtureServeEnv, squawkCli } from './agent-browser'
import { contrastSampleExpression, type ContrastSample } from './contrast'
import { spawnFixtureServer, stopFixtureServer, waitForFixtureServer } from './fixture-server'
import { pollFor } from './poll'
import { seedRuns } from './seed-runs'
import { settleVisual, waitForSettledSample } from './visual-ready'
// fixture-server starts: 1

/**
 * Standing PR Watch S4 browser E2E (hearsay-tools/squawk#5191):
 * - Real cockpit server with deterministic fake `gh` and `claude` binaries on PATH so Standing PR
 *   Watch polling runs live through `standing-watcher` -> `CiProgressRegistry` -> Activity SSE.
 * - Verifies `Waiting for feedback` and Pending Finish (`Will finish on merge`) under Activity
 *   **Waiting outside** with live snapshot facts, quiet `Watching PR #N` while `running` across
 *   Activity / Tasks / Sidebar / Task-thread header, tone separation (`Needs review` blue,
 *   `Needs you` amber, `Waiting for feedback` violet), AA contrast, >= 44×44 mobile touch targets,
 *   zero horizontal overflow, and interactive operator **Withdraw watch**.
 */

const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/standing-pr-watch')
const HEAD_SHA = 'a'.repeat(40)
const ts = (offsetSec: number) => new Date(Date.now() + offsetSec * 1_000).toISOString()

const ids = {
  feedbackRun: randomUUID(),
  pendingFinishRun: randomUUID(),
  withdrawLiveRun: randomUUID(),
  runningWatchRun: randomUUID(),
  needsReviewRun: randomUUID(),
  needsYouRun: randomUUID(),
  watchFeedback: randomUUID(),
  watchPending: randomUUID(),
  watchWithdraw: randomUUID(),
  watchRunning: randomUUID(),
}

function makeFakeGhScript(): string {
  return `#!/usr/bin/env node
const args = process.argv.slice(2);
const head = ${JSON.stringify(HEAD_SHA)};
if (args[0] === '--version') { console.log('gh version 2.65.0'); process.exit(0); }
if (args[0] === 'auth') { console.log('Logged in to github.com'); process.exit(0); }
const numIdx = args.findIndex(a => a.startsWith('number='));
const prNumber = numIdx >= 0 ? Number(args[numIdx].slice('number='.length)) : 5191;
const queryArg = args.find(a => a.startsWith('query=')) || '';
if (args[0] === 'api' && args[1] === 'graphql') {
  if (queryArg.includes('statusCheckRollup')) {
    console.log(JSON.stringify({
      head,
      mergeable: 'MERGEABLE',
      mergeStateStatus: prNumber === 5191 ? 'BLOCKED' : 'CLEAN',
      contexts: [
        ['c', 1, 'typecheck', 'CI', 'COMPLETED', 'SUCCESS', '2026-01-01T00:00:00Z', '', true, 'pull_request'],
        ['c', 2, 'unit', 'CI', 'COMPLETED', 'SUCCESS', '2026-01-01T00:00:00Z', '', true, 'pull_request'],
        ['c', 3, 'lint', 'CI', 'COMPLETED', 'SUCCESS', '2026-01-01T00:00:00Z', '', true, 'pull_request'],
        ['c', 4, 'e2e', 'CI', 'COMPLETED', 'SUCCESS', '2026-01-01T00:00:00Z', '', true, 'pull_request'],
      ],
    }));
    process.exit(0);
  }
  if (queryArg.includes('requiredStatusCheckContexts')) {
    console.log(JSON.stringify({ data: { repository: { pullRequest: { baseRef: { refUpdateRule: { requiredStatusCheckContexts: [] }, rules: { nodes: [] } } } } } }));
    process.exit(0);
  }
  if (queryArg.includes('nodes(ids:')) {
    console.log(JSON.stringify({ data: { nodes: [] } }));
    process.exit(0);
  }
  const byNumber = {
    5191: {
      reviewDecision: 'CHANGES_REQUESTED',
      mergeStateStatus: 'BLOCKED',
      isInMergeQueue: false,
      reviewThreads: {
        totalCount: 2,
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          { id: 'PRRT_1', isResolved: false, isOutdated: false, comments: { totalCount: 1, nodes: [{ id: 'PRRC_1' }] } },
          { id: 'PRRT_2', isResolved: false, isOutdated: false, comments: { totalCount: 1, nodes: [{ id: 'PRRC_2' }] } },
        ],
      },
    },
    5192: {
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      isInMergeQueue: true,
      reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    },
    5193: {
      reviewDecision: 'APPROVED',
      mergeStateStatus: 'CLEAN',
      isInMergeQueue: true,
      reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    },
    5194: {
      reviewDecision: 'REVIEW_REQUIRED',
      mergeStateStatus: 'BLOCKED',
      isInMergeQueue: false,
      reviewThreads: { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
    },
  };
  const cfg = byNumber[prNumber] || byNumber[5192];
  console.log(JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          url: 'https://github.com/hearsay-tools/squawk/pull/' + prNumber,
          number: prNumber,
          headRefOid: head,
          baseRefName: 'main',
          headRefName: 'feat/pr-' + prNumber,
          isCrossRepository: false,
          isDraft: false,
          state: 'OPEN',
          mergeable: 'MERGEABLE',
          mergeStateStatus: cfg.mergeStateStatus,
          mergedAt: null,
          mergeCommit: null,
          reviewDecision: cfg.reviewDecision,
          isInMergeQueue: cfg.isInMergeQueue,
          autoMergeRequest: null,
          timelineItems: { nodes: [] },
          reviewThreads: cfg.reviewThreads,
          reviews: { nodes: [] },
          comments: { totalCount: 0, nodes: [] },
        },
      },
    },
  }));
  process.exit(0);
}
if (args[0] === 'api') { console.log(JSON.stringify({ total_count: 0, workflow_runs: [] })); process.exit(0); }
if (args[0] === 'pr' && args[1] === 'view') {
  console.log(JSON.stringify({
    url: 'https://github.com/hearsay-tools/squawk/pull/' + prNumber,
    number: prNumber,
    headRefOid: head,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    state: 'OPEN',
    mergedAt: null,
    mergeCommit: null,
  }));
  process.exit(0);
}
console.log('[]');
`
}

function makeFakeClaudeScript(): string {
  return `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
const resumeIdx = args.indexOf('--resume');
const sessionId = resumeIdx >= 0 && args[resumeIdx + 1] ? args[resumeIdx + 1] : 'e2e-session-running';
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sessionId, model: 'claude-sonnet-4-5' }));
console.log(JSON.stringify({
  type: 'assistant',
  session_id: sessionId,
  message: {
    id: 'msg-running-1',
    role: 'assistant',
    content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'README.md' } }],
  },
}));
process.stdin.resume();
process.on('SIGTERM', () => process.exit(0));
`
}

function standingPrWait(opts: {
  watchId: string
  prNumber: number
  wakeOn: NonNullable<PrWaitEntry['wakeOn']>
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | 'NONE'
  unresolvedThreads?: number
  answeredThreads?: number
  isInMergeQueue?: boolean
  mergeStateStatus?: string
}): PrWaitEntry {
  return {
    id: randomUUID(),
    kind: WAIT_KIND.pr,
    source: WAIT_SOURCE.agent,
    via: WAIT_VIA.squawk_wait,
    generation: 'session-1',
    turnId: 'turn-1',
    timeoutSeconds: 1800,
    until: 'merge',
    wakeOnConflict: true,
    prUrl: `https://github.com/hearsay-tools/squawk/pull/${opts.prNumber}`,
    repository: 'hearsay-tools/squawk',
    prNumber: opts.prNumber,
    headSha: HEAD_SHA,
    registeredAt: ts(-300),
    deadline: ts(3_600),
    phase: WAIT_PHASE.open,
    watchId: opts.watchId,
    watchExpiresAt: ts(14_400),
    wakeOn: opts.wakeOn,
    lastObservedAt: ts(-10),
    lastObservationSummary: {
      state: 'OPEN',
      isDraft: false,
      headSha: HEAD_SHA,
      baseRefName: 'main',
      mergeStateStatus: opts.mergeStateStatus ?? 'CLEAN',
      reviewDecision: opts.reviewDecision,
      unresolvedThreads: opts.unresolvedThreads ?? 0,
      outdatedThreads: 0,
      answeredThreads: opts.answeredThreads ?? 0,
      isInMergeQueue: opts.isInMergeQueue ?? false,
      autoMergeEnabled: false,
      checks: { total: 4, passed: 4, failed: 0, pending: 0, skipped: 0, cancelled: 0 },
      observedAt: ts(-10),
    },
  }
}

function baseRun(id: string, title: string, extra: Partial<RunRecord>): Partial<RunRecord> & { id: string } {
  return {
    id,
    title,
    titleSummary: title,
    task: title,
    workflow: 'quick-task',
    runner: 'claude',
    status: RUN_STATUS.waiting,
    currentStepId: 'task',
    createdAt: ts(-300),
    tokensUsed: 0,
    steps: [{
      id: 'task',
      name: 'Implement',
      kind: STEP_KIND.agent,
      status: STEP_STATUS.running,
      iterations: 1,
      tokensUsed: 0,
      sessionId: `sess-${id}`,
    }],
    ...extra,
  }
}

let root: string
let binDir: string
let server: ChildProcess
let base: string
let project: string
let browser: AgentBrowser

function snap(name: string, selector: string, theme: 'dark' | 'light') {
  browser.evaluate(`document.documentElement.classList.toggle('light', ${theme === 'light'})`)
  settleVisual(browser, selector, { theme })
  browser.screenshot(join(artifacts, `${name}.png`))
}

function assertNoOverflow() {
  const overflow = waitForSettledSample(browser, `document.documentElement.scrollWidth > document.documentElement.clientWidth`)
  expect(overflow).toBe(false)
}

beforeAll(async () => {
  const deadline = Date.now() + 140_000
  root = mkdtempSync(join(tmpdir(), 'cezar-e2e-prwatch-'))
  binDir = mkdtempSync(join(tmpdir(), 'cezar-e2e-prwatch-bin-'))

  const ghPath = join(binDir, 'gh')
  const claudePath = join(binDir, 'claude')
  writeFileSync(ghPath, makeFakeGhScript(), 'utf8')
  writeFileSync(claudePath, makeFakeClaudeScript(), 'utf8')
  chmodSync(ghPath, 0o755)
  chmodSync(claudePath, 0o755)

  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args])
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'e2e@cezar.test')
  git('config', 'user.name', 'cezar e2e')
  git('remote', 'add', 'origin', 'https://github.com/hearsay-tools/squawk.git')
  writeFileSync(join(root, 'README.md'), '# standing pr watch e2e fixture\n', 'utf8')
  git('add', '.')
  git('commit', '-qm', 'init')

  seedRuns(root, [
    baseRun(ids.feedbackRun, 'Address reviewer feedback on PR watch', {
      prNumber: 5191,
      pullRequestUrl: 'https://github.com/hearsay-tools/squawk/pull/5191',
      waits: [standingPrWait({
        watchId: ids.watchFeedback,
        prNumber: 5191,
        wakeOn: ['feedback'],
        reviewDecision: 'CHANGES_REQUESTED',
        unresolvedThreads: 2,
        answeredThreads: 1,
        mergeStateStatus: 'BLOCKED',
      })],
    }),
    baseRun(ids.pendingFinishRun, 'Land standing PR watch cockpit view', {
      prNumber: 5192,
      pullRequestUrl: 'https://github.com/hearsay-tools/squawk/pull/5192',
      pendingFinish: {
        watchId: ids.watchPending,
        prKey: 'hearsay-tools/squawk#5192',
        acceptedAt: ts(-60),
        stepId: 'task',
      },
      waits: [standingPrWait({
        watchId: ids.watchPending,
        prNumber: 5192,
        wakeOn: ['check_failed'],
        reviewDecision: 'APPROVED',
        isInMergeQueue: true,
      })],
    }),
    baseRun(ids.withdrawLiveRun, 'Withdraw pending finish watch test run', {
      createdAt: ts(-600),
      prNumber: 5193,
      pullRequestUrl: 'https://github.com/hearsay-tools/squawk/pull/5193',
      pendingFinish: {
        watchId: ids.watchWithdraw,
        prKey: 'hearsay-tools/squawk#5193',
        acceptedAt: ts(-120),
        stepId: 'task',
      },
      waits: [standingPrWait({
        watchId: ids.watchWithdraw,
        prNumber: 5193,
        wakeOn: ['check_failed'],
        reviewDecision: 'APPROVED',
        isInMergeQueue: true,
      })],
    }),
    baseRun(ids.runningWatchRun, 'Follow up while watching PR #5194', {
      prNumber: 5194,
      pullRequestUrl: 'https://github.com/hearsay-tools/squawk/pull/5194',
      waits: [standingPrWait({
        watchId: ids.watchRunning,
        prNumber: 5194,
        wakeOn: ['feedback', 'check_failed'],
        reviewDecision: 'REVIEW_REQUIRED',
        mergeStateStatus: 'BLOCKED',
      })],
    }),
    baseRun(ids.needsReviewRun, 'Review finished PR watch migration', {
      status: RUN_STATUS.review,
      finishedAt: ts(-45),
      steps: [{ id: 'task', name: 'Implement', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0 }],
    }),
    baseRun(ids.needsYouRun, 'Confirm deployment window with owner', {
      waits: [{
        id: randomUUID(),
        kind: WAIT_KIND.human,
        source: WAIT_SOURCE.agent,
        via: WAIT_VIA['ask-line'],
        registeredAt: ts(-90),
        phase: WAIT_PHASE.open,
        turnId: 'turn-1',
        questions: [{ header: 'Deploy', question: 'Proceed with production rollout now?' }],
      }],
    }),
  ])

  const baseEnv = fixtureServeEnv(root)
  const env = { ...baseEnv, CEZ_DRY_RUN: '0', CEZ_HOME: baseEnv.CEZ_HOME, HSQ_DRY_RUN: '0', HSQ_HOME: baseEnv.HSQ_HOME, PATH: `${binDir}:${baseEnv.PATH ?? ''}` }
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], { env, stdio: 'ignore' }, { deadline })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)

  // Resume `runningWatchRun` via Continue so fake `claude` holds a live running turn while the
  // standing PR watch on PR #5194 remains armed (`Watching PR #5194`).
  const continueRes = await fetch(`${base}/api/v1/p/${encodeURIComponent(project)}/runs/${ids.runningWatchRun}/continue`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Inspect review comments while watch stays armed.' }),
  })
  const continueText = continueRes.ok ? '' : await continueRes.text()
  expect(continueRes.ok, `continue failed (${continueRes.status}): ${continueText}`).toBe(true)
  await pollFor(async (signal) => {
    const res = await fetch(`${base}/api/v1/p/${encodeURIComponent(project)}/runs/${ids.runningWatchRun}`, { signal })
    if (!res.ok) return undefined
    const run = await res.json() as { status: string }
    return run.status === 'running' ? true : undefined
  }, () => 'runningWatchRun did not enter running state', { tries: 60 })

  mkdirSync(artifacts, { recursive: true })
  browser = AgentBrowser.open(`e2e-prwatch-${process.pid}`)
  browser.setViewport(1280, 800)
}, 180_000)

afterAll(async () => {
  browser?.close()
  await stopFixtureServer(server)
  if (root) rmSync(root, { recursive: true, force: true })
  if (binDir) rmSync(binDir, { recursive: true, force: true })
})

describe('Standing PR Watch cockpit UI (S4)', () => {
  it('renders Waiting for feedback, Pending Finish, and live watch facts under Activity Waiting outside across desktop and mobile light/dark', () => {
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/activity`)

    const summary = waitForSettledSample(browser, `(() => {
      const outside = document.querySelector('[data-slot="activity-outside"]');
      const working = document.querySelector('[data-slot="activity-working"]');
      const attention = document.querySelector('[data-slot="activity-attention"]');
      if (!outside || !working || !attention) return null;
      const fb = outside.querySelector('[data-activity-row="${ids.feedbackRun}"]');
      const pf = outside.querySelector('[data-activity-row="${ids.pendingFinishRun}"]');
      const runTile = working.querySelector('[data-activity-row="${ids.runningWatchRun}"]');
      if (!fb || !pf || !runTile) return null;
      return {
        fbRung: fb.getAttribute('data-rung'),
        fbVerb: fb.querySelector('[data-slot="activity-verb"]')?.textContent?.trim(),
        fbMain: fb.querySelector('[data-slot="activity-main"]')?.textContent?.trim(),
        fbFacts: fb.querySelector('[data-slot="activity-watch-facts"]')?.textContent?.trim(),
        pfPending: pf.getAttribute('data-pending-finish'),
        pfVerb: pf.querySelector('[data-slot="activity-verb"]')?.textContent?.trim(),
        pfMain: pf.querySelector('[data-slot="activity-main"]')?.textContent?.trim(),
        pfPill: pf.querySelector('[data-slot="pending-finish-pill"]')?.textContent?.trim(),
        pfFacts: pf.querySelector('[data-slot="activity-watch-facts"]')?.textContent?.trim(),
        runningPill: runTile.querySelector('[data-slot="watching-pr-pill"]')?.textContent?.trim(),
        inAttention: Boolean(
          attention.querySelector('[data-activity-row="${ids.feedbackRun}"]') ||
          attention.querySelector('[data-activity-row="${ids.pendingFinishRun}"]'),
        ),
      };
    })()`) as {
      fbRung: string; fbVerb: string; fbMain: string; fbFacts: string
      pfPending: string; pfVerb: string; pfMain: string; pfPill: string; pfFacts: string
      runningPill: string; inAttention: boolean
    }

    expect(summary.fbRung).toBe('waiting-for-feedback')
    expect(summary.fbVerb).toBe('Waiting for feedback')
    expect(summary.fbMain).toContain('PR #5191')
    expect(summary.fbFacts).toContain('Changes requested')
    expect(summary.fbFacts).toContain('2 unresolved')
    expect(summary.pfPending).toBe('true')
    expect(summary.pfVerb).toBe('Waiting for merge')
    expect(summary.pfMain).toContain('PR #5192')
    expect(summary.pfPill).toBe('Will finish on merge')
    expect(summary.pfFacts).toContain('In merge queue')
    expect(summary.pfFacts).toContain('Approved')
    expect(summary.runningPill).toBe('Watching PR #5194')
    expect(summary.inAttention).toBe(false)

    for (const theme of ['dark', 'light'] as const) {
      snap(`activity-desktop-${theme}`, '[data-slot="activity-outside"]', theme)
      assertNoOverflow()
      const factsContrast = browser.evaluate(contrastSampleExpression(`[data-activity-row="${ids.feedbackRun}"] [data-slot="activity-watch-facts"]`)) as ContrastSample
      expect(factsContrast.ratio).toBeGreaterThanOrEqual(4.5)
      const pillContrast = browser.evaluate(contrastSampleExpression(`[data-activity-row="${ids.runningWatchRun}"] [data-slot="watching-pr-pill"]`)) as ContrastSample
      expect(pillContrast.ratio).toBeGreaterThanOrEqual(4.5)
    }

    browser.setViewport(360, 640)
    for (const theme of ['dark', 'light'] as const) {
      snap(`activity-mobile-${theme}`, '[data-slot="activity-outside"]', theme)
      assertNoOverflow()
    }
  })

  it('shows Waiting for feedback, Will finish on merge, Watching PR #N, and distinct Needs review / Needs you tones in Tasks and Sidebar', () => {
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/`)

    const rows = waitForSettledSample(browser, `(() => {
      const row = (id) => document.querySelector('[data-task-row="true"][data-run-id="' + id + '"]');
      const side = (id) => document.querySelector('[data-slot="quick-list"] [data-slot="task-row"][data-run-id="' + id + '"]');
      const fb = row('${ids.feedbackRun}');
      const pf = row('${ids.pendingFinishRun}');
      const rw = row('${ids.runningWatchRun}');
      const nr = row('${ids.needsReviewRun}');
      const ny = row('${ids.needsYouRun}');
      const pfSide = side('${ids.pendingFinishRun}');
      const rwSide = side('${ids.runningWatchRun}');
      if (!fb || !pf || !rw || !nr || !ny || !pfSide || !rwSide) return null;
      return {
        fbText: fb.textContent,
        fbTone: fb.querySelector('[data-slot="status-dot"]')?.getAttribute('data-tone'),
        pfPill: pf.querySelector('[data-slot="pending-finish-pill"]')?.textContent?.trim(),
        pfSideText: pfSide.textContent,
        rwPill: rw.querySelector('[data-slot="watching-pr-pill"]')?.textContent?.trim(),
        rwSideText: rwSide.textContent,
        nrTone: nr.querySelector('[data-slot="status-dot"]')?.getAttribute('data-tone'),
        nyTone: ny.querySelector('[data-slot="status-dot"]')?.getAttribute('data-tone'),
      };
    })()`) as {
      fbText: string; fbTone: string; pfPill: string; pfSideText: string
      rwPill: string; rwSideText: string; nrTone: string; nyTone: string
    }

    expect(rows.fbText).toContain('Waiting for feedback')
    expect(rows.fbTone).toBe('running')
    expect(rows.pfPill).toBe('Will finish on merge')
    expect(rows.pfSideText).toContain('Will finish on merge')
    expect(rows.rwPill).toBe('Watching PR #5194')
    expect(rows.rwSideText).toContain('Watching PR #5194')
    expect(rows.nrTone).toBe('info')
    expect(rows.nyTone).toBe('pending')

    for (const theme of ['dark', 'light'] as const) {
      snap(`tasks-desktop-${theme}`, `[data-task-row="true"][data-run-id="${ids.pendingFinishRun}"]`, theme)
      assertNoOverflow()
    }

    browser.setViewport(360, 640)
    for (const theme of ['dark', 'light'] as const) {
      snap(`tasks-mobile-${theme}`, `[data-task-row="true"][data-run-id="${ids.pendingFinishRun}"]`, theme)
      assertNoOverflow()
    }
  })

  it('renders Pending Finish banner, Watching PR #N pill, AA contrast, and >= 44px mobile Withdraw target in task-thread headers', () => {
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${ids.pendingFinishRun}`)

    const banner = waitForSettledSample(browser, `(() => {
      const el = document.querySelector('[data-slot="standing-pr-watch-banner"]');
      if (!el) return null;
      return {
        pending: el.getAttribute('data-pending-finish'),
        heading: el.querySelector('[data-slot="pending-finish-indicator"]')?.textContent?.trim(),
        facts: el.querySelector('[data-slot="standing-watch-facts"]')?.textContent?.trim(),
        buttonText: el.querySelector('[data-action="withdraw-pr-watch"]')?.textContent?.trim(),
      };
    })()`) as { pending: string; heading: string; facts: string; buttonText: string }

    expect(banner.pending).toBe('true')
    expect(banner.heading).toBe('Will finish on merge')
    expect(banner.facts).toContain('In merge queue')
    expect(banner.facts).toContain('Approved')
    expect(banner.buttonText).toBe('Withdraw watch')

    for (const theme of ['dark', 'light'] as const) {
      snap(`thread-pending-finish-desktop-${theme}`, '[data-slot="standing-pr-watch-banner"]', theme)
      assertNoOverflow()
      const headingContrast = browser.evaluate(contrastSampleExpression('[data-slot="pending-finish-indicator"]')) as ContrastSample
      expect(headingContrast.ratio).toBeGreaterThanOrEqual(4.5)
      const btnContrast = browser.evaluate(contrastSampleExpression('[data-action="withdraw-pr-watch"]')) as ContrastSample
      expect(btnContrast.ratio).toBeGreaterThanOrEqual(4.5)
    }

    browser.setViewport(360, 640)
    for (const theme of ['dark', 'light'] as const) {
      snap(`thread-pending-finish-mobile-${theme}`, '[data-slot="standing-pr-watch-banner"]', theme)
      assertNoOverflow()
      const btnBox = waitForSettledSample(browser, `(() => {
        const rect = document.querySelector('[data-action="withdraw-pr-watch"]')?.getBoundingClientRect();
        return rect ? { width: rect.width, height: rect.height } : null;
      })()`) as { width: number; height: number }
      expect(btnBox.height).toBeGreaterThanOrEqual(44)
      expect(btnBox.width).toBeGreaterThanOrEqual(44)
    }

    // Running task with armed standing watch shows quiet Watching PR #5194 pill.
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${ids.runningWatchRun}`)
    const desktopPill = waitForSettledSample(browser, `document.querySelector('[data-slot="run-header"] [data-slot="watching-pr-pill"]')?.textContent?.trim() ?? null`)
    expect(desktopPill).toBe('Watching PR #5194')
    for (const theme of ['dark', 'light'] as const) {
      snap(`thread-running-watch-desktop-${theme}`, '[data-slot="run-header"] [data-slot="watching-pr-pill"]', theme)
      assertNoOverflow()
    }

    browser.setViewport(360, 640)
    const mobilePill = waitForSettledSample(browser, `document.querySelector('[data-slot="watching-pr-pill"]')?.textContent?.trim() ?? null`)
    expect(mobilePill).toBe('Watching PR #5194')
    for (const theme of ['dark', 'light'] as const) {
      snap(`thread-running-watch-mobile-${theme}`, '[data-slot="watching-pr-pill"]', theme)
      assertNoOverflow()
    }
  })

  it('withdraws a Pending Finish standing watch via the cockpit button, updates live without reload, and rejects repeat withdraw with 409', async () => {
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${ids.withdrawLiveRun}`)

    const before = waitForSettledSample(browser, `(() => {
      const btn = document.querySelector('[data-action="withdraw-pr-watch"]');
      return btn ? btn.getAttribute('data-watch-id') : null;
    })()`)
    expect(before).toBe(ids.watchWithdraw)

    browser.click('[data-action="withdraw-pr-watch"]')

    const after = waitForSettledSample(browser, `(() => {
      const banner = document.querySelector('[data-slot="standing-pr-watch-banner"]');
      const status = document.querySelector('[data-slot="run-activity-status-label"]')?.textContent?.trim() ?? '';
      return !banner && status === 'Needs you' ? { bannerGone: true, status } : null;
    })()`) as { bannerGone: boolean; status: string }
    expect(after).toEqual({ bannerGone: true, status: 'Needs you' })

    // Repeat withdraw on the already-withdrawn watch returns 409 with a clear operator message.
    const repeatRes = await fetch(
      `${base}/api/v1/p/${encodeURIComponent(project)}/runs/${ids.withdrawLiveRun}/watches/${ids.watchWithdraw}/withdraw`,
      { method: 'POST' },
    )
    expect(repeatRes.status).toBe(409)
    const body = await repeatRes.json() as { error?: string }
    expect(body.error).toMatch(/already ended|no active standing PR watch/i)
  })
})
