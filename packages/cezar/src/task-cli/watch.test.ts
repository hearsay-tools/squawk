import { sealTestRunners } from '../core/runner-registry.testkit.ts';
import { seedWaits, setRunStatus } from '../runs/run-store.testkit.ts';
import {
  RUN_STATUS,
} from '@open-mercato/cezar-contract/test-factories.testkit';
import {
  WAIT_KIND,
  WAIT_PHASE,
  WAIT_SOURCE,
  WAIT_VIA,
} from '@open-mercato/cezar-contract/wait-factories.testkit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runTaskCommand, type TaskIo } from './cli.ts';
import {
  abortedPoll,
  CLI_WAIT_CHUNK_SECONDS,
  HEARTBEAT_WAIT_CHUNK_SECONDS,
  pollHitDeadline,
  readLog,
  RECONNECT_BACKOFF_MS,
  TIMEOUT_GRACE_MS,
  WAIT_DEADLINE_GRACE_MS,
  WAIT_REQUEST_TIMEOUT_BUFFER_MS,
  waitForRuns,
  type WaitEntry,
  type WaitFor,
} from './watch.ts';
import { TaskCliError, type Cockpit } from './http.ts';
import { startTestCockpit, type TestCockpit } from './cockpit.testkit.ts';
import type { Wait } from '@open-mercato/cezar-contract';
import type { RunRecord } from '../runs/store.ts';
import { claudeRunner } from '../runners/claude/definition.ts';
// Its runs are deleted, reclaimed or archived, or start worker executions: the shipped removal slots.
import '../built-in-run-slots.testkit.ts';

sealTestRunners(claudeRunner);

/** Hang guard for the waits below: each ends the moment its condition holds, so the bound only ends a hang. */
const HANG_GUARD_MS = 15_000;

