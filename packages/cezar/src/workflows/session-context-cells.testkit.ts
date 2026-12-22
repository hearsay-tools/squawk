import { setRunStatus } from '../runs/run-store.testkit.ts';
import { RUN_STATUS, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { agentInputSchema } from '@open-mercato/cezar-contract/agent-input';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HARNESS_ADAPTERS } from '../core/harness-parity-core.testkit.ts';
import { handoffPath } from '../handoff.ts';
import { ciNativeMessages } from './waits-parity.testkit.ts';
import { manager, restart, root, semaphore, store, until, useWorkerWaitFixture, worker } from './worker-wait-core.testkit.ts';
import { QUICK_TASK_WORKFLOW, type WorkflowDef } from './types.ts';
import { registerSessionContext, type SessionContextCells, type SessionContextSuite } from './session-context-rows.testkit.ts';
export { SESSION_CONTEXT_GROUPS } from './session-context-rows.testkit.ts';

// hearsay-tools/cezarion#1584: every cezar-managed launch opens with the run's own handoff and
// the project's context rules, on every native wire; a live message never does.
/** The divider after the prefix, spelled out so this file also runs against a tree without it. */
const SESSION_CONTEXT_SEPARATOR = '\n\n---\n\n';
const CONTEXT_YAML = `version: 1
rules:
  - id: vision
    on: session_start
    target: parent
    template: |
      Project vision:
      {{file:docs/vision.md}}
  - id: worker-brief
    on: session_start
    target: worker
    template: WORKER-BRIEF-1584
  - id: recipient
    on: session_start
    template: "ROLE={{role}} RUN={{run.id}} STEP={{step.id}}"
`;

function native(runner: string) {
  const adapter = HARNESS_ADAPTERS[runner]!;
  vi.stubEnv('HSQ_DRY_RUN', '0');
  vi.stubEnv(adapter.binEnv, adapter.mockBin);
  vi.stubEnv('HSQ_MOCK_ARGS_FILE', join(root, 'args'));
  vi.stubEnv('HSQ_MOCK_STDIN_FILE', join(root, 'stdin'));
  return () => ciNativeMessages(runner, root);
}

/** The project's rules and vision, committed so an owned worker's worktree has them too. */
function projectContext(vision = 'VISION-V1') {
  mkdirSync(join(root, '.ai/squawk'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, '.ai/squawk/context.yaml'), CONTEXT_YAML);
  writeFileSync(join(root, 'docs/vision.md'), `${vision}\n`);
  execFileSync('git', ['add', '-f', '.ai/squawk/context.yaml', 'docs/vision.md'], { cwd: root });
  execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', 'commit', '-qm', 'context'], { cwd: root });
}

const handoffBlock = (id: string) => `<cezar-context id="handoff" source="${handoffPath(join(root, '.ai/squawk'), id)}">`;
const count = (text: string, needle: string) => text.split(needle).length - 1;
const contextLines = (id: string) => store.eventLog.readEvents(id)
  .filter((event) => event.type === 'lifecycle' && String(event.message).startsWith('session context: '))
  .map((event) => String(event.message));

const isBrief = (line: string) => line.startsWith('session context: brief applied (');

/** The prefix of one native message: the blocks before the opening message's separator. */
function prefixOf(message: string): string {
  const start = message.indexOf('<cezar-context id="handoff"');
  expect(start).toBeGreaterThanOrEqual(0);
  const end = message.indexOf(`</cezar-context>${SESSION_CONTEXT_SEPARATOR}`, message.lastIndexOf('<cezar-context id="'));
  expect(end).toBeGreaterThan(start);
  return message.slice(start, end + '</cezar-context>'.length);
}

async function finished(id: string) {
  await until(() => ['failed', 'done', 'review', 'waiting'].includes(store.getRun(id)?.status ?? '') && !manager.isActive(id));
}

