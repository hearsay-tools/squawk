// real-clock: relative timestamps for screenshots only. No assertion depends on the clock.
import { randomUUID } from 'node:crypto'
import type { SupervisorCard } from '@open-mercato/cezar-api-client/contract/cards'
import { toRunSummary, type ApiRun } from '@open-mercato/cezar-api-client/contract/runs'
import { makeRunRecord, RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-api-client/contract/test-factories.testkit'
import { makeCardWait, makeHumanWait, WAIT_PHASE } from '@open-mercato/cezar-api-client/contract/wait-factories.testkit'

export const ids = {
  permission: randomUUID(), question: randomUUID(), reply: randomUUID(), review: randomUUID(), release: randomUUID(),
  target: randomUUID(), merge: randomUUID(), manual: randomUUID(),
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
    ...makeRunRecord({ id, title, titleSummary: title, task: title, createdAt: ago(minutes), runner: 'claude',
      status: RUN_STATUS.waiting, currentStepId: 'task', steps: [{ id: 'task', name: 'Do the task', kind: STEP_KIND.agent,
        status: STEP_STATUS.running, iterations: 1, tokensUsed: 1320, sessionId: `session-${id}` }] }),
    finishBlocked: null, ...extra,
  }
}

function card(id: string, kind: string, title: string, extra: Partial<SupervisorCard>): SupervisorCard {
  return { id, kind, title, blocking: false, authority: 'supervisor', notify: 'while-open', phase: WAIT_PHASE.open,
    payload: {}, createdByRunId: ids.release, createdAt: ago(5), updatedAt: ago(5), ...extra }
}

function tasks() {
  const waitId = randomUUID()
  const target = card(ids.target, 'question', 'Choose the first rollout region', {
    createdByRunId: ids.question, blocking: true, context, waitId, payload: { questions, askSeq: 4, askRequestId: 'region' },
  })
  const merge = card(ids.merge, 'merge_pr', 'Merge the billing export fix', {
    authority: 'operator', pr: { owner: 'example', repo: 'billing', number: 87 }, payload: { prNumber: 87 },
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
        [merge.id]: { fields: [{ id: 'pr', type: 'display', label: 'Pull request', value: 'example/billing#87' }], submitLabel: 'Merge' },
        [manual.id]: { fields: [], view: { id: 'checklist' }, submitLabel: 'Done' },
      },
    }),
    task(ids.reply, 'Update the support playbook', 8, {
      waits: [makeHumanWait({ registeredAt: ago(6), askSeq: 4, turnId: 'turn-1' })],
    }),
    task(ids.review, 'Review retry limits', 16, { status: RUN_STATUS.review, finishedAt: ago(4) }),
  ]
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

/** Each navigation gets a fresh copy. Only the addressed project can read or settle a fixture task. */
export function needsYouApi(project: string, mode: 'settle' | 'capture' | 'partial') {
  const records = tasks().slice(0, { capture: 3, partial: 0, settle: 5 }[mode])
  const rows = records.map(run => ({ run, summary: toRunSummary(run), events: history(run) }))
  return `(() => {
    const rows = ${JSON.stringify(rows)};
    const prefix = ${JSON.stringify(`/api/v1/p/${project}`)};
    const nativeFetch = window.fetch.bind(window);
    window.writes = [];
    window.fetch = async (input, init = {}) => {
      const path = new URL(input instanceof Request ? input.url : input, location.href).pathname;
      if (path === prefix + '/run-summaries') return Response.json(rows.map(row => row.summary));
      if (path === '/api/v1/workspace/runs-index') return Response.json({
        runs: rows.map(row => ({ ...row.summary, projectId: ${JSON.stringify(project)} })),
        unread: ${JSON.stringify(mode === 'partial' ? [project] : [])}, referenceStatuses: {},
        generation: 'fixture', eventSeq: 0, perProjectLimit: 20, truncated: [],
      });
      if (!path.startsWith(prefix + '/runs/')) return nativeFetch(input, init);
      const [id, ...parts] = path.slice((prefix + '/runs/').length).split('/');
      const row = rows.find(row => row.run.id === id);
      if (!row) return nativeFetch(input, init);
      const { run, summary, events } = row;
      const action = parts.join('/');
      if (init.method !== 'POST') {
        if (!action) return Response.json(run);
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