/** `cez task wait` / `log` / `log --follow` / `start --wait` (#504). */
describe('cez task watching', () => {
  let harness: TestCockpit;
  let out: string[];

  beforeEach(async () => { harness = await startTestCockpit(); out = []; });
  afterEach(() => harness.close());

  const io: () => TaskIo = () => ({ stdout: (line) => out.push(line), discover: async () => harness.cockpit });
  const run = (argv: string[]) => runTaskCommand(argv, {}, io());
  const last = () => JSON.parse(out.at(-1) ?? 'null') as Record<string, unknown>;
  const lines = () => out.map((line) => JSON.parse(line) as Record<string, unknown>);
  const create = (task = 't') => harness.store.createRun({ title: task, workflow: 'quick-task', task, steps: [] }).id;
  const later = (ms: number, action: () => void) => setTimeout(action, ms);
  // A park is a wait-list entry (hearsay-tools/cezarion#1301). The entry is committed before the
  // run parks, so no poll reads a `waiting` run without it.
  const parkOn = (id: string, wait: Wait, over: Partial<RunRecord> = {}) => {
    harness.store.commitWait(id, wait);
    const { waits, lastWaits, ...extras } = over;
    if ('waits' in over || 'lastWaits' in over) seedWaits(harness.store, id, {
      ...('waits' in over ? { waits } : {}), ...('lastWaits' in over ? { lastWaits } : {}),
    });
    {
      const { status: fixtureStatus, ...fixtureExtras }: NonNullable<Parameters<typeof setRunStatus>[3]> & { status: Parameters<typeof setRunStatus>[2] } = { status: RUN_STATUS.waiting, ...extras };
      setRunStatus(harness.store, id, fixtureStatus, fixtureExtras);
    }
  };
  const parkOnWorkers = (id: string, asks = false) => parkOn(id, {
    kind: WAIT_KIND.task, id: '00000000-0000-4000-8000-0000000000aa', source: WAIT_SOURCE.agent, via: WAIT_VIA['cez-worker-wait'], registeredAt: '2026-09-05T00:00:00.000Z',
    deadline: '2026-09-06T00:00:00.000Z', timeoutSeconds: 600, phase: WAIT_PHASE.open, turnId: 'turn-1',
    ids: ['00000000-0000-4000-8000-000000000001'], mode: 'any', for: ['settled'], relation: 'supervised', revisions: [], outcomes: [],
  }, { delegation: { role: 'root', permissions: [], receipts: [] }, ...(asks ? { waits: [
    ...(harness.store.getRun(id)?.waits ?? []), { id: '00000000-0000-4000-8000-0000000000ac', kind: WAIT_KIND.human, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_ask, registeredAt: '2026-09-05T00:00:00.000Z', phase: WAIT_PHASE.open, turnId: 'turn-1' },
  ] } : {}) });
  const parkOnTimer = (id: string) => parkOn(id, {
    kind: WAIT_KIND.timer, id: '00000000-0000-4000-8000-0000000000ab', source: WAIT_SOURCE.agent, via: WAIT_VIA['monitoring-line'], registeredAt: new Date().toISOString(),
    deadline: new Date(Date.now() + 600_000).toISOString(), phase: WAIT_PHASE.open, turnId: 'turn-1', seconds: 600,
  });

  describe('wait', () => {
    it('exits 0 once the run reaches review', async () => {
      const id = create();
      later(60, () => setRunStatus(harness.store, id, RUN_STATUS.review));
      expect(await run(['wait', id, '--timeout-seconds', '10'])).toBe(0);
      expect(last()).toMatchObject({ timedOut: false, runs: [{ id, status: RUN_STATUS.review }] });
    });

    // What a timed-out wait prints for each run depends on whether a poll answered before the
    // deadline, which a real cockpit cannot be timed into (hearsay-tools/cezarion#1066). Both cases
    // are pinned against the scripted cockpit below.

    it('defaults to --mode any, supports --mode one, and --mode all waits for every run', async () => {
      const a = create('a');
      const b = create('b');
      later(40, () => {
        setRunStatus(harness.store, a, RUN_STATUS.done);
        harness.store.publishExecutionEnded(a);
      });
      // Default mode is `any`: returns as soon as `a` settles.
      expect(await run(['wait', a, b, '--timeout-seconds', '10'])).toBe(0);
      expect(last()).toMatchObject({ timedOut: false, for: ['attention'] });
      // Explicit --mode one accepts a single id.
      expect(await run(['wait', a, '--mode', 'one', '--timeout-seconds', '10'])).toBe(0);
      expect(last()).toMatchObject({ timedOut: false, runs: [{ id: a, status: RUN_STATUS.done, matched: true }] });
      // --mode all waits for both runs and exits 1 when one is cancelled.
      later(40, () => {
        setRunStatus(harness.store, b, RUN_STATUS.cancelled);
        harness.store.publishExecutionEnded(b);
      });
      expect(await run(['wait', a, b, '--mode', 'all', '--timeout-seconds', '10'])).toBe(1);
      expect((last().runs as Array<{ status: string }>).map((entry) => entry.status)).toEqual(['done', 'cancelled']);
    });

    it('--for attention also stops on waiting, and --until is removed with no alias', async () => {
      const id = create();
      later(40, () => setRunStatus(harness.store, id, RUN_STATUS.waiting));
      expect(await run(['wait', id, '--for', 'attention', '--timeout-seconds', '10'])).toBe(0);
      expect(last()).toMatchObject({ for: ['attention'], runs: [{ id, status: RUN_STATUS.waiting, attention: 'waiting', attentionLabel: 'needs you', matched: true }] });
      expect(await run(['wait', id, '--until', 'attention', '--timeout-seconds', '10'])).toBe(64);
      expect(last()).toMatchObject({ code: 'invalid_input' });
    });

    /**
     * E3 S4 (hearsay-tools/squawk#4706): the CLI judges "does this run want me" via server-held
     * `POST /runs/wait`, and `['attention']` is the default `--for`. A parked interactive task
     * ends the wait promptly; a root parked on its own workers and a monitoring run do not.
     */
    describe('attention is the default, derived from the shared function', () => {
      const parkedOnWorkers = (id: string) => parkOnWorkers(id);

      it('ends the default wait as soon as an interactive task parks, exit 0, with "needs you"', async () => {
        const id = create();
        later(40, () => setRunStatus(harness.store, id, RUN_STATUS.waiting));
        const started = Date.now();
        expect(await run(['wait', id, '--timeout-seconds', '10'])).toBe(0);
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(last()).toMatchObject({
          for: ['attention'], timedOut: false,
          runs: [{ id, status: RUN_STATUS.waiting, attention: 'waiting', attentionLabel: 'needs you', matched: true }],
        });
      });

      it('does not end an attention wait on a root parked on its own workers', async () => {
        const id = create();
        later(40, () => parkedOnWorkers(id));
        expect(await run(['wait', id, '--timeout-seconds', '1'])).toBe(3);
        expect(last()).toMatchObject({ for: ['attention'], timedOut: true, runs: [{ id, status: RUN_STATUS.waiting, attention: 'none', attentionLabel: 'waiting on 1 worker', matched: false }] });
      });

      it('does not end an attention wait on a running or monitoring run', async () => {
        const id = create();
        later(40, () => parkOnTimer(id));
        expect(await run(['wait', id, '--timeout-seconds', '1'])).toBe(3);
        expect(last()).toMatchObject({ timedOut: true, runs: [{ id, status: RUN_STATUS.waiting, attention: 'running', attentionLabel: 'monitoring', matched: false }] });
        setRunStatus(harness.store, id, RUN_STATUS.running);
        expect(await run(['wait', id, '--timeout-seconds', '1'])).toBe(3);
        expect(last()).toMatchObject({ timedOut: true, runs: [{ id, status: RUN_STATUS.running, attention: 'running', attentionLabel: 'running', matched: false }] });
      });

      it('--for settled waits through a waiting park and stops once execution ends on a terminal status', async () => {
        const id = create();
        later(40, () => setRunStatus(harness.store, id, RUN_STATUS.waiting));
        expect(await run(['wait', id, '--for', 'settled', '--timeout-seconds', '1'])).toBe(3);
        expect(last()).toMatchObject({ for: ['settled'], timedOut: true, runs: [{ id, status: RUN_STATUS.waiting, attention: 'waiting', attentionLabel: 'needs you', matched: false }] });
        later(40, () => {
          setRunStatus(harness.store, id, RUN_STATUS.done);
          harness.store.publishExecutionEnded(id);
        });
        expect(await run(['wait', id, '--for', 'settled', '--timeout-seconds', '10'])).toBe(0);
        expect(last()).toMatchObject({ for: ['settled'], timedOut: false, runs: [{ id, status: RUN_STATUS.done, attention: 'none', attentionLabel: 'done', matched: true, reason: 'settled' }] });
      });

      it('stops on a failed run under either condition, exit 1, with the error bucket', async () => {
        const id = create();
        later(40, () => {
          setRunStatus(harness.store, id, RUN_STATUS.failed);
          harness.store.publishExecutionEnded(id);
        });
        expect(await run(['wait', id, '--timeout-seconds', '10'])).toBe(1);
        expect(last()).toMatchObject({ runs: [{ id, status: RUN_STATUS.failed, attention: 'error', attentionLabel: 'failed', matched: true }] });
      });
    });

    it('reports a run that disappears as missing, exit 1, without waiting for the timeout', async () => {
      const id = create();
      later(40, () => { harness.store.retention.deleteRun(id); });
      const started = Date.now();
      expect(await run(['wait', id, '--timeout-seconds', '30'])).toBe(1);
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(last()).toMatchObject({ runs: [{ id, status: 'missing', matched: true, reason: 'deleted' }] });
    });

  });

  describe('start --wait', () => {
    it('chains into wait and prints the final status in one object', async () => {
      const waiting = run(['start', 'go', '--wait', '--timeout-seconds', '10']);
      const poll = setInterval(() => {
        const created = harness.store.queries.listRuns()[0];
        if (created) {
          setRunStatus(harness.store, created.id, RUN_STATUS.done);
          harness.store.publishExecutionEnded(created.id);
          clearInterval(poll);
        }
      }, 20);
      expect(await waiting).toBe(0);
      expect(out).toHaveLength(1);
      expect(last()).toMatchObject({ created: true, status: RUN_STATUS.done, timedOut: false, for: ['attention'], attention: 'none', attentionLabel: 'done' });
      expect('matched' in last()).toBe(false);
      expect('reason' in last()).toBe(false);
    });

    it('returns promptly, exit 0, once an interactive task parks for follow-up (#553)', async () => {
      const waiting = run(['start', 'go', '--wait', '--timeout-seconds', '10']);
      const poll = setInterval(() => {
        const created = harness.store.queries.listRuns()[0];
        if (created) { setRunStatus(harness.store, created.id, RUN_STATUS.waiting); clearInterval(poll); }
      }, 20);
      const started = Date.now();
      expect(await waiting).toBe(0);
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(last()).toMatchObject({ created: true, status: RUN_STATUS.waiting, timedOut: false, for: ['attention'], attention: 'waiting', attentionLabel: 'needs you' });
    });

    it('--for settled keeps waiting through the park', async () => {
      const waiting = run(['start', 'go', '--wait', '--for', 'settled', '--timeout-seconds', '1']);
      const poll = setInterval(() => {
        const created = harness.store.queries.listRuns()[0];
        if (created) { setRunStatus(harness.store, created.id, RUN_STATUS.waiting); clearInterval(poll); }
      }, 20);
      expect(await waiting).toBe(3);
      expect(last()).toMatchObject({ created: true, status: RUN_STATUS.waiting, timedOut: true, for: ['settled'] });
    });
  });

  describe('log', () => {
    it('prints the six kinds as one JSON line each, oldest first, with their seq', async () => {
      const id = create();
      harness.store.eventLog.appendEvent(id, { type: 'step-start', stepId: 'work', name: 'Work', iteration: 1 });
      harness.store.eventLog.appendEvent(id, { type: 'text', stepId: 'work', text: 'hello' });
      harness.store.eventLog.appendEvent(id, { type: 'note', message: 'ignored' });
      harness.store.eventLog.appendEvent(id, { type: 'tool-call', tool: 'Bash', input: { command: 'ls' } });
      harness.store.eventLog.appendEvent(id, { type: 'tool-result', result: 'a\nb' });
      harness.store.eventLog.appendEvent(id, { type: 'user-message', text: 'steer' });
      harness.store.eventLog.appendEvent(id, { type: 'error', message: 'boom' });
      expect(await run(['log', id])).toBe(0);
      const printed = lines();
      expect(printed.map((line) => line.type)).toEqual(['step-start', 'text', 'tool-call', 'tool-result', 'user-message', 'error']);
      expect(printed.map((line) => line.seq)).toEqual([...printed.map((line) => line.seq as number)].sort((a, b) => a - b));
      expect(printed[1]).toMatchObject({ text: 'hello' });
    });

    it('keeps only the newest lines within --max-chars and honours --since', async () => {
      const id = create();
      for (let index = 0; index < 20; index += 1) harness.store.eventLog.appendEvent(id, { type: 'text', text: `line ${index} ${'x'.repeat(50)}` });
      expect(await run(['log', id, '--max-chars', '300'])).toBe(0);
      const tail = lines();
      expect(out.join('\n').length).toBeLessThanOrEqual(300);
      expect(String(tail.at(-1)?.text)).toContain('line 19');
      out = [];
      const cut = tail[0]!.seq as number;
      expect(await run(['log', id, '--since', String(cut)])).toBe(0);
      expect(lines().every((line) => (line.seq as number) > cut)).toBe(true);
    });

    it('--follow streams new events and exits on a terminal status', async () => {
      const id = create();
      harness.store.eventLog.appendEvent(id, { type: 'text', text: 'before' });
      later(100, () => harness.store.eventLog.appendEvent(id, { type: 'text', text: 'during' }));
      later(200, () => setRunStatus(harness.store, id, RUN_STATUS.done));
      expect(await run(['log', id, '--follow', '--timeout-seconds', '10'])).toBe(0);
      const texts = lines().filter((line) => line.type === 'text').map((line) => line.text);
      expect(texts).toEqual(['before', 'during']);
      expect(last()).toMatchObject({ id, status: RUN_STATUS.done });
    });

    it('--follow exits 3 at the timeout', async () => {
      const id = create();
      expect(await run(['log', id, '--follow', '--timeout-seconds', '1'])).toBe(3);
      expect(last()).toMatchObject({ id, status: RUN_STATUS.queued, timedOut: true });
    });

    it('passes an unknown run through as exit 2', async () => {
      expect(await run(['log', 'bogus'])).toBe(2);
    });

    /**
     * E3 S4 (hearsay-tools/squawk#4706): `log --follow` ends on `--for` conditions. A parked
     * interactive task ends a default follow promptly; a root parked on its own workers and a
     * monitoring run keep it streaming; `--for settled` keeps the terminal-only behaviour.
     */
    describe('--follow for attention', () => {
      const parkedOnWorkers = (id: string, asks = false) => parkOnWorkers(id, asks);

      it('ends a default follow once an interactive task parks, exit 0, after every event', async () => {
        const id = create();
        harness.store.eventLog.appendEvent(id, { type: 'text', text: 'before' });
        later(100, () => harness.store.eventLog.appendEvent(id, { type: 'text', text: 'during' }));
        later(200, () => setRunStatus(harness.store, id, RUN_STATUS.waiting));
        const started = Date.now();
        expect(await run(['log', id, '--follow', '--timeout-seconds', '10'])).toBe(0);
        expect(Date.now() - started).toBeLessThan(5_000);
        expect(lines().filter((line) => line.type === 'text').map((line) => line.text)).toEqual(['before', 'during']);
        expect(last()).toEqual({ id, status: RUN_STATUS.waiting, attention: 'waiting', attentionLabel: 'needs you', for: ['attention'], timedOut: false });
      });

      it('ends at the replay boundary when the task is already parked', async () => {
        const id = create();
        harness.store.eventLog.appendEvent(id, { type: 'text', text: 'turn' });
        setRunStatus(harness.store, id, RUN_STATUS.waiting);
        expect(await run(['log', id, '--follow', '--timeout-seconds', '10'])).toBe(0);
        expect(lines().map((line) => line.text ?? line.status)).toEqual(['turn', 'waiting']);
        expect(last()).toMatchObject({ attention: 'waiting', for: ['attention'], timedOut: false });
      });

      it('does not end on a root parked on its own workers, until a human question arrives', async () => {
        const id = create();
        later(40, () => parkedOnWorkers(id));
        expect(await run(['log', id, '--follow', '--timeout-seconds', '1'])).toBe(3);
        expect(last()).toMatchObject({ id, status: RUN_STATUS.waiting, attention: 'none', attentionLabel: 'waiting on 1 worker', for: ['attention'], timedOut: true });
        // Same status: only the question changes, and the follow still notices.
        later(300, () => parkedOnWorkers(id, true));
        expect(await run(['log', id, '--follow', '--timeout-seconds', '10'])).toBe(0);
        expect(last()).toMatchObject({ id, status: RUN_STATUS.waiting, attention: 'waiting', attentionLabel: 'needs you', timedOut: false });
      });

      it('does not end on a running or monitoring run', async () => {
        const id = create();
        later(40, () => parkOnTimer(id));
        expect(await run(['log', id, '--follow', '--timeout-seconds', '1'])).toBe(3);
        expect(last()).toMatchObject({ id, status: RUN_STATUS.waiting, attention: 'running', attentionLabel: 'monitoring', for: ['attention'], timedOut: true });
      });

      it.each(['attention', 'settled'])('reports a run deleted mid-follow as missing, exit 1, under --for %s', async (condition) => {
        const id = create();
        setRunStatus(harness.store, id, RUN_STATUS.running);
        harness.store.eventLog.appendEvent(id, { type: 'text', text: 'before' });
        // Under load a 200ms timer can fire before SSE replays `before`, so the cell
        // asserts [] instead of a mid-follow delete. Wait for the replay, then delete.
        const following = run(['log', id, '--follow', '--for', condition, '--timeout-seconds', '10']);
        await vi.waitFor(() => {
          expect(lines().filter((line) => line.type === 'text').map((line) => line.text)).toContain('before');
        }, { timeout: HANG_GUARD_MS });
        harness.store.retention.deleteRun(id);
        expect(await following).toBe(1);
        expect(lines().filter((line) => line.type === 'text').map((line) => line.text)).toEqual(['before']);
        expect(last()).toEqual({ id, status: 'missing', for: [condition], timedOut: false });
      });

      it('--for settled waits through a park and ends on a terminal status', async () => {
        const id = create();
        later(40, () => setRunStatus(harness.store, id, RUN_STATUS.waiting));
        expect(await run(['log', id, '--follow', '--for', 'settled', '--timeout-seconds', '1'])).toBe(3);
        expect(last()).toMatchObject({ id, status: RUN_STATUS.waiting, attention: 'waiting', for: ['settled'], timedOut: true });
        later(200, () => setRunStatus(harness.store, id, RUN_STATUS.cancelled));
        expect(await run(['log', id, '--follow', '--for', 'settled', '--timeout-seconds', '10'])).toBe(1);
        expect(last()).toEqual({ id, status: RUN_STATUS.cancelled, attention: 'none', attentionLabel: 'cancelled', for: ['settled'], timedOut: false });
      });
    });
  });
});