const SESSION_CONTEXT_CELLS: SessionContextCells = {
  R120: (runner) => async () => {
        const messages = native(runner);
        projectContext();
        const task = HARNESS_ADAPTERS[runner]!.scenarios['cezar-done']!;
        const run = manager.startRun(QUICK_TASK_WORKFLOW, { task, runner, worktree: false });
        await finished(run.id);
        const first = messages()[0]!;
        const prefix = prefixOf(first);
        // One prefix, the handoff first, the parent rules in file order, the task after the separator.
        expect(count(first, '<cezar-context id="handoff"')).toBe(1);
        expect(first).not.toContain('<cezar-context id="brief"');
        expect(prefix.startsWith(handoffBlock(run.id))).toBe(true);
        expect(prefix).toContain('## Goal');
        expect(prefix.indexOf('id="vision"')).toBeLessThan(prefix.indexOf('id="recipient"'));
        expect(prefix).toContain('Project vision:\nVISION-V1');
        expect(prefix).toContain(`ROLE=parent RUN=${run.id} STEP=task`);
        expect(prefix).not.toContain('WORKER-BRIEF-1584');
        expect(first.slice(first.lastIndexOf(SESSION_CONTEXT_SEPARATOR) + SESSION_CONTEXT_SEPARATOR.length)).toContain(task);
        expect(contextLines(run.id)).toEqual([expect.stringMatching(/^session context: handoff applied \(\d+ B, .+\); vision applied \(\d+ B, docs\/vision\.md\); recipient applied \(\d+ B\)$/)]);

        writeFileSync(join(root, 'docs/vision.md'), 'VISION-V2\n');
        // The agent's own line since the first launch; Squawk writes none at a turn end (hearsay-tools/cezarion#1809).
        const handoff = handoffPath(join(root, '.ai/squawk'), run.id);
        writeFileSync(handoff, readFileSync(handoff, 'utf8').replace('## Progress log\n\n', '## Progress log\n\n- 10:00 — R120 progress\n'));
        // A record the store committed before a crash, which never reached the file: the launch shows it.
        store.updateRun(run.id, { handoffRecords: { autosave: [{ at: '2026-10-25T10:00:00.000Z', note: 'turn end: R120 record' }] } });
        const before = messages().length;
        expect(manager.continueRun(run.id, { text: `${task} Keep working.` })).toEqual({ ok: true });
        await until(() => messages().length > before);
        const second = messages()[before]!;
        expect(second).not.toContain('<cezar-context');
        expect(second.endsWith('Keep working.')).toBe(true);
        // Input capture precedes the mock's handoff write; read after its turn settles.
        await finished(run.id);
        // Native resume still refreshes the handoff file on disk with store records and keeps agent lines.
        expect(readFileSync(handoff, 'utf8')).toContain('- 10:00 — R120 progress');
        expect(readFileSync(handoff, 'utf8')).toContain('### Autosave\n\n- 2026-10-25T10:00:00.000Z — turn end: R120 record\n');
        expect(contextLines(run.id)).toHaveLength(1);

        // Fresh-session Continue (`resume: false`, e.g. sessionless retry) still injects refreshed handoff and context.yaml blocks.
        for (const step of store.getRun(run.id)!.steps) store.updateStep(run.id, step.id, { sessionId: undefined });
        const beforeFresh = messages().length;
        expect(manager.continueRun(run.id, { text: 'Fresh continue.', freshSession: true })).toEqual({ ok: true });
        await until(() => messages().length > beforeFresh);
        const third = messages()[beforeFresh]!;
        const refreshed = prefixOf(third);
        expect(count(third, '<cezar-context id="handoff"')).toBe(1);
        expect(refreshed).toContain('VISION-V2');
        expect(refreshed).not.toContain('VISION-V1');
        expect(refreshed).toContain('- 10:00 — R120 progress');
        expect(refreshed).toContain('### Autosave\n\n- 2026-10-25T10:00:00.000Z — turn end: R120 record\n');
        expect(third.endsWith('Fresh continue.')).toBe(true);
        await until(() => store.getRun(run.id)?.status === 'waiting');
        // The run has earlier work, so this fresh session has the brief as well (hearsay-tools/squawk#5701).
        expect(count(third, '<cezar-context id="brief">')).toBe(1);
        expect(contextLines(run.id)).toHaveLength(3);
        expect(contextLines(run.id).filter(isBrief)).toHaveLength(1);
  },
  R121: (runner) => async () => {
        const messages = native(runner);
        projectContext();
        const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner, worktree: false });
        await until(() => store.getRun(run.id)?.status === 'waiting');
        const before = messages().length;
        const text = `${HARNESS_ADAPTERS[runner]!.scenarios.baseline!} live follow-up 1584`;
        expect(manager.sendMessage(run.id, [{ type: 'text', text }])).toBe(true);
        await until(() => messages().slice(before).some((message) => message.includes('live follow-up 1584')));
        const live = messages().slice(before).find((message) => message.includes('live follow-up 1584'))!;
        expect(live).not.toContain('<cezar-context');
        expect(contextLines(run.id)).toHaveLength(1);
  },
  R122: (runner) => async () => {
        const messages = native(runner);
        projectContext();
        const workflow: WorkflowDef = { name: 'retry-1584', source: 'built-in', steps: [
          { id: 'implement', prompt: HARNESS_ADAPTERS[runner]!.scenarios['cezar-done']!, runner },
          { id: 'verify', command: 'node -e "const fs=require(\'node:fs\');if(!fs.existsSync(\'retried-1584\')){fs.writeFileSync(\'retried-1584\',\'\');process.exit(1)}"', onFail: { retry: 'implement', max: 1 } },
        ] };
        const run = manager.startRun(workflow, { task: 'retry task', runner, worktree: false });
        await until(() => ['done', 'review', 'failed'].includes(store.getRun(run.id)?.status ?? '') && !manager.isActive(run.id));
        const opening = messages().filter((message) => message.includes(handoffBlock(run.id)));
        expect(opening).toHaveLength(2);
        expect(opening[1]).toContain('A verification command failed after the previous attempt.');
        expect(prefixOf(opening[1]!)).toContain('STEP=implement');
        expect(opening.map(message => count(message, '<cezar-context id="brief">'))).toEqual([0, 1]);
        expect(contextLines(run.id)).toHaveLength(3);
        expect(contextLines(run.id).filter(isBrief)).toHaveLength(1);
  },
  R123: (runner) => async () => {
        const messages = native(runner);
        projectContext();
        const run = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[runner]!.scenarios['cezar-done']!, runner, worktree: false });
        await finished(run.id);
        store.updateStep(run.id, 'task', { status: STEP_STATUS.running, finishedAt: undefined });
        setRunStatus(store, run.id, RUN_STATUS.running, { currentStepId: 'task', finishedAt: undefined, continuationMessage: undefined });
        const before = messages().length;
        const held = vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
        await restart();
        held.mockRestore();
        await semaphore.release();
        await until(() => messages().length > before);
        const recovered = messages()[before]!;
        // Resumed restart recovery keeps resumeNotice without re-injecting <cezar-context>.
        expect(recovered).not.toContain('<cezar-context');
        expect(recovered).toContain('process restarted while you were working');
        expect(contextLines(run.id).filter(isBrief)).toEqual([]);
        await until(() => store.getRun(run.id)?.status === 'waiting');
        manager.cancel(run.id);
        await until(() => !manager.isActive(run.id));

        // Fresh-session restart recovery (`resume: false`, e.g. account switched since the previous step) still injects <cezar-context>.
        const freshRun = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[runner]!.scenarios['cezar-done']!, runner, worktree: false });
        await finished(freshRun.id);
        store.updateStep(freshRun.id, 'task', { status: STEP_STATUS.running, finishedAt: undefined, profileId: 'other-account' });
        setRunStatus(store, freshRun.id, RUN_STATUS.running, { currentStepId: 'task', finishedAt: undefined, continuationMessage: undefined, agentProfile: 'default' });
        const beforeSessionless = messages().length;
        const held2 = vi.spyOn(semaphore, 'maxParallel').mockReturnValue(0);
        await restart();
        held2.mockRestore();
        await semaphore.release();
        await until(() => messages().length > beforeSessionless);
        const sessionlessRecovered = messages()[beforeSessionless]!;
        expect(count(sessionlessRecovered, '<cezar-context id="handoff"')).toBe(1);
        expect(prefixOf(sessionlessRecovered)).toContain(handoffBlock(freshRun.id));
        expect(count(sessionlessRecovered, '<cezar-context id="brief">')).toBe(1);
        expect(sessionlessRecovered).toContain('process restarted while you were working');
  },
  R124: (runner) => async () => {
        const messages = native(runner);
        projectContext();
        const parent = manager.startRun(QUICK_TASK_WORKFLOW, { task: HARNESS_ADAPTERS[runner]!.scenarios.baseline!, runner });
        store.commitDelegation([{ id: parent.id, delegation: { role: 'root', permissions: ['spawn', 'wait'], receipts: [] } }]);
        await until(() => store.getRun(parent.id)?.status === 'waiting');
        const child = await worker(parent.id, HARNESS_ADAPTERS[runner]!.scenarios['cezar-done']!, runner);
        manager.enqueueOwnedRun(child.id);
        await until(() => messages().some((message) => message.includes(handoffBlock(child.id))));
        const opening = messages().find((message) => message.includes(handoffBlock(child.id)))!;
        const prefix = prefixOf(opening);
        expect(count(opening, '<cezar-context id="handoff"')).toBe(1);
        expect(prefix).not.toContain(handoffBlock(parent.id));
        expect(prefix).toContain('WORKER-BRIEF-1584');
        expect(prefix).toContain(`ROLE=worker RUN=${child.id}`);
        expect(prefix).not.toContain('VISION-V1');
        expect(prefix).not.toContain(`RUN=${parent.id}`);
        // The worker's inherited system prompt carries none of the parent's rendered context.
        expect(store.getRun(child.id)?.systemPrompt ?? '').not.toContain('<cezar-context');
        expect(opening).not.toContain('<cezar-context id="brief"');

        // The parent resumes the worker after its session is gone: the fresh session has the brief.
        await finished(child.id);
        for (const step of store.getRun(child.id)!.steps) store.updateStep(child.id, step.id, { sessionId: undefined });
        const text = `${HARNESS_ADAPTERS[runner]!.scenarios['cezar-done']!} Resume the worker.`;
        const createdAt = new Date().toISOString();
        // oxlint-disable-next-line cez/test-enum-literal -- conversation message kind, not WaitKind
        const request = { id: randomUUID(), senderRunId: parent.id, recipientRunId: child.id, kind: 'progress' as const, text, createdAt, requestHash: 'a'.repeat(64), state: 'accepted' as const };
        const input = { id: request.id, source: agentInputSchema.shape.source.enum.agent, parentRunId: parent.id, text, createdAt,
          conversation: { senderRunId: parent.id, recipientRunId: child.id, kind: 'progress' as const } };
        expect(manager.continueRun(child.id, { text }, true, { rootId: parent.id, state: { messages: [request], outcomes: [] }, input })).toEqual({ ok: true });
        await until(() => messages().some(message => message.includes('Resume the worker.')));
        const resumed = messages().find(message => message.includes('Resume the worker.'))!;
        expect(count(resumed, '<cezar-context id="brief">')).toBe(1);
        await finished(child.id);
        expect(contextLines(child.id).filter(isBrief)).toHaveLength(1);
  },
};

export function describeSessionContext(rows: readonly string[], suite: SessionContextSuite = { describe, it, afterEach, useWorkerWaitFixture }) {
  registerSessionContext(rows, SESSION_CONTEXT_CELLS, suite, () => vi.unstubAllEnvs());
}
