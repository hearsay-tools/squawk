// real-clock: relative timestamps for screenshots only. No assertion depends on the clock.
import { randomUUID } from 'node:crypto'
import type { PullRequestBrief, SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import type { GithubPrFacts } from '@open-mercato/cezar-api-client/contract/github'
import { reviewThreadFieldId, type CardThreadsResponse, type ReviewThreadsCardInput } from '@open-mercato/cezar-api-client/contract/review-threads'
import { toRunSummary, type ApiRun } from '@open-mercato/cezar-api-client/contract/runs'
import { makeRunRecord, RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { makeCardWait, makeHumanWait, makeSubagentWait, makeWorkerWait, WAIT_PHASE } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'

export const ids = {
  permission: randomUUID(), question: randomUUID(), reply: randomUUID(), review: randomUUID(), release: randomUUID(),
  target: randomUUID(), merge: randomUUID(), manual: randomUUID(), threads: randomUUID(),
}
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
const questions = [{ header: 'Region', question: 'Where should the rollout start?', options: [{ label: 'Dublin' }, { label: 'Sydney' }] }]
const context = 'The canary passed in both regions. **Dublin** has more spare capacity.'
const permission = {
  type: 'permission.requested', requestId: 'native-17', title: 'Read the staging deployment log?',
  details: 'tail -n 50 staging.log', options: [
    { id: 'grant-17', label: 'Allow once', kind: 'allow_once' },
    { id: 'deny-17', label: 'Decline', kind: 'reject_once' },
  ],
}

function task(id: string, title: string, minutes: number, extra: Partial<ApiRun>): ApiRun {
  return {
    ...makeRunRecord({ id, squawkCode: String(7000 + minutes * 11), title, titleSummary: title, task: title, createdAt: ago(minutes), runner: 'claude',
      status: RUN_STATUS.waiting, currentStepId: 'task', steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent,
        status: STEP_STATUS.running, iterations: 1, tokensUsed: 1320, sessionId: `session-${id}` }] }),
    finishBlocked: null, ...extra,
  }
}

function card(id: string, kind: string, title: string, extra: Partial<SupervisorCard>): SupervisorCard {
  return { id, kind, title, blocking: false, authority: 'supervisor', notify: 'while-open', phase: WAIT_PHASE.open,
    payload: {}, createdByRunId: ids.release, createdAt: ago(5), updatedAt: ago(5), ...extra }
}

const pr = { owner: 'example', repo: 'billing', number: 87 }
const head = '4f2a9c71d3b8e6050a1c7d92e8b3f4615c0d7a28'
const brief: PullRequestBrief = {
  summary: 'Invoice exports keep the currency of each invoice.',
  verified: [
    { how: 'Exported 40 invoices in 3 currencies and compared the totals' },
    { how: 'Unit tests for the CSV writer', href: 'https://example.com/ci/87' },
  ],
  risk: { level: 'low', why: 'Only the CSV writer changes.' },
  followUps: ['The PDF export still shows one currency: example/billing#91'],
}
const facts: GithubPrFacts = {
  number: pr.number,
  head: { available: true, sha: head },
  checks: {
    available: true,
    required: { passing: 11, failing: 0, pending: 0, skipped: 0 },
    optional: { passing: 3, failing: 1, pending: 0, skipped: 2 },
    failing: [{ name: 'visual-diff', required: false, url: 'https://example.com/ci/visual' }],
  },
  size: {
    available: true, files: 14, additions: 386, deletions: 52,
    areas: [{ path: 'packages/export', lines: 301 }, { path: 'packages/web', lines: 96 }, { path: 'docs', lines: 41 }],
  },
  reviews: { available: true, approvedBy: ['reviewer-one'], changesRequestedBy: [] },
  threads: { available: true, total: 6, read: 6, unresolved: 0 },
}