/**
 * Review round 1 (#504): behaviour a real cockpit cannot be timed into reliably, so a fake one
 * scripts the exact wire — a slow `/run-summaries`, and a live `run` frame landing mid-replay.
 */
describe('cez task watching against a scripted cockpit', () => {
  let server: import('node:http').Server;
  let origin: string;
  let handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void;
  const out: string[] = [];
  const apiRun = (status: string) => ({
    id: 'r1', title: 't', workflow: 'quick-task', task: 't', status, createdAt: '2026-01-01T00:00:00.000Z',
    tokensUsed: 0, archived: false, steps: [],
  });

  beforeEach(async () => {
    out.length = 0;
    const { createServer } = await import('node:http');
    server = createServer((req, res) => handler(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  });
  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const run = (argv: string[]) => runTaskCommand(argv, {}, {
    stdout: (line) => out.push(line),
    discover: async () => ({ origin, projectId: 'default', api: `${origin}/api/v1/p/default` }),
  });
  const json = (res: import('node:http').ServerResponse, body: unknown) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
  };

  it('list falls back to GET /runs when an older cockpit has no summary route', async () => {
    const seen: string[] = [];
    handler = (req, res) => {
      seen.push(req.url ?? '');
      if (req.url === '/api/v1/p/default/runs') return json(res, [{ ...apiRun('done'), id: 'r1' }]);
      res.statusCode = 404;
      json(res, { error: 'not found' });
    };
    expect(await run(['list'])).toBe(0);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ total: 1, runs: [{ id: 'r1', status: RUN_STATUS.done }] });
    expect(seen).toEqual(['/api/v1/p/default/run-summaries?archived=recent', '/api/v1/p/default/runs']);
  });

  it('passes a non-404 summary refusal through without the fallback', async () => {
    const seen: string[] = [];
    handler = (req, res) => {
      seen.push(req.url ?? '');
      res.statusCode = 409;
      json(res, { error: 'project root is gone' });
    };
    expect(await run(['list'])).toBe(2);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ code: 'refused', status: 409, error: 'project root is gone' });
    expect(seen).toEqual(['/api/v1/p/default/run-summaries?archived=recent']);
  });

  /** Replay of seq 1..3 with a live `run` frame (already terminal) arriving after seq 1. */
  const replayWithEarlyRunFrame = () => {
    handler = (req, res) => {
      if (req.url === '/api/v1/p/default/runs/r1') return json(res, apiRun('done'));
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/history')) {
        return json(res, { events: [], itemCount: 0, liveCursor: 'c', asOfSeq: 3, hasOlder: false });
      }
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const frame = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        const text = (seq: number) => frame('run-event', { seq, ts: '2026-01-01T00:00:00.000Z', type: 'text', text: `t${seq}` });
        text(1);
        frame('run', apiRun('done'));
        text(2);
        text(3);
        frame('run', apiRun('done'));
        return;
      }
      res.statusCode = 404; res.end();
    };
  };

  it('log keeps replaying past a live run frame that lands mid-replay', async () => {
    replayWithEarlyRunFrame();
    expect(await run(['log', 'r1'])).toBe(0);
    expect(out.map((line) => JSON.parse(line).text)).toEqual(['t1', 't2', 't3']);
  });

  it('log --follow drains events written before a terminal run frame that overtook them', async () => {
    let historyCalls = 0;
    handler = (req, res) => {
      if (req.url === '/api/v1/p/default/runs/r1') return json(res, apiRun('done'));
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/history')) {
        historyCalls += 1;
        // The snapshot before connecting saw only seq 1; by the time the run is terminal, 3.
        return json(res, { events: [], itemCount: 0, liveCursor: 'c', asOfSeq: historyCalls === 1 ? 1 : 3, hasOlder: false });
      }
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const frame = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        const text = (seq: number) => frame('run-event', { seq, ts: '2026-01-01T00:00:00.000Z', type: 'text', text: `t${seq}` });
        text(1);
        frame('run', apiRun('done'));
        setTimeout(() => { text(2); text(3); }, 50);
        return;
      }
      res.statusCode = 404; res.end();
    };
    expect(await run(['log', 'r1', '--follow', '--timeout-seconds', '5'])).toBe(0);
    const lines = out.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.filter((line) => line.type === 'text').map((line) => line.text)).toEqual(['t1', 't2', 't3']);
    expect(lines.at(-1)).toMatchObject({ id: 'r1', status: RUN_STATUS.done });
  });

  it('log --follow drains events written before a parked run frame that overtook them (#931)', async () => {
    let historyCalls = 0;
    const seen: string[] = [];
    handler = (req, res) => {
      seen.push(req.url ?? '');
      if (req.url === '/api/v1/p/default/runs/r1') return json(res, apiRun('waiting'));
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/history')) {
        historyCalls += 1;
        return json(res, { events: [], itemCount: 0, liveCursor: 'c', asOfSeq: historyCalls === 1 ? 1 : 3, hasOlder: false });
      }
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const frame = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        const text = (seq: number) => frame('run-event', { seq, ts: '2026-01-01T00:00:00.000Z', type: 'text', text: `t${seq}` });
        text(1);
        frame('run', apiRun('waiting'));
        setTimeout(() => { text(2); text(3); }, 50);
        return;
      }
      res.statusCode = 404; res.end();
    };
    expect(await run(['log', 'r1', '--follow', '--timeout-seconds', '5'])).toBe(0);
    const lines = out.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.filter((line) => line.type === 'text').map((line) => line.text)).toEqual(['t1', 't2', 't3']);
    expect(lines.at(-1)).toEqual({ id: 'r1', status: RUN_STATUS.waiting, attention: 'waiting', attentionLabel: 'needs you', for: ['attention'], timedOut: false });
    // The attention judgement is the run read, not the frame.
    expect(seen).toContain('/api/v1/p/default/runs/r1');
  });

  it('log --follow reports a run deleted under it as missing, exit 1, without a history read (#931)', async () => {
    // Deleting a run 404s both its record and its history; the follow must not need the second.
    let deleted = false;
    let historyCalls = 0;
    handler = (req, res) => {
      if (req.url === '/api/v1/p/default/runs/r1') {
        if (deleted) { res.statusCode = 404; return json(res, { error: 'not found' }); }
        return json(res, apiRun('running'));
      }
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/history')) {
        historyCalls += 1;
        if (deleted) { res.statusCode = 404; return json(res, { error: 'not found' }); }
        return json(res, { events: [], itemCount: 0, liveCursor: 'c', asOfSeq: 0, hasOlder: false });
      }
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: run\ndata: ${JSON.stringify(apiRun('running'))}\n\n`);
        // A last frame for a record that is gone by the time the CLI reads it.
        // A changed record that is still not attention: a timer park reads `monitoring`.
        const monitoring = { ...apiRun('waiting'), waits: [{ id: '00000000-0000-4000-8000-0000000000d1', kind: WAIT_KIND.timer, source: WAIT_SOURCE.agent, via: WAIT_VIA.squawk_wait,
          registeredAt: '2026-01-01T00:00:00.000Z', deadline: '2026-01-01T00:05:00.000Z', phase: WAIT_PHASE.open, turnId: 't', seconds: 300 }] };
        setTimeout(() => { deleted = true; res.write(`event: run\ndata: ${JSON.stringify(monitoring)}\n\n`); }, 50);
        return;
      }
      res.statusCode = 404; res.end();
    };
    expect(await run(['log', 'r1', '--follow', '--timeout-seconds', '5'])).toBe(1);
    expect(JSON.parse(out.at(-1)!)).toEqual({ id: 'r1', status: 'missing', for: ['attention'], timedOut: false });
    expect(historyCalls).toBe(1);
  });

  it('log --follow reports a run whose event stream closed because it was deleted as missing, exit 1 (#931)', async () => {
    let deleted = false;
    handler = (req, res) => {
      if (req.url === '/api/v1/p/default/runs/r1') {
        if (deleted) { res.statusCode = 404; return json(res, { error: 'not found' }); }
        return json(res, apiRun('running'));
      }
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/history')) return json(res, { events: [], itemCount: 0, liveCursor: 'c', asOfSeq: 1, hasOlder: false });
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: run-event\ndata: ${JSON.stringify({ seq: 1, ts: '2026-01-01T00:00:00.000Z', type: 'text', text: 't1' })}\n\n`);
        res.write(`event: run\ndata: ${JSON.stringify(apiRun('running'))}\n\n`);
        // The server resets a deleted run's feed and closes the stream without a run frame.
        setTimeout(() => { deleted = true; res.end(); }, 50);
        return;
      }
      res.statusCode = 404; res.end();
    };
    expect(await run(['log', 'r1', '--follow', '--timeout-seconds', '5'])).toBe(1);
    const lines = out.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line.text ?? line.status)).toEqual(['t1', 'missing']);
    expect(lines.at(-1)).toEqual({ id: 'r1', status: 'missing', for: ['attention'], timedOut: false });
  });

  it('log --follow rejudges a run that resumes while the drain catches up, instead of ending stale (#931)', async () => {
    let resumed = false;
    let historyCalls = 0;
    handler = (req, res) => {
      if (req.url === '/api/v1/p/default/runs/r1') return json(res, apiRun(resumed ? 'running' : 'waiting'));
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/history')) {
        historyCalls += 1;
        return json(res, { events: [], itemCount: 0, liveCursor: 'c', asOfSeq: historyCalls === 1 ? 1 : 3, hasOlder: false });
      }
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const frame = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        const text = (seq: number) => frame('run-event', { seq, ts: '2026-01-01T00:00:00.000Z', type: 'text', text: `t${seq}` });
        text(1);
        frame('run', apiRun('waiting'));
        // The caller answers before the drain catches up: the task is running again.
        setTimeout(() => { resumed = true; frame('run', apiRun('running')); }, 50);
        setTimeout(() => { text(2); text(3); }, 100);
        return;
      }
      res.statusCode = 404; res.end();
    };
    expect(await run(['log', 'r1', '--follow', '--timeout-seconds', '1'])).toBe(3);
    const lines = out.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.filter((line) => line.type === 'text').map((line) => line.text)).toEqual(['t1', 't2', 't3']);
    expect(lines.at(-1)).toEqual({ id: 'r1', status: RUN_STATUS.running, attention: 'running', attentionLabel: 'running', for: ['attention'], timedOut: true });
  });

  it('log --follow keeps the attention a run frame carried when it times out before the first run read (#931)', async () => {
    handler = (req, res) => {
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/history')) return json(res, { events: [], itemCount: 0, liveCursor: 'c', asOfSeq: 5, hasOlder: false });
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        // The replay never reaches seq 5, so the boundary (and its run read) never comes.
        res.write(`event: run-event\ndata: ${JSON.stringify({ seq: 1, ts: '2026-01-01T00:00:00.000Z', type: 'text', text: 't1' })}\n\n`);
        res.write(`event: run\ndata: ${JSON.stringify(apiRun('waiting'))}\n\n`);
        return;
      }
      res.statusCode = 404; res.end();
    };
    expect(await run(['log', 'r1', '--follow', '--timeout-seconds', '1'])).toBe(3);
    const lines = out.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line.text ?? line.status)).toEqual(['t1', 'waiting']);
    expect(lines.at(-1)).toEqual({ id: 'r1', status: RUN_STATUS.waiting, attention: 'waiting', attentionLabel: 'needs you', for: ['attention'], timedOut: true });
  });

  it('log --follow reports a run deleted before its event stream connects as missing, exit 1 (#931)', async () => {
    // History answered, then the run was deleted: the events route and the run read both 404.
    handler = (req, res) => {
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/history')) return json(res, { events: [], itemCount: 0, liveCursor: 'c', asOfSeq: 0, hasOlder: false });
      res.statusCode = 404;
      json(res, { error: 'not found' });
    };
    expect(await run(['log', 'r1', '--follow', '--timeout-seconds', '5'])).toBe(1);
    expect(JSON.parse(out.at(-1)!)).toEqual({ id: 'r1', status: 'missing', for: ['attention'], timedOut: false });
  });

  it('log --follow passes a non-404 events refusal through as exit 2', async () => {
    handler = (req, res) => {
      if (req.url === '/api/v1/p/default/runs/r1') return json(res, apiRun('running'));
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/history')) return json(res, { events: [], itemCount: 0, liveCursor: 'c', asOfSeq: 0, hasOlder: false });
      res.statusCode = 409;
      json(res, { error: 'project root is gone' });
    };
    expect(await run(['log', 'r1', '--follow', '--timeout-seconds', '5'])).toBe(2);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ code: 'refused', status: 409, error: 'project root is gone' });
  });

  it('log --follow still reports a stream closed under a live run as unavailable (exit 2)', async () => {
    handler = (req, res) => {
      if (req.url === '/api/v1/p/default/runs/r1') return json(res, apiRun('running'));
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/history')) return json(res, { events: [], itemCount: 0, liveCursor: 'c', asOfSeq: 0, hasOlder: false });
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/events')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`event: run\ndata: ${JSON.stringify(apiRun('running'))}\n\n`);
        setTimeout(() => res.end(), 50);
        return;
      }
      res.statusCode = 404; res.end();
    };
    expect(await run(['log', 'r1', '--follow', '--timeout-seconds', '5'])).toBe(2);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ code: 'unavailable', error: 'the cockpit closed the event stream' });
  });

  it('log --follow counts loading history against --timeout-seconds', async () => {
    handler = (req, res) => {
      if (req.url?.startsWith('/api/v1/p/default/runs/r1/history')) {
        setTimeout(() => json(res, { events: [], itemCount: 0, liveCursor: 'c', asOfSeq: 0, hasOlder: false }), 4_000);
        return;
      }
      res.statusCode = 404; res.end();
    };
    const started = Date.now();
    expect(await run(['log', 'r1', '--follow', '--timeout-seconds', '1'])).toBe(3);
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({ id: 'r1', timedOut: true });
  });

  it('log --follow prints the whole replay before reporting the terminal status', async () => {
    replayWithEarlyRunFrame();
    expect(await run(['log', 'r1', '--follow', '--timeout-seconds', '5'])).toBe(0);
    const lines = out.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.slice(0, 3).map((line) => line.text)).toEqual(['t1', 't2', 't3']);
    expect(lines.at(-1)).toMatchObject({ id: 'r1', status: RUN_STATUS.done });
  });
});

