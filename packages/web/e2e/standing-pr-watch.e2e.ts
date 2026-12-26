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
import { listRow, TASK_LIST } from './desktop-bar.testkit'
// fixture-server starts: 1

/** Standing PR Watch S4 browser E2E (hearsay-tools/squawk#5191): live fake gh/claude polling,
 *  Waiting for feedback & Pending Finish in Activity Waiting outside, quiet Watching PR pill while
 *  running, tone separation, AA contrast, >= 44px mobile targets, and the operator's Stop watching PR
 *  row action in the Overview wait list. */
const artifacts = resolve(import.meta.dirname, '../../../.ai/qa/artifacts_e2e/standing-pr-watch')
const HEAD_SHA = 'a'.repeat(40)
const ts = (offsetSec: number) => new Date(Date.now() + offsetSec * 1_000).toISOString()
const ids = {
  feedbackRun: randomUUID(), pendingFinishRun: randomUUID(), withdrawLiveRun: randomUUID(),
  runningWatchRun: randomUUID(), needsReviewRun: randomUUID(), needsYouRun: randomUUID(),
  greenWatchRun: randomUUID(), pendingChecksRun: randomUUID(),
  watchFeedback: randomUUID(), watchPending: randomUUID(), watchWithdraw: randomUUID(), watchRunning: randomUUID(),
  watchGreen: randomUUID(), watchPendingChecks: randomUUID(),
}