/** With `decide`, the merge card's brief asks the owner for a judgement. */
function tasks(decide?: string[]) {
  const mergeBrief = decide ? { ...brief, decide } : brief
  const waitId = randomUUID()
  const target = card(ids.target, 'question', 'Choose the first rollout region', {
    createdByRunId: ids.question, blocking: true, context, waitId, payload: { questions, askSeq: 4, askRequestId: 'region' },
  })
  const merge = card(ids.merge, 'merge_pr', 'Merge the billing export fix', {
    authority: 'operator', pr, payload: { prNumber: pr.number, expectedHeadSha: head, requirePassingChecks: false, brief: mergeBrief },
    context: 'All checks passed. The export now preserves the invoice currency.',
  })
  const manual = card(ids.manual, 'manual', 'Check the first invoice export', {
    context: 'Compare the CSV total with the invoice total.', payload: { url: 'https://example.com/invoices', linkLabel: 'Invoices' },
  })
  return [
    task(ids.permission, 'Investigate the staging timeout', 12, { hasPendingPermission: true }),
    task(ids.question, 'Roll out the new checkout', 25, {
      cards: [target], cardUis: { [target.id]: { view: { id: 'question' }, fields: [], submitLabel: 'Answer' } },
      waits: [makeCardWait({ id: waitId, registeredAt: ago(5), turnId: 'turn-1', cardIds: [target.id] })],
    }),
    task(ids.release, 'Release billing exports', 35, {
      status: RUN_STATUS.running, cards: [merge, manual], cardUis: {
        [merge.id]: {
          view: { id: 'pull-request', props: { pr, expectedHeadSha: head, brief: mergeBrief } },
          fields: [
            { id: 'method', type: 'single_select', label: 'Merge method', options: [{ value: 'default', label: 'Repository default' }, { value: 'squash', label: 'Squash' }], defaultValue: 'default' },
            { id: 'requirePassingChecks', type: 'toggle', label: 'Require passing checks', description: 'The agent proposed off. Branch rules still apply.', defaultValue: false },
            { id: 'markReady', type: 'toggle', label: 'Mark draft ready', description: 'Promote a draft before the merge', defaultValue: true },
            { id: 'prUrl', type: 'text', label: 'PR URL', defaultValue: `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`, required: true, advanced: true },
            { id: 'expectedHeadSha', type: 'text', label: 'Expected head SHA', defaultValue: head, advanced: true },
          ],
          submitLabel: 'Merge', advancedLabel: 'Merge target',
        },
        [manual.id]: { fields: [], view: { id: 'checklist' }, submitLabel: 'Done' },
      },
    }),
    task(ids.reply, 'Update the support playbook', 8, {
      waits: [makeHumanWait({ registeredAt: ago(4), askSeq: 4, turnId: 'turn-1' })],
    }),
    task(ids.review, 'Review retry limits', 16, { status: RUN_STATUS.review, finishedAt: ago(4) }),
  ]
}

const reviewThreads: ReviewThreadsCardInput = {
  pr, expectedHeadSha: head, threads: [
    { threadId: 'PRRT_totals', recommendation: 'resolve', fixCommit: head, proposedReply: 'Fixed. The totals row now has one line for each currency.' },
    { threadId: 'PRRT_rounding', recommendation: 'return' },
  ],
}
const discussion = `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}#discussion_r`
const threadsRead: CardThreadsResponse = {
  available: true, viewerLogin: 'alex', url: `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.number}`, state: 'open', headSha: head,
  sync: { status: 'fresh', syncedAt: ago(1) },
  threads: [
    { state: 'read', viewerCanResolve: true, threadId: 'PRRT_totals', isResolved: false, isOutdated: true, path: 'packages/export/csv-totals.ts', line: 48, commentCount: 2, comments: [
      { id: 'C1', url: `${discussion}1`, author: 'reviewer-one', createdAt: ago(40), cut: false, text: '**The totals row adds two currencies.**\n\nA list with EUR and USD gets one sum. Give each currency its own line.' },
      { id: 'C2', url: `${discussion}2`, author: 'reviewer-two', createdAt: ago(30), cut: false, text: 'I see the same in `monthlyTotals()`.' },
    ] },
    { state: 'read', viewerCanResolve: true, threadId: 'PRRT_rounding', isResolved: false, isOutdated: false, path: 'packages/export/round.ts', line: 12, commentCount: 1, comments: [
      { id: 'C3', url: `${discussion}3`, author: 'reviewer-one', createdAt: ago(35), cut: false, text: 'JPY has no decimals. This prints `1200.00`.' },
    ] },
  ],
}