/**
 * The deadline boundary (#538): a budget-bounded poll whose abort lands a
 * millisecond short of the deadline still failed *at* the deadline, so `wait`
 * answers timeout (exit 3), not unavailable (exit 2).
 */
describe('pollHitDeadline', () => {
  const start = 1_000_000;
  const budget = 1_000;

  it('holds at and just before the deadline', () => {
    expect(pollHitDeadline(start, budget, start + budget)).toBe(true);
    expect(pollHitDeadline(start, budget, start + budget - 1)).toBe(true);
    expect(pollHitDeadline(start, budget, start + budget - TIMEOUT_GRACE_MS)).toBe(true);
  });

  it('lets a fast failure through as a genuine cockpit error', () => {
    expect(pollHitDeadline(start, budget, start + 5)).toBe(false);
    expect(pollHitDeadline(start, budget, start + budget - TIMEOUT_GRACE_MS - 1)).toBe(false);
  });
});

describe('abortedPoll', () => {
  it('recognises the budget abort fetchJson folds into unavailable', () => {
    const abort = new TaskCliError(2, { code: 'unavailable', error: 'cockpit request failed: The operation was aborted due to timeout' });
    expect(abortedPoll(abort)).toBe(true);
  });

  it('rejects genuine failures and non-CLI errors', () => {
    const refused = new TaskCliError(2, { code: 'unavailable', error: 'cockpit request failed: fetch failed' });
    expect(abortedPoll(refused)).toBe(false);
    expect(abortedPoll(new Error('boom'))).toBe(false);
  });
});