function makeFakeGhScript(): string {
  const emptyThreads = { totalCount: 0, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] }
  const feedbackThreads = {
    totalCount: 2, pageInfo: { hasNextPage: false, endCursor: null },
    nodes: [1, 2].map(n => ({ id: `PRRT_${n}`, isResolved: false, isOutdated: false, comments: { totalCount: 1, nodes: [{ id: `PRRC_${n}` }] } })),
  }
  const byNumber = {
    5191: { reviewDecision: 'CHANGES_REQUESTED', mergeStateStatus: 'BLOCKED', isInMergeQueue: false, reviewThreads: feedbackThreads },
    5192: { reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', isInMergeQueue: true, reviewThreads: emptyThreads },
    5193: { reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', isInMergeQueue: true, reviewThreads: emptyThreads },
    5194: { reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED', isInMergeQueue: false, reviewThreads: emptyThreads },
    5195: { reviewDecision: 'APPROVED', mergeStateStatus: 'CLEAN', isInMergeQueue: false, reviewThreads: emptyThreads },
    5196: { reviewDecision: 'APPROVED', mergeStateStatus: 'BLOCKED', isInMergeQueue: false, reviewThreads: emptyThreads },
  }
  const checks = ['typecheck', 'unit', 'lint', 'e2e'].map((name, i) => ['c', i + 1, name, 'CI', 'COMPLETED', 'SUCCESS', '2026-01-01T00:00:00Z', '', true, 'pull_request'])
  // PR 5196 keeps one check running, so its watch shows Waiting for CI (hearsay-tools/squawk#5288).
  const runningChecks = checks.map((row, i) => i === 3 ? ['c', 4, 'e2e', 'CI', 'IN_PROGRESS', '', '2026-01-01T00:00:00Z', '', true, 'pull_request'] : row)
  return `#!/usr/bin/env node
const args = process.argv.slice(2), head = ${JSON.stringify(HEAD_SHA)}, byNumber = ${JSON.stringify(byNumber)};
if (args[0] === '--version') { console.log('gh version 2.65.0'); process.exit(0); }
if (args[0] === 'auth') { console.log('Logged in to github.com'); process.exit(0); }
const numArg = args.find(a => a.startsWith('number='));
const prNumber = numArg ? Number(numArg.slice(7)) : 5191;
const queryArg = args.find(a => a.startsWith('query=')) || '';
if (args[0] === 'api' && args[1] === 'graphql') {
  if (queryArg.includes('statusCheckRollup')) {
    console.log(JSON.stringify({ head, mergeable: 'MERGEABLE', mergeStateStatus: prNumber === 5191 ? 'BLOCKED' : 'CLEAN', contexts: prNumber === 5196 ? ${JSON.stringify(runningChecks)} : ${JSON.stringify(checks)} }));
    process.exit(0);
  }
  if (queryArg.includes('requiredStatusCheckContexts')) {
    console.log(JSON.stringify({ data: { repository: { pullRequest: { baseRef: { refUpdateRule: { requiredStatusCheckContexts: [] }, rules: { nodes: [] } } } } } }));
    process.exit(0);
  }
  if (queryArg.includes('nodes(ids:')) { console.log(JSON.stringify({ data: { nodes: [] } })); process.exit(0); }
  const cfg = byNumber[prNumber] || byNumber[5192];
  console.log(JSON.stringify({ data: { repository: { pullRequest: {
    url: 'https://github.com/hearsay-tools/squawk/pull/' + prNumber, number: prNumber, headRefOid: head, baseRefName: 'main',
    headRefName: 'feat/pr-' + prNumber, isCrossRepository: false, isDraft: false, state: 'OPEN', mergeable: 'MERGEABLE',
    mergeStateStatus: cfg.mergeStateStatus, mergedAt: null, mergeCommit: null, reviewDecision: cfg.reviewDecision,
    isInMergeQueue: cfg.isInMergeQueue, autoMergeRequest: null, timelineItems: { nodes: [] },
    reviewThreads: cfg.reviewThreads, reviews: { nodes: [] }, comments: { totalCount: 0, nodes: [] },
  } } } }));
  process.exit(0);
}
if (args[0] === 'api') { console.log(JSON.stringify({ total_count: 0, workflow_runs: [] })); process.exit(0); }
console.log(JSON.stringify({ url: 'https://github.com/hearsay-tools/squawk/pull/' + prNumber, number: prNumber, headRefOid: head, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', state: 'OPEN', mergedAt: null, mergeCommit: null }));
`
}

function makeFakeClaudeScript(): string {
  return `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.0 (Claude Code)'); process.exit(0); }
if (args[0] === 'auth') { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
const i = args.indexOf('--resume'), sid = i >= 0 && args[i + 1] ? args[i + 1] : 'e2e-session-running';
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: sid, model: 'claude-sonnet-4-5' }));
console.log(JSON.stringify({ type: 'assistant', session_id: sid, message: { id: 'msg-1', role: 'assistant', content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'README.md' } }] } }));
process.stdin.resume(); process.on('SIGTERM', () => process.exit(0));
`
}

function standingPrWait(opts: {
  watchId: string; prNumber: number; wakeOn: NonNullable<PrWaitEntry['wakeOn']>
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | 'NONE'
  unresolvedThreads?: number; answeredThreads?: number; isInMergeQueue?: boolean; mergeStateStatus?: string
}): PrWaitEntry {
  return {
    id: randomUUID(), kind: WAIT_KIND.pr, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
    generation: 'session-1', turnId: 'turn-1', timeoutSeconds: 1800, until: 'merge', wakeOnConflict: true,
    prUrl: `https://github.com/hearsay-tools/squawk/pull/${opts.prNumber}`, repository: 'hearsay-tools/squawk',
    prNumber: opts.prNumber, headSha: HEAD_SHA, registeredAt: ts(-300), deadline: ts(3_600), phase: WAIT_PHASE.open,
    watchId: opts.watchId, watchExpiresAt: ts(14_400), wakeOn: opts.wakeOn, lastObservedAt: ts(-10),
    lastObservationSummary: {
      state: 'OPEN', isDraft: false, headSha: HEAD_SHA, baseRefName: 'main',
      mergeStateStatus: opts.mergeStateStatus ?? 'CLEAN', reviewDecision: opts.reviewDecision,
      unresolvedThreads: opts.unresolvedThreads ?? 0, outdatedThreads: 0, answeredThreads: opts.answeredThreads ?? 0,
      isInMergeQueue: opts.isInMergeQueue ?? false, autoMergeEnabled: false,
      checks: { total: 4, passed: 4, failed: 0, pending: 0, skipped: 0, cancelled: 0 }, observedAt: ts(-10),
    },
  }
}

const baseRun = (id: string, title: string, extra: Partial<RunRecord>): Partial<RunRecord> & { id: string } => ({
  id, title, titleSummary: title, task: title, workflow: 'quick-task', runner: 'claude',
  status: RUN_STATUS.waiting, currentStepId: 'task', createdAt: ts(-300), tokensUsed: 0,
  steps: [{ id: 'task', name: 'Implement', kind: STEP_KIND.agent, status: STEP_STATUS.running, iterations: 1, tokensUsed: 0, sessionId: `sess-${id}` }],
  ...extra,
})

let root: string, binDir: string, server: ChildProcess, base: string, project: string, browser: AgentBrowser

/** The Overview wait list and its PR row. */
const WAIT_LIST = '[data-slot="open-waits"]'
const WAIT_ROW = `${WAIT_LIST} [data-slot="ci-wait-status"]`

function snap(name: string, selector: string, theme: 'dark' | 'light') {
  // Scroll the target into view before settleVisual so off-screen `content-visibility: auto`
  // items (for example when --sequence.shuffle runs withdraw first and adds a Needs you card
  // above Working on 360x640 mobile) are painted before checkVisibility runs.
  browser.evaluate(`(() => {
    document.documentElement.classList.toggle('light', ${theme === 'light'});
    document.querySelector(${JSON.stringify(selector)})?.scrollIntoView({ block: 'center', behavior: 'instant' });
  })()`)
  settleVisual(browser, selector, { theme, idle: true })
  browser.screenshot(join(artifacts, `${name}.png`))
}

const assertNoOverflow = (label: string, selectors: Record<string, string>) => {
  browser.recordLayout(label, { main: 'main', ...selectors })
  expect(waitForSettledSample(browser, `document.documentElement.scrollWidth > document.documentElement.clientWidth`)).toBe(false)
}

beforeAll(async () => {
  const deadline = Date.now() + 140_000
  root = mkdtempSync(join(tmpdir(), 'cezar-e2e-prwatch-'))
  binDir = mkdtempSync(join(tmpdir(), 'cezar-e2e-prwatch-bin-'))
  for (const [name, content] of [['gh', makeFakeGhScript()], ['claude', makeFakeClaudeScript()]] as const) {
    const file = join(binDir, name)
    writeFileSync(file, content, 'utf8')
    chmodSync(file, 0o755)
  }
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
      prNumber: 5191, pullRequestUrl: 'https://github.com/hearsay-tools/squawk/pull/5191',
      waits: [standingPrWait({ watchId: ids.watchFeedback, prNumber: 5191, wakeOn: ['feedback'], reviewDecision: 'CHANGES_REQUESTED', unresolvedThreads: 2, answeredThreads: 1, mergeStateStatus: 'BLOCKED' })],
    }),
    baseRun(ids.pendingFinishRun, 'Land standing PR watch cockpit view', {
      pinned: true,
      prNumber: 5192, pullRequestUrl: 'https://github.com/hearsay-tools/squawk/pull/5192',
      pendingFinish: { watchId: ids.watchPending, prKey: 'hearsay-tools/squawk#5192', acceptedAt: ts(-60), stepId: 'task' },
      waits: [standingPrWait({ watchId: ids.watchPending, prNumber: 5192, wakeOn: ['check_failed'], reviewDecision: 'APPROVED', isInMergeQueue: true })],
    }),
    baseRun(ids.withdrawLiveRun, 'Withdraw pending finish watch test run', {
      createdAt: ts(-600), prNumber: 5193, pullRequestUrl: 'https://github.com/hearsay-tools/squawk/pull/5193',
      pendingFinish: { watchId: ids.watchWithdraw, prKey: 'hearsay-tools/squawk#5193', acceptedAt: ts(-120), stepId: 'task' },
      waits: [standingPrWait({ watchId: ids.watchWithdraw, prNumber: 5193, wakeOn: ['check_failed'], reviewDecision: 'APPROVED', isInMergeQueue: true })],
    }),
    baseRun(ids.runningWatchRun, 'Follow up while watching PR 5194', {
      pinned: true,
      prNumber: 5194, pullRequestUrl: 'https://github.com/hearsay-tools/squawk/pull/5194',
      waits: [standingPrWait({ watchId: ids.watchRunning, prNumber: 5194, wakeOn: ['feedback', 'check_failed'], reviewDecision: 'REVIEW_REQUIRED', mergeStateStatus: 'BLOCKED' })],
    }),
    baseRun(ids.greenWatchRun, 'Watch a green pull request nobody queued', {
      pinned: true,
      prNumber: 5195, pullRequestUrl: 'https://github.com/hearsay-tools/squawk/pull/5195',
      waits: [standingPrWait({ watchId: ids.watchGreen, prNumber: 5195, wakeOn: ['check_failed', 'feedback', 'conflict'], reviewDecision: 'APPROVED' })],
    }),
    baseRun(ids.pendingChecksRun, 'Watch a pull request whose check still runs', {
      prNumber: 5196, pullRequestUrl: 'https://github.com/hearsay-tools/squawk/pull/5196',
      waits: [standingPrWait({ watchId: ids.watchPendingChecks, prNumber: 5196, wakeOn: ['check_failed', 'feedback', 'conflict'], reviewDecision: 'APPROVED' })],
    }),
    baseRun(ids.needsReviewRun, 'Review finished PR watch migration', {
      status: RUN_STATUS.review, finishedAt: ts(-45),
      steps: [{ id: 'task', name: 'Implement', kind: STEP_KIND.agent, status: STEP_STATUS.done, iterations: 1, tokensUsed: 0 }],
    }),
    baseRun(ids.needsYouRun, 'Confirm deployment window with owner', {
      waits: [{ id: randomUUID(), kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA['ask-line'], registeredAt: ts(-90), phase: WAIT_PHASE.open, turnId: 'turn-1', questions: [{ header: 'Deploy', question: 'Proceed with production rollout now?' }] }],
    }),
  ])

  const baseEnv = fixtureServeEnv(root)
  const env = { ...baseEnv, HSQ_DRY_RUN: '0', HSQ_HOME: baseEnv.HSQ_HOME, PATH: `${binDir}:${baseEnv.PATH ?? ''}` }
  server = spawnFixtureServer([squawkCli, 'serve', '--repo', root, '--port', '0', '--no-open'], { env, stdio: 'ignore' }, { deadline })
  base = await waitForFixtureServer(server)
  project = await bootProjectId(base)

  // Resume `runningWatchRun` via Continue so fake `claude` holds a live running turn while the
  // standing PR watch on PR 5194 remains armed.
  const continueRes = await fetch(`${base}/api/v1/p/${encodeURIComponent(project)}/runs/${ids.runningWatchRun}/continue`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'Inspect review comments while watch stays armed.' }),
  })
  expect(continueRes.ok, `continue failed (${continueRes.status}): ${continueRes.ok ? '' : await continueRes.text()}`).toBe(true)
  await pollFor(async (signal) => {
    const res = await fetch(`${base}/api/v1/p/${encodeURIComponent(project)}/runs/${ids.runningWatchRun}`, { signal })
    return res.ok && ((await res.json()) as { status: string }).status === 'running' ? true : undefined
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
    browser.goto(`${base}/p/${encodeURIComponent(project)}/working`)
    const summary = waitForSettledSample(browser, `(() => {
      const outside = document.querySelector('[data-slot="activity-outside"]');
      const working = document.querySelector('[data-slot="activity-working"]');
      const attention = document.querySelector('[data-slot="activity-attention"]');
      const fb = outside?.querySelector('[data-activity-row="${ids.feedbackRun}"]');
      const pf = outside?.querySelector('[data-activity-row="${ids.pendingFinishRun}"]');
      const rt = working?.querySelector('[data-activity-row="${ids.runningWatchRun}"]');
      if (!outside || !working || !fb || !pf || !rt) return null;
      return {
        fbRung: fb.getAttribute('data-rung'), fbVerb: fb.querySelector('[data-slot="activity-verb"]')?.textContent?.trim(),
        fbMain: fb.querySelector('[data-slot="activity-main"]')?.textContent?.trim(),
        fbFacts: fb.querySelector('[data-slot="activity-watch-facts"]')?.textContent?.trim(),
        pfPending: pf.getAttribute('data-pending-finish'), pfVerb: pf.querySelector('[data-slot="activity-verb"]')?.textContent?.trim(),
        pfMain: pf.querySelector('[data-slot="activity-main"]')?.textContent?.trim(),
        pfPill: pf.querySelector('[data-slot="pending-finish-pill"]')?.textContent?.trim(),
        pfFacts: pf.querySelector('[data-slot="activity-watch-facts"]')?.textContent?.trim(),
        runningPill: rt.querySelector('[data-slot="watching-pr-pill"]')?.textContent?.trim(),
        hasQueue: attention !== null,
      };
    })()`) as Record<string, string | boolean>

    expect(summary).toMatchObject({ fbRung: 'waiting-for-feedback', fbVerb: 'Waiting for feedback', pfPending: 'true', pfVerb: 'Waiting for merge', pfPill: 'Will finish on merge', runningPill: 'Watching PR #5194', hasQueue: false })
    expect(String(summary.fbMain)).toContain('PR #5191')
    expect(String(summary.fbFacts)).toContain('Changes requested')
    expect(String(summary.fbFacts)).toContain('2 unresolved')
    expect(String(summary.pfMain)).toContain('PR #5192')
    expect(String(summary.pfFacts)).toContain('In merge queue')
    expect(String(summary.pfFacts)).toContain('Approved')

    for (const theme of ['dark', 'light'] as const) {
      snap(`activity-desktop-${theme}`, '[data-slot="activity-outside"]', theme)
      assertNoOverflow(`activity-desktop-${theme}`, { outside: '[data-slot="activity-outside"]', working: '[data-slot="activity-working"]' })
      expect((browser.evaluate(contrastSampleExpression(`[data-activity-row="${ids.feedbackRun}"] [data-slot="activity-watch-facts"]`)) as ContrastSample).ratio).toBeGreaterThanOrEqual(4.5)
      expect((browser.evaluate(contrastSampleExpression(`[data-activity-row="${ids.runningWatchRun}"] [data-slot="watching-pr-pill"]`)) as ContrastSample).ratio).toBeGreaterThanOrEqual(4.5)
    }
    browser.setViewport(360, 640)
    for (const theme of ['dark', 'light'] as const) { snap(`activity-mobile-${theme}`, '[data-slot="activity-outside"]', theme); assertNoOverflow(`activity-mobile-${theme}`, { outside: '[data-slot="activity-outside"]', working: '[data-slot="activity-working"]' }) }
  })

  it('shows Waiting for feedback, Will finish on merge, Watching PR pill, and distinct Needs review / Needs you states in Working table and the task list', () => {
    browser.setViewport(1440, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${ids.feedbackRun}`)
    const listRows = waitForSettledSample(browser, `(() => {
      const side = (id) => document.querySelector('${TASK_LIST} [data-slot="task-row"][data-run-id="' + id + '"]');
      const pfSide = side('${ids.pendingFinishRun}'), rwSide = side('${ids.runningWatchRun}'), nrSide = side('${ids.needsReviewRun}'), nySide = side('${ids.needsYouRun}');
      if (!pfSide || !rwSide || !nrSide || !nySide) return null;
      return {
        pfSideText: pfSide.textContent,
        rwSideText: rwSide.textContent,
        nrRung: nrSide.querySelector('[data-slot="task-row-dot"]')?.getAttribute('data-rung'),
        nyRung: nySide.querySelector('[data-slot="task-row-dot"]')?.getAttribute('data-rung'),
      };
    })()`) as Record<string, string>
    expect(listRows).toMatchObject({ nrRung: 'needs-review', nyRung: 'needs-you' })
    expect(String(listRows.pfSideText)).toContain('Will finish on merge')
    expect(String(listRows.rwSideText)).toContain('Watching PR #5194')

    browser.goto(`${base}/working?group=status`)
    const rows = waitForSettledSample(browser, `(() => {
      const row = (id) => document.querySelector('[data-task-row="true"][data-run-id="' + id + '"]');
      const fb = row('${ids.feedbackRun}'), pf = row('${ids.pendingFinishRun}'), rw = row('${ids.runningWatchRun}');
      if (!fb || !pf || !rw) return null;
      return {
        fbText: fb.textContent, fbTone: fb.querySelector('[data-slot="status-dot"]')?.getAttribute('data-tone'),
        fbHasPillSlot: Boolean(fb.querySelector('[data-slot="pill"]')),
        pfPill: pf.querySelector('[data-slot="pill"][data-pending-finish="true"]')?.textContent?.trim(),
        rwPill: rw.querySelector('[data-slot="watching-pr-pill"]')?.textContent?.trim(),
      };
    })()`) as Record<string, string | boolean>

    expect(rows).toMatchObject({ fbTone: 'running', fbHasPillSlot: true, pfPill: 'Will finish on merge', rwPill: 'Watching PR #5194' })
    expect(String(rows.fbText)).toContain('Waiting for feedback')

    for (const theme of ['dark', 'light'] as const) { snap(`tasks-desktop-${theme}`, `[data-task-row="true"][data-run-id="${ids.pendingFinishRun}"]`, theme); assertNoOverflow(`tasks-desktop-${theme}`, { row: `[data-task-row="true"][data-run-id="${ids.pendingFinishRun}"]` }) }
    browser.setViewport(360, 640)
    const mobilePendingFinishRow = `[data-task-table="true"][data-density="card"] [data-task-row="true"][data-run-id="${ids.pendingFinishRun}"]`
    browser.waitForFunction(`Boolean(document.querySelector(${JSON.stringify(mobilePendingFinishRow)}))`)
    for (const theme of ['dark', 'light'] as const) {
      snap(`tasks-mobile-${theme}`, mobilePendingFinishRow, theme)
      assertNoOverflow(`tasks-mobile-${theme}`, { row: mobilePendingFinishRow })
    }
  })

  it('renders the Pending Finish row, its facts and its Stop watching PR menu in the Overview wait list, AA contrast, and a >= 44px mobile target', () => {
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${ids.pendingFinishRun}/overview`)
    browser.waitForFunction(`Boolean(document.querySelector(${JSON.stringify(WAIT_ROW)}))`)
    const row = waitForSettledSample(browser, `(() => {
      const el = document.querySelector(${JSON.stringify(WAIT_ROW)});
      return el ? {
        text: el.querySelector('[data-slot="activity-wait-detail"]') ? el.textContent : null,
        facts: el.querySelector('[data-slot="activity-wait-detail"]')?.textContent?.trim(),
        link: el.querySelector('a')?.textContent?.trim(),
        buttonText: el.querySelector('[data-action="wait-actions"]')?.getAttribute('aria-label'),
      } : null;
    })()`) as Record<string, string>

    expect(row.text).toContain('Waiting for merge · Will finish on merge')
    expect(row).toMatchObject({ link: 'hearsay-tools/squawk#5192', buttonText: 'Actions for hearsay-tools/squawk#5192' })
    expect(row.facts).toContain('In merge queue')
    expect(row.facts).toContain('Approved')
    for (const theme of ['dark', 'light'] as const) {
      snap(`overview-pending-finish-desktop-${theme}`, WAIT_LIST, theme)
      assertNoOverflow(`overview-pending-finish-desktop-${theme}`, { list: WAIT_LIST, withdraw: '[data-action="wait-actions"]' })
      expect((browser.evaluate(contrastSampleExpression(`${WAIT_ROW} [data-slot="activity-wait-detail"]`)) as ContrastSample).ratio).toBeGreaterThanOrEqual(4.5)
      expect((browser.evaluate(contrastSampleExpression('[data-action="wait-actions"]')) as ContrastSample).ratio).toBeGreaterThanOrEqual(4.5)
    }
    browser.setViewport(360, 640)
    for (const theme of ['dark', 'light'] as const) {
      snap(`overview-pending-finish-mobile-${theme}`, WAIT_LIST, theme)
      assertNoOverflow(`overview-pending-finish-mobile-${theme}`, { list: WAIT_LIST, withdraw: '[data-action="wait-actions"]' })
      browser.recordLayout(`withdraw-target-mobile-${theme}`, { list: WAIT_LIST, withdraw: '[data-action="wait-actions"]' })
      const btn = waitForSettledSample(browser, `(() => { const r = document.querySelector('[data-action="wait-actions"]')?.getBoundingClientRect(); return r ? { w: r.width, h: r.height } : null; })()`) as { w: number; h: number }
      expect(btn.h).toBeGreaterThanOrEqual(44)
      expect(btn.w).toBeGreaterThanOrEqual(44)
    }

    // Running task with armed standing watch shows quiet Watching PR 5194 pill on desktop and mobile.
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${ids.runningWatchRun}`)
    expect(waitForSettledSample(browser, `document.querySelector('[data-slot="run-header"] [data-slot="watching-pr-pill"]')?.textContent?.trim() ?? null`)).toBe('Watching PR #5194')
    for (const theme of ['dark', 'light'] as const) { snap(`thread-running-watch-desktop-${theme}`, '[data-slot="run-header"] [data-slot="watching-pr-pill"]', theme); assertNoOverflow(`thread-running-watch-desktop-${theme}`, { header: '[data-slot="run-header"]', pill: '[data-slot="watching-pr-pill"]' }) }
    browser.setViewport(360, 640)
    expect(waitForSettledSample(browser, `document.querySelector('[data-slot="watching-pr-pill"]')?.textContent?.trim() ?? null`)).toBe('Watching PR #5194')
    for (const theme of ['dark', 'light'] as const) { snap(`thread-running-watch-mobile-${theme}`, '[data-slot="watching-pr-pill"]', theme); assertNoOverflow(`thread-running-watch-mobile-${theme}`, { header: '[data-slot="run-header"]', pill: '[data-slot="watching-pr-pill"]' }) }
  })

  // hearsay-tools/squawk#5288: the label reads the observation the live watcher stores. PR 5195 is green
  // and nobody queued it; PR 5196 keeps a check running, so the seeded green summary turns to CI.
  it('labels a watch from its observed pull request: Watching PR on a green unqueued one, Waiting for CI while a check runs', () => {
    browser.setViewport(1440, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${ids.feedbackRun}`)
    const greenSide = waitForSettledSample(browser, `document.querySelector('${listRow(ids.greenWatchRun)}')?.textContent ?? null`) as string
    expect(greenSide).toContain('Watching PR #5195')

    browser.goto(`${base}/working?group=status`)
    const rows = waitForSettledSample(browser, `(() => {
      const row = (id) => document.querySelector('[data-task-row="true"][data-run-id="' + id + '"]');
      const green = row('${ids.greenWatchRun}'), pending = row('${ids.pendingChecksRun}');
      if (!green || !pending || !pending.textContent.includes('Waiting for CI')) return null;
      return { green: green.textContent, pending: pending.textContent };
    })()`) as Record<string, string>
    expect(rows.green).toContain('Watching PR #5195')
    expect(rows.green).not.toContain('Waiting for feedback')
    expect(rows.pending).toContain('Waiting for CI')
    for (const theme of ['dark', 'light'] as const) snap(`tasks-watching-pr-${theme}`, `[data-task-row="true"][data-run-id="${ids.greenWatchRun}"]`, theme)

    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${ids.greenWatchRun}/overview`)
    browser.waitForFunction(`Boolean(document.querySelector(${JSON.stringify(WAIT_ROW)}))`)
    expect(waitForSettledSample(browser, `document.querySelector(${JSON.stringify(WAIT_ROW)})?.textContent ?? null`)).toContain('Watching PR #5195')
    expect(browser.text(`${WAIT_ROW} a`)).toBe('hearsay-tools/squawk#5195')
    for (const theme of ['dark', 'light'] as const) {
      snap(`overview-watching-pr-desktop-${theme}`, WAIT_LIST, theme)
      assertNoOverflow(`overview-watching-pr-desktop-${theme}`, { list: WAIT_LIST })
    }
  })

  it('stops a Pending Finish standing watch from its row menu, updates live without reload, and rejects the repeated action with 409', async () => {
    const runUrl = `${base}/api/v1/p/${encodeURIComponent(project)}/runs/${ids.withdrawLiveRun}`
    const watched = ((await (await fetch(runUrl)).json()) as { waits: Array<{ id: string; watchId?: string }> }).waits.find(wait => wait.watchId === ids.watchWithdraw)
    expect(watched).toBeDefined()
    browser.setViewport(1280, 800)
    browser.goto(`${base}/p/${encodeURIComponent(project)}/tasks/${ids.withdrawLiveRun}/overview`)
    browser.waitForFunction(`Boolean(document.querySelector('[data-action="wait-actions"]'))`)
    browser.click('[data-action="wait-actions"]')
    const item = '[data-action="wait-row-action"][data-action-id="stop-watching"]'
    expect(waitForSettledSample(browser, `document.querySelector(${JSON.stringify(item)})?.getAttribute('data-row-id') ?? null`)).toBe(watched!.id)
    browser.click(item)
    expect(waitForSettledSample(browser, `(() => {
      const list = document.querySelector(${JSON.stringify(WAIT_LIST)});
      const open = document.querySelector('[data-action="wait-actions"]') || /Waiting on/.test(list?.textContent ?? '');
      const status = document.querySelector('[data-slot="run-activity-status"]')?.textContent?.trim() ?? '';
      return !open && status === 'Needs you' ? { openRowGone: true, status } : null;
    })()`)).toEqual({ openRowGone: true, status: 'Needs you' })

    const repeatRes = await fetch(`${runUrl}/waits/${watched!.id}/actions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rowId: watched!.id, actionId: 'stop-watching' }),
    })
    expect(repeatRes.status).toBe(409)
    expect(((await repeatRes.json()) as { code?: string }).code).toBe('wait_already_ended')
  })
})