function threadsTask(): ApiRun {
  const threads = card(ids.threads, 'review_threads', 'Two findings on the billing export', { authority: 'operator', notify: 'always', pr, payload: reviewThreads })
  return task(ids.release, 'Release billing exports', 35, { cards: [threads], cardUis: { [threads.id]: {
    view: { id: 'review-threads', props: reviewThreads }, submitLabel: 'Send 2 choices', tabLabel: 'Review threads',
    fields: reviewThreads.threads.flatMap(({ threadId, proposedReply }) => [
      { id: reviewThreadFieldId('choice', threadId), type: 'single_select' as const, label: threadId, required: true,
        options: ['resolve', 'return', 'leave'].map((value) => ({ value, label: value })) },
      { id: reviewThreadFieldId('note', threadId), type: 'text' as const, label: 'Note', multiline: true },
      { id: reviewThreadFieldId('reply', threadId), type: 'text' as const, label: 'Reply', defaultValue: proposedReply ?? '', multiline: true, advanced: true },
      { id: reviewThreadFieldId('actor', threadId), type: 'text' as const, label: 'Account', advanced: true },
      { id: reviewThreadFieldId('seen', threadId), type: 'text' as const, label: 'Seen', required: true, advanced: true },
    ]),
  } } })
}

function history(run: ApiRun) {
  const lines = [
    { type: 'step-start', name: 'Do the task', kind: STEP_KIND.agent, iteration: 1 },
    { type: 'session.started', sessionId: `session-${run.id}`, backend: 'claude' },
    { type: 'turn.started', turnId: 'turn-1' },
    ...(run.id === ids.permission ? [permission] : []),
    ...(run.id === ids.question ? [{ type: 'ask.requested', requestId: 'region', questions, context }] : []),
  ]
  return lines.map((line, i) => ({ ...line, seq: i + 1, ts: ago(6), stepId: 'task', runId: run.id }))
}

/**
 * The page-side function that maps a request path to its path inside the boot project, or null.
 * The cockpit mounts the boot project unscoped (`ProjectScopeRoute` in `src/routes.tsx`), so the
 * page's own reads go to `/api/v1/...`, while reads addressed by project id (the sidebar, each
 * decision row) go to `/api/v1/p/<id>/...`. Both fill the same query cache entry. A fixture that
 * answers one spelling lets the real server's answer to the other replace its rows mid-test.
 */
function bootProjectPath(bootProject: string) {
  return `(path => {
    const scoped = ${JSON.stringify(`/api/v1/p/${bootProject}/`)};
    if (path.startsWith(scoped)) return path.slice(scoped.length - 1);
    if (path.startsWith('/api/v1/p/') || path.startsWith('/api/v1/workspace/')) return null;
    return path.startsWith('/api/v1/') ? path.slice('/api/v1'.length) : null;
  })`
}

/** Serve Activity alongside the summary stream. Either can see a new run first. */
function activityRead(projectId: string, records: ApiRun[]) {
  const tasks = records.filter(run => run.delegation?.role !== 'worker').map((run, i) => ({
    runId: run.id, title: run.title, status: run.status, rung: 'running', workers: [], rate: Array(30).fill(0),
    stage: run.status === RUN_STATUS.queued ? undefined : ['plan', 'build', 'verify', 'deliver'][i % 4],
    lastOutputAt: run.status === RUN_STATUS.queued ? undefined : ago(i % 5),
  }))
  const project = { projectId, name: 'Test', loaded: true, inReview: 0, tasks, requests: [], closed: [] }
  return `if (path === '/api/v1/workspace/activity') return Response.json({ generatedAt: new Date().toISOString(), projects: [${JSON.stringify(project)}] });`
}