/** E3 S4 (hearsay-tools/squawk#4706): `waitForRuns` over `POST /runs/wait` with fake timers. */
describe('waitForRuns over POST /runs/wait (fake timers)', () => {
  const BASE_TIME = Date.parse('2026-12-03T12:00:00.000Z');
  beforeEach(() => { vi.useFakeTimers({ now: BASE_TIME }); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  const makeCockpit = (fetchImpl: typeof fetch): Cockpit =>
    ({ origin: 'http://127.0.0.1:4321', projectId: 'proj', api: 'http://127.0.0.1:4321/api/v1/p/proj', fetch: fetchImpl });
  const jsonResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const runningRun = (id = 'r1') => ({ id, status: RUN_STATUS.running, attention: 'running', attentionLabel: 'running', matched: false });
  const doneRun = (id = 'r1') => ({ id, status: RUN_STATUS.done, attention: 'none', attentionLabel: 'done', matched: true, reason: 'settled' });
  const waitRes = (opts: { done: boolean; timedOut?: boolean; for?: WaitFor[]; mode?: 'one' | 'any' | 'all'; runs: unknown[] }) =>
    jsonResponse({ done: opts.done, timedOut: opts.timedOut ?? false, for: opts.for ?? ['attention'], mode: opts.mode ?? 'one', runs: opts.runs });
  const hangUntilAbort = (init: RequestInit | undefined, onAbort: () => void, reason?: Error) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        onAbort();
        reject(reason ?? init.signal?.reason ?? new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      }, { once: true });
    });

  it('wakes immediately on POST /runs/wait and computes exit code from matched entries only', async () => {
    const seenBodies: unknown[] = [];
    const expectedRuns = [
      { id: 'r-done-live', status: RUN_STATUS.done, attention: 'none', attentionLabel: 'done', matched: false },
      { id: 'r-failed', status: RUN_STATUS.failed, attention: 'error', attentionLabel: 'failed', matched: true, reason: 'settled' },
    ];
    const cockpit = makeCockpit(async (input, init) => {
      expect(String(input)).toBe('http://127.0.0.1:4321/api/v1/p/proj/runs/wait');
      expect(init?.method).toBe('POST');
      seenBodies.push(JSON.parse(String(init?.body)));
      return waitRes({ done: true, for: ['settled'], mode: 'any', runs: expectedRuns });
    });
    const res = await waitForRuns(cockpit, ['r-done-live', 'r-failed'], { mode: 'any', for: ['settled'], timeoutMs: 120_000 });
    expect(seenBodies).toEqual([{ ids: ['r-done-live', 'r-failed'], mode: 'any', for: ['settled'], timeoutSeconds: 120, holdSeconds: CLI_WAIT_CHUNK_SECONDS }]);
    expect(res).toEqual({ exitCode: 1, for: ['settled'], timedOut: false, runs: expectedRuns });
  });

  it('chunks CLI long-polls into 25 s holds until final timedOut response (exit 3)', async () => {
    const requests: Array<{ timeoutSeconds: number; holdSeconds: number }> = [];
    const cockpit = makeCockpit(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { timeoutSeconds: number; holdSeconds: number };
      requests.push({ timeoutSeconds: body.timeoutSeconds, holdSeconds: body.holdSeconds });
      const isFinal = body.holdSeconds >= body.timeoutSeconds;
      return new Promise<Response>((resolve) => setTimeout(() => resolve(waitRes({ done: false, timedOut: isFinal, runs: [runningRun()] })), body.holdSeconds * 1_000));
    });
    const promise = waitForRuns(cockpit, ['r1'], { mode: 'one', for: ['attention'], timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(24_999);
    expect(requests).toEqual([{ timeoutSeconds: 60, holdSeconds: 25 }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toEqual([{ timeoutSeconds: 60, holdSeconds: 25 }, { timeoutSeconds: 35, holdSeconds: 25 }]);
    await vi.advanceTimersByTimeAsync(25_000);
    expect(requests).toEqual([{ timeoutSeconds: 60, holdSeconds: 25 }, { timeoutSeconds: 35, holdSeconds: 25 }, { timeoutSeconds: 10, holdSeconds: 10 }]);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await promise).toEqual({ exitCode: 3, for: ['attention'], timedOut: true, runs: [runningRun()] });
  });

  it('uses 15 s chunks when onHeartbeat is set and refreshes entries across chunks', async () => {
    const requests: Array<{ timeoutSeconds: number; holdSeconds: number }> = [];
    const heartbeats: Array<{ elapsedMs: number; statuses: string[] }> = [];
    let chunk = 0;
    const cockpit = makeCockpit(async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { timeoutSeconds: number; holdSeconds: number };
      requests.push({ timeoutSeconds: body.timeoutSeconds, holdSeconds: body.holdSeconds });
      const currentChunk = ++chunk;
      return new Promise<Response>((resolve) => setTimeout(() => resolve(currentChunk === 1
        ? waitRes({ done: false, mode: 'any', runs: [runningRun()] })
        : waitRes({ done: true, mode: 'any', runs: [{ id: 'r1', status: RUN_STATUS.waiting, attention: 'waiting', attentionLabel: 'needs you', matched: true, reason: 'attention' }] })),
        currentChunk === 1 ? HEARTBEAT_WAIT_CHUNK_SECONDS * 1_000 : 10_000));
    });
    const promise = waitForRuns(cockpit, ['r1'], {
      mode: 'any', for: ['attention'], timeoutMs: 40_000, heartbeatMs: 5_000,
      onHeartbeat: (elapsedMs, entries: readonly WaitEntry[]) => { heartbeats.push({ elapsedMs, statuses: entries.map((e) => e.status) }); },
    });
    await vi.advanceTimersByTimeAsync(25_000);
    const result = await promise;
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(requests).toEqual([{ timeoutSeconds: 40, holdSeconds: HEARTBEAT_WAIT_CHUNK_SECONDS }, { timeoutSeconds: 25, holdSeconds: HEARTBEAT_WAIT_CHUNK_SECONDS }]);
    expect(heartbeats.some((h) => h.statuses[0] === 'unknown')).toBe(true);
    expect(heartbeats.some((h) => h.statuses[0] === RUN_STATUS.running)).toBe(true);
  });

  it('enforces the overall deadline on stalled requests and late matches while keeping intermediate chunk headroom', async () => {
    let aborted = false;
    const stalledPromise = waitForRuns(makeCockpit((_input, init) => hangUntilAbort(init, () => { aborted = true; })), ['r1'], { mode: 'one', for: ['attention'], timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000 + WAIT_DEADLINE_GRACE_MS - 1);
    expect(aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(aborted).toBe(true);
    expect(await stalledPromise).toEqual({ exitCode: 3, for: ['attention'], timedOut: true, runs: [{ id: 'r1', status: 'unknown', matched: false }] });

    let intermediateAborted = false;
    let intermediateCalls = 0;
    const intermediatePromise = waitForRuns(makeCockpit((_input, init) => (++intermediateCalls === 1
      ? hangUntilAbort(init, () => { intermediateAborted = true; })
      : Promise.resolve(waitRes({ done: true, runs: [doneRun()] })))), ['r1'], { mode: 'one', for: ['attention'], timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(CLI_WAIT_CHUNK_SECONDS * 1_000 + WAIT_REQUEST_TIMEOUT_BUFFER_MS - 1);
    expect(intermediateAborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1 + RECONNECT_BACKOFF_MS[0]!);
    expect(intermediateAborted).toBe(true);
    expect(await intermediatePromise).toMatchObject({ exitCode: 0, timedOut: false });

    const latePromise = waitForRuns(makeCockpit(() => new Promise<Response>((resolve) =>
      setTimeout(() => resolve(waitRes({ done: true, runs: [doneRun()] })), 5_200))), ['r1'], { mode: 'one', for: ['attention'], timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_200);
    expect(await latePromise).toEqual({ exitCode: 3, for: ['attention'], timedOut: true, runs: [doneRun()] });
  });

  it('wires AbortSignal to the in-flight POST /runs/wait request and throws cancelled (exit 2)', async () => {
    const controller = new AbortController();
    let requestAborted = false;
    const cockpit = makeCockpit((_input, init) =>
      hangUntilAbort(init, () => { requestAborted = true; }, new DOMException('aborted', 'AbortError')));

    const promise = waitForRuns(cockpit, ['r1'], { mode: 'one', for: ['attention'], timeoutMs: 60_000, signal: controller.signal });
    const rejection = expect(promise).rejects.toSatisfy((error: unknown) =>
      error instanceof TaskCliError && error.exitCode === 2 && error.body.code === 'cancelled' && error.body.error === 'wait cancelled');

    controller.abort();
    expect(requestAborted).toBe(true);
    await rejection;
  });

  it('retries up to 3 transient 503 responses with 500 -> 1_000 -> 2_000 ms backoff and resets after success', async () => {
    const callTimes: number[] = [];
    let attempt = 0;
    const cockpit = makeCockpit(async () => {
      callTimes.push(Date.now() - BASE_TIME);
      attempt += 1;
      if (attempt <= 3) return jsonResponse({ error: 'project store closed' }, 503);
      if (attempt === 4) return waitRes({ done: false, runs: [runningRun()] });
      if (attempt <= 7) return jsonResponse({ error: 'restarting' }, 503);
      return waitRes({ done: true, runs: [doneRun()] });
    });

    const promise = waitForRuns(cockpit, ['r1'], { mode: 'one', for: ['attention'], timeoutMs: 60_000 });

    // First 3 failures: 500 ms, 1_000 ms, 2_000 ms -> attempt 4 succeeds and resets counter.
    await vi.advanceTimersByTimeAsync(RECONNECT_BACKOFF_MS[0]! - 1);
    expect(attempt).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(attempt).toBe(2);
    await vi.advanceTimersByTimeAsync(RECONNECT_BACKOFF_MS[1]!);
    expect(attempt).toBe(3);
    await vi.advanceTimersByTimeAsync(RECONNECT_BACKOFF_MS[2]!);
    // Attempt 4 succeeded (resetting consecutive failures) and attempt 5 immediately hit 503.
    expect(attempt).toBe(5);
    await vi.advanceTimersByTimeAsync(RECONNECT_BACKOFF_MS[0]! + RECONNECT_BACKOFF_MS[1]! + RECONNECT_BACKOFF_MS[2]!);
    const result = await promise;

    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(callTimes).toEqual([0, 500, 1_500, 3_500, 3_500, 4_000, 5_000, 7_000]);
  });

  it('exits 2 (unavailable) after persistent 503 or network drop beyond 3 retries', async () => {
    for (const kind of ['503', 'network'] as const) {
      let attempts = 0;
      const cockpit = makeCockpit(async () => {
        attempts += 1;
        if (kind === '503') return jsonResponse({ error: 'project store closed' }, 503);
        throw new TypeError('fetch failed: ECONNREFUSED');
      });

      const promise = waitForRuns(cockpit, ['r1'], { mode: 'one', for: ['attention'], timeoutMs: 60_000 });
      const rejection = expect(promise).rejects.toSatisfy((error: unknown) =>
        error instanceof TaskCliError && error.exitCode === 2 && error.body.code === 'unavailable');

      await vi.advanceTimersByTimeAsync(500 + 1_000 + 2_000);
      await rejection;
      expect(attempts).toBe(4);
    }
  });

  it('refuses non-503 HTTP errors immediately without retrying', async () => {
    let attempts = 0;
    const cockpit = makeCockpit(async () => {
      attempts += 1;
      return jsonResponse({ error: 'forbidden' }, 403);
    });

    await expect(waitForRuns(cockpit, ['r1'], { mode: 'one', for: ['attention'], timeoutMs: 60_000 })).rejects.toSatisfy((error: unknown) =>
      error instanceof TaskCliError && error.exitCode === 2 && error.body.code === 'refused' && error.body.status === 403);
    expect(attempts).toBe(1);
  });

  it('returns timedOut (exit 3) when an exhausted 4th 503 arrives after the overall deadline', async () => {
    let attempt503 = 0;
    const settled = waitForRuns(makeCockpit(() => {
      attempt503 += 1;
      if (attempt503 <= 3) return Promise.resolve(jsonResponse({ error: 'closed' }, 503));
      return new Promise<Response>((r) => setTimeout(() => r(jsonResponse({ error: 'closed' }, 503)), 1_700));
    }), ['r1'], { mode: 'one', for: ['attention'], timeoutMs: 5_000 })
      .then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
    await vi.advanceTimersByTimeAsync(500 + 1_000 + 2_000 + 1_700);
    expect(await settled).toEqual({ ok: true, value: expect.objectContaining({ exitCode: 3, timedOut: true }) });
  });

  it('preserves WAIT_DEADLINE_GRACE_MS past a rounded final hold so the final timeout snapshot lands', async () => {
    const settled = waitForRuns(makeCockpit(() => new Promise<Response>((r) =>
      setTimeout(() => r(waitRes({ done: false, timedOut: true, runs: [runningRun()] })), 10_500))), ['r1'], { mode: 'one', for: ['attention'], timeoutMs: 9_001 })
      .then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
    await vi.advanceTimersByTimeAsync(10_500);
    expect(await settled).toEqual({ ok: true, value: { exitCode: 3, for: ['attention'], timedOut: true, runs: [runningRun()] } });
  });

  it('fails immediately on malformed JSON without retrying', async () => {
    let jsonAttempts = 0;
    const promise = waitForRuns(makeCockpit(async () => {
      jsonAttempts += 1;
      return new Response('{bad-json', { status: 200, headers: { 'content-type': 'application/json' } });
    }), ['r1'], { mode: 'one', for: ['attention'], timeoutMs: 60_000 });
    const rejection = expect(promise).rejects.toSatisfy((error: unknown) =>
      error instanceof TaskCliError && error.exitCode === 2 && error.body.error === 'cockpit returned invalid JSON');
    await vi.advanceTimersByTimeAsync(500 + 1_000 + 2_000);
    await rejection;
    expect(jsonAttempts).toBe(1);
  });

  it('returns parked immediately for a task actor, omits unspecified for, and allows 7200 s deadlines', async () => {
    const seenBodies: unknown[] = [];
    const waitId = '11111111-1111-4111-8111-111111111111';
    const deadline = '2026-12-03T14:00:00.000Z';
    const sessionCockpit: Cockpit = {
      origin: 'http://127.0.0.1:4321',
      projectId: 'proj',
      api: 'http://127.0.0.1:4321/api/v1',
      bearerToken: 'a'.repeat(43),
      actor: 'task',
      fetch: async (_input, init) => {
        expect((init?.headers as Record<string, string>)?.authorization).toBe(`Bearer ${'a'.repeat(43)}`);
        seenBodies.push(JSON.parse(String(init?.body)));
        return jsonResponse({
          done: false,
          timedOut: false,
          parked: true,
          waitId,
          deadline,
          deduplicated: true,
          for: ['settled'],
          mode: 'any',
          runs: [runningRun()],
        });
      },
    };
    const res = await waitForRuns(sessionCockpit, ['r1'], { mode: 'any', timeoutMs: 7_200_000, holdSeconds: 5 });
    expect(seenBodies).toEqual([{ ids: ['r1'], mode: 'any', timeoutSeconds: 7_200, holdSeconds: 5 }]);
    expect(res).toMatchObject({
      exitCode: 0,
      for: ['settled'],
      timedOut: false,
      parked: true,
      waitId,
      deadline,
      deduplicated: true,
      message: expect.stringContaining('End your turn'),
    });

    // When a task actor omits `for` and a timeout snapshot returns the server's effective conditions, preserve them.
    const timeoutCockpit: Cockpit = {
      ...sessionCockpit,
      fetch: async () => jsonResponse({
        done: false,
        timedOut: true,
        for: ['settled'],
        mode: 'any',
        runs: [runningRun()],
      }),
    };
    const timed = await waitForRuns(timeoutCockpit, ['r1'], { mode: 'any', timeoutMs: 5_000, holdSeconds: 5 });
    expect(timed).toEqual({ exitCode: 3, for: ['settled'], runs: [runningRun()], timedOut: true });
  });

  it('paginates GET /runs/:id/history backward for a task actor and keeps tool calls and assistant messages within maxChars', async () => {
    const requestedUrls: string[] = [];
    const sessionCockpit: Cockpit = {
      origin: 'http://127.0.0.1:4321',
      projectId: 'proj',
      api: 'http://127.0.0.1:4321/api/v1',
      bearerToken: 'a'.repeat(43),
      actor: 'task',
      fetch: async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('cursor=page-1')) {
          return jsonResponse({
            events: [
              { seq: 1, ts: '2026-12-05T08:00:01.000Z', type: 'text', text: 'older message' },
              { seq: 2, ts: '2026-12-05T08:00:02.000Z', type: 'tool-call', tool: 'Read', input: { path: 'a.ts' } },
            ],
            itemCount: 2,
            liveCursor: 'live-0',
            asOfSeq: 4,
            hasOlder: false,
          });
        }
        return jsonResponse({
          events: [
            { seq: 3, ts: '2026-12-05T08:00:03.000Z', type: 'tool-result', result: 'contents' },
            { seq: 4, ts: '2026-12-05T08:00:04.000Z', type: 'text', text: 'latest message' },
          ],
          itemCount: 2,
          olderCursor: 'page-1',
          liveCursor: 'live-1',
          asOfSeq: 4,
          hasOlder: true,
        });
      },
    };
    const printed: string[] = [];
    let meta: { lastSeq: number; truncated: boolean } | undefined;
    const code = await readLog(sessionCockpit, 'r1', {
      afterSeq: 0,
      maxChars: 2_000,
      follow: false,
      for: ['attention'],
      deadline: Date.now() + 10_000,
      print: (line) => printed.push(line),
      onSnapshotMeta: (m) => { meta = m; },
    });
    expect(code).toBe(0);
    expect(requestedUrls).toEqual([
      'http://127.0.0.1:4321/api/v1/runs/r1/history',
      'http://127.0.0.1:4321/api/v1/runs/r1/history?cursor=page-1',
    ]);
    expect(printed.map((line) => (JSON.parse(line) as { type: string }).type)).toEqual(['text', 'tool-call', 'tool-result', 'text']);
    expect(meta).toEqual({ lastSeq: 4, truncated: false });
  });

  it('does not stop --since pagination on repeated turn-opening events prepended ahead of older pages', async () => {
    const requestedUrls: string[] = [];
    const sessionCockpit: Cockpit = {
      origin: 'http://127.0.0.1:4321',
      projectId: 'proj',
      api: 'http://127.0.0.1:4321/api/v1',
      bearerToken: 'a'.repeat(43),
      actor: 'task',
      fetch: async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.includes('cursor=page-2')) {
          return jsonResponse({
            events: [
              { seq: 1, ts: '2026-12-05T08:00:01.000Z', type: 'user-message', text: 'start turn' },
              { seq: 2, ts: '2026-12-05T08:00:02.000Z', type: 'turn.started' },
              { seq: 49, ts: '2026-12-05T08:00:49.000Z', type: 'text', text: 'already seen' },
              { seq: 50, ts: '2026-12-05T08:00:50.000Z', type: 'text', text: 'boundary' },
            ],
            itemCount: 3,
            liveCursor: 'live-2',
            asOfSeq: 102,
            hasOlder: false,
          });
        }
        if (url.includes('cursor=page-1')) {
          return jsonResponse({
            events: [
              { seq: 1, ts: '2026-12-05T08:00:01.000Z', type: 'user-message', text: 'start turn' },
              { seq: 2, ts: '2026-12-05T08:00:02.000Z', type: 'turn.started' },
              { seq: 51, ts: '2026-12-05T08:00:51.000Z', type: 'tool-call', tool: 'Bash', input: { command: 'ls' } },
              { seq: 100, ts: '2026-12-05T08:01:40.000Z', type: 'tool-result', result: 'ok' },
            ],
            itemCount: 3,
            olderCursor: 'page-2',
            liveCursor: 'live-1',
            asOfSeq: 102,
            hasOlder: true,
          });
        }
        return jsonResponse({
          events: [
            { seq: 1, ts: '2026-12-05T08:00:01.000Z', type: 'user-message', text: 'start turn' },
            { seq: 2, ts: '2026-12-05T08:00:02.000Z', type: 'turn.started' },
            { seq: 101, ts: '2026-12-05T08:01:41.000Z', type: 'text', text: 'after gap' },
            { seq: 102, ts: '2026-12-05T08:01:42.000Z', type: 'text', text: 'newest' },
          ],
          itemCount: 3,
          olderCursor: 'page-1',
          liveCursor: 'live-0',
          asOfSeq: 102,
          hasOlder: true,
        });
      },
    };
    const printed: string[] = [];
    let meta: { lastSeq: number; truncated: boolean } | undefined;
    const code = await readLog(sessionCockpit, 'r1', {
      afterSeq: 50,
      maxChars: 2_000,
      follow: false,
      for: ['attention'],
      deadline: Date.now() + 10_000,
      print: (line) => printed.push(line),
      onSnapshotMeta: (m) => { meta = m; },
    });
    expect(code).toBe(0);
    expect(requestedUrls).toEqual([
      'http://127.0.0.1:4321/api/v1/runs/r1/history',
      'http://127.0.0.1:4321/api/v1/runs/r1/history?cursor=page-1',
      'http://127.0.0.1:4321/api/v1/runs/r1/history?cursor=page-2',
    ]);
    expect(printed.map((line) => (JSON.parse(line) as { seq: number }).seq)).toEqual([51, 100, 101, 102]);
    expect(meta).toEqual({ lastSeq: 102, truncated: false });
  });
});