/** Each navigation gets a fresh copy. Only the boot project can read or settle a fixture task. */
export function needsYouApi(bootProject: string, mode: 'settle' | 'capture' | 'partial' | 'decide' | 'threads' | 'wide' | 'fields') {
  const decide = mode === 'decide' ? ['Old exports stay as they are. Is that acceptable?'] : undefined
  const records = mode === 'threads' ? [threadsTask()] : tasks(decide).slice(0, { capture: 3, partial: 0, settle: 5, decide: 3, wide: 2, fields: 0 }[mode])
  if (mode === 'fields') {
    const publish = card(randomUUID(), 'release-notes', 'Publish release notes', { authority: 'operator' })
    records.push(task(ids.release, 'Release billing exports', 35, { cards: [publish], cardUis: {
      [publish.id]: { submitLabel: 'Publish', fields: [
        { id: 'revision', type: 'text', label: 'Revision' },
        { id: 'region', type: 'single_select', label: 'Region', options: [{ value: 'eu', label: 'Dublin' }, { value: 'au', label: 'Sydney' }] },
        { id: 'draft', type: 'toggle', label: 'Save as draft' },
      ] },
    } }))
  }
  if (mode === 'capture') records.push(radarTaskRecord(1))
  if (mode === 'wide') records.push({ ...threadsTask(), status: RUN_STATUS.running })
  const rows = records.map(run => ({ run, summary: toRunSummary(run), events: history(run) }))
  return `(() => {
    const rows = ${JSON.stringify(rows)};
    const projectPath = ${bootProjectPath(bootProject)};
    const nativeFetch = window.fetch.bind(window);
    window.writes = [];
    window.fetch = async (input, init = {}) => {
      const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
      ${activityRead(bootProject, records)}
      if (${mode === 'wide'} && path === '/api/v1/projects') {
        const body = await (await nativeFetch(input, init)).json();
        const project = body.projects.find(p => p.id === ${JSON.stringify(bootProject)});
        project.name = 'Billing exports and international subscriptions — Europe';
        body.projects.push({ ...project, id: 'billing-asia', name: 'Billing exports and international subscriptions — Asia' });
        return Response.json(body);
      }
      const local = projectPath(path);
      if (local === '/run-summaries') return Response.json(rows.map(row => row.summary));
      if (path === '/api/v1/workspace/runs-index') return Response.json({
        runs: rows.map(row => ({ ...row.summary, projectId: ${mode === 'wide'} && row.run.id === '${ids.question}' ? 'billing-asia' : ${JSON.stringify(bootProject)} })),
        unread: ${JSON.stringify(mode === 'partial' ? [bootProject] : [])}, referenceStatuses: {},
        generation: 'fixture', eventSeq: 0, perProjectLimit: 20, truncated: [],
      });
      if (local === '/github/prs/${pr.number}/facts') return Response.json({ available: true, facts: ${JSON.stringify(facts)} });
      if (!local?.startsWith('/runs/')) return nativeFetch(input, init);
      const [id, ...parts] = local.slice('/runs/'.length).split('/');
      const row = rows.find(row => row.run.id === id);
      if (!row) return nativeFetch(input, init);
      const { run, summary, events } = row;
      const action = parts.join('/');
      if (init.method !== 'POST') {
        if (!action) return Response.json(run);
        if (action === 'cards/${ids.threads}/threads') return Response.json(${JSON.stringify(threadsRead)});
        if (action === 'history-context') return Response.json({ contextEvents: events, asOfSeq: events.length });
        if (action === 'history') return Response.json({ events, asOfSeq: events.length, itemCount: events.length, liveCursor: 'latest', hasOlder: false });
        if (action === 'diff') return new Response('diff --git a/retry.ts b/retry.ts\\n--- a/retry.ts\\n+++ b/retry.ts\\n@@ -1 +1 @@\\n-const retries = 1\\n+const retries = 3\\n');
        return nativeFetch(input, init);
      }
      window.writes.push({ path, body: init.body ? JSON.parse(init.body) : null });
      const card = run.cards?.find(card => action === 'cards/' + card.id + '/submit');
      if (!card && !['permissions', 'messages', 'finish'].includes(action)) return new Response(null, { status: 404 });
      run.status = summary.status = action === 'finish' ? 'done' : 'running';
      run.hasPendingPermission = summary.hasPendingPermission = false;
      run.waits = [];
      delete summary.waitingOn;
      delete summary.statePreview;
      if (!card) return Response.json(action === 'finish' ? { finished: true } : { delivered: true });
      card.phase = 'submitted';
      summary.openCards = summary.openCards.filter(item => item.id !== card.id);
      return Response.json({ submitted: true, card, resumed: false });
    };
  })()`
}

export interface RadarFixtureOptions {
  runningCount: number
  workspaceMax: number
  projectMax?: number
  includeWorker?: boolean
  /** Root tasks waiting on a worker or a subagent: they hold on the radar's outer orbit. */
  waitingCount?: number
  /** Root tasks waiting in the queue: they hold on the radar's outer orbit. */
  queuedCount?: number
  failed?: boolean
  configError?: boolean
  live?: boolean
}

export function radarTaskRecord(index: number, extra: Partial<ApiRun> = {}): ApiRun {
  const code = String(800 + index).padStart(4, '0')
  const title = `Radar task ${code}`
  const created = ago(60 - index)
  return {
    ...makeRunRecord({
      id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
      squawkCode: code,
      title,
      titleSummary: title,
      task: title,
      createdAt: created,
      startedAt: created,
      runner: 'claude',
      status: RUN_STATUS.running,
      currentStepId: 'task',
      steps: [{ id: 'task', name: 'Work', kind: STEP_KIND.agent, status: STEP_STATUS.running, iterations: 1, tokensUsed: 640, sessionId: `session-radar-${index}` }],
    }),
    finishBlocked: null,
    ...extra,
  }
}

export function radarApi(bootProject: string, options: RadarFixtureOptions) {
  const records: ApiRun[] = Array.from({ length: options.runningCount }, (_, i) => radarTaskRecord(i + 1))
  if (options.failed) records.push(radarTaskRecord(80, { status: RUN_STATUS.failed, finishedAt: ago(5) }))
  if (options.includeWorker && records[0]) {
    records.push(radarTaskRecord(90, {
      squawkCode: '0801.1',
      title: 'Owned helper worker',
      titleSummary: 'Owned helper worker',
      delegation: {
        role: 'worker',
        parentRunId: records[0].id,
        permissions: [],
        workspace: {
          ownerRunId: records[0].id,
          resourceId: 'ws-1',
          kind: 'shared',
          path: '/tmp/fixture',
          hostRunId: records[0].id,
          baselineSha: '0000000000000000000000000000000000000000',
        },
      },
    }))
  }
  for (let i = 0; i < (options.waitingCount ?? 0); i += 1) {
    records.push(radarTaskRecord(20 + i, {
      status: RUN_STATUS.waiting,
      waits: [i % 2 === 0 ? makeWorkerWait({ registeredAt: ago(5) }) : makeSubagentWait({ registeredAt: ago(5) })],
    }))
  }
  for (let i = 0; i < (options.queuedCount ?? 0); i += 1) {
    records.push(radarTaskRecord(40 + i, { status: RUN_STATUS.queued }))
  }
  const rows = records.map(run => ({ run, summary: toRunSummary(run), events: history(run) }))
  return `(() => {
    const rows = ${JSON.stringify(rows)};
    const projectId = ${JSON.stringify(bootProject)};
    const projectPath = ${bootProjectPath(bootProject)};
    const workspaceMax = ${JSON.stringify(options.workspaceMax)};
    const hasProjectMax = ${JSON.stringify(options.projectMax !== undefined)};
    const projectMax = ${JSON.stringify(options.projectMax ?? null)};
    const configError = ${JSON.stringify(Boolean(options.configError))};
    const enableLive = ${JSON.stringify(Boolean(options.live))};
    const nativeFetch = window.fetch.bind(window);
    if (enableLive) {
      const NativeEventSource = window.EventSource;
      const listeners = new Map();
      let seq = 0;
      class FixtureEventSource extends EventTarget {
        constructor(url, init) {
          super();
          this.url = String(url);
          this.withCredentials = Boolean(init && init.withCredentials);
          this.readyState = 1;
          this.onopen = null;
          this.onmessage = null;
          this.onerror = null;
          if (this.url.includes('/api/v1/workspace/events')) {
            window.__fixtureEventSource = this;
            queueMicrotask(() => {
              this.dispatchEvent(new Event('open'));
              if (this.onopen) this.onopen(new Event('open'));
              this.__emit('ready', { generation: 'fixture', seq: 0 });
              this.__emit('ping', {});
            });
            return;
          }
          return new NativeEventSource(url, init);
        }
        addEventListener(type, fn, opts) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type).add(fn);
          super.addEventListener(type, fn, opts);
        }
        __emit(type, data) {
          const event = new MessageEvent(type, { data: JSON.stringify(data) });
          this.dispatchEvent(event);
        }
        close() { this.readyState = 2; }
      }
      window.EventSource = FixtureEventSource;
      window.__pushRunSummary = (summary) => {
        const idx = rows.findIndex(r => r.summary.id === summary.id);
        if (idx >= 0) {
          rows[idx].summary = summary;
          rows[idx].run = { ...rows[idx].run, ...summary };
        } else {
          rows.unshift({ run: { ...summary, steps: [], finishBlocked: null }, summary, events: [] });
        }
        seq += 1;
        window.__fixtureEventSource?.__emit('run-summary', {
          project: projectId,
          seq,
          run: summary,
          relationships: 'fixture-' + seq,
        });
      };
    }
    window.fetch = async (input, init = {}) => {
      const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
      ${activityRead(bootProject, options.live ? [...records, radarTaskRecord(99)] : records)}
      if (path === '/api/v1/workspace/config') {
        if (configError) return new Response(JSON.stringify({ error: 'fixture config error' }), { status: 500, headers: { 'content-type': 'application/json' } });
        const res = await nativeFetch(input, init);
        const body = await res.json();
        body.resources = { ...body.resources, maxParallel: workspaceMax };
        return Response.json(body);
      }
      if (path === '/api/v1/projects') {
        const res = await nativeFetch(input, init);
        const body = await res.json();
        body.projects = (body.projects || []).map(item => {
          if (item.id !== projectId) return item;
          const next = { ...item };
          if (hasProjectMax) next.maxParallel = projectMax;
          else delete next.maxParallel;
          return next;
        });
        return Response.json(body);
      }
      const local = projectPath(path);
      if (local === '/run-summaries') return Response.json(rows.map(row => row.summary));
      if (path === '/api/v1/workspace/runs-index') return Response.json({
        runs: rows.map(row => ({ ...row.summary, projectId })),
        unread: [],
        referenceStatuses: {},
        generation: 'fixture',
        eventSeq: 0,
        perProjectLimit: 20,
        truncated: [],
      });
      if (!local?.startsWith('/runs/')) return nativeFetch(input, init);
      const [id, ...parts] = local.slice('/runs/'.length).split('/');
      const row = rows.find(row => row.run.id === id);
      if (!row) return nativeFetch(input, init);
      const action = parts.join('/');
      if (!action) return Response.json(row.run);
      if (action === 'history-context') return Response.json({ contextEvents: row.events, asOfSeq: row.events.length });
      if (action === 'history') return Response.json({ events: row.events, asOfSeq: row.events.length, itemCount: row.events.length, liveCursor: 'latest', hasOlder: false });
      return nativeFetch(input, init);
    };
  })()`
}
