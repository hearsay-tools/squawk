// real-clock: fixed dates are stored in events, never compared with now.
import '../core-registries.testkit.ts';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brotliCompressSync } from 'node:zlib';
import type { TaskHistoryEntry, TaskHistoryReadRequest } from '@open-mercato/cezar-contract/task-history';
import { makeRunRecord, RUN_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readConversation } from './conversation-history.ts';
import { readConversationPage, searchConversation } from './conversation-search.ts';
import { clearDecodedHistoryCache, historyPaths } from './history-file.ts';
import type { RunRecord } from './store.ts';

const ID = 'run-1';
const AT = '2098-01-01T00:00:00.000Z';
const WORKER = '11111111-1111-4111-8111-111111111111';
const PARENT = '22222222-2222-4222-8222-222222222222';
const run = makeRunRecord({ id: ID, task: 'Build the settings page', createdAt: AT, status: RUN_STATUS.waiting }) as RunRecord;

let dataDir: string;
let paths: ReturnType<typeof historyPaths>;
let seq: number;
beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'hsq-conversation-'));
  mkdirSync(join(dataDir, 'runs'));
  paths = historyPaths(dataDir, ID);
  seq = 0;
});
afterEach(() => {
  clearDecodedHistoryCache();
  rmSync(dataDir, { recursive: true, force: true });
});

/** Saves one event and returns its number. */
function save(event: Record<string, unknown>): number {
  appendFileSync(paths.plain, `${JSON.stringify({ ...event, seq: ++seq, ts: AT })}\n`);
  return seq;
}
const user = (text: string) => save({ type: 'user-message', text });
const item = (type: string, value: Record<string, unknown>) => save({ type, item: { id: `item-${seq}`, ...value } });
const reply = (text: string, extra: Record<string, unknown> = {}) => item('item.completed', { kind: 'message', role: 'assistant', text, ...extra });
const read = (request: TaskHistoryReadRequest = {}, of: RunRecord = run) => readConversationPage(dataDir, of, request);
const search = (query: string, extra: Record<string, unknown> = {}) => searchConversation(dataDir, run, { query, ...extra });
const said = (entries: readonly Pick<TaskHistoryEntry, 'speaker' | 'text'>[]) => entries.map(entry => `${entry.speaker}: ${entry.text}`);

describe('what the conversation holds', () => {
  it('shows each message once, in order, and keeps the same text from two turns', async () => {
    user('Go on');
    save({ type: 'turn.started' });
    save({ type: 'text', text: 'First half. ' });
    save({ type: 'text', text: 'Second half.' });
    reply('First half. Second half.');
    user('Go on');
    save({ type: 'text', text: 'Only v1.' });
    expect(said((await read()).entries)).toEqual([
      'user: Build the settings page', 'user: Go on', 'assistant: First half. Second half.', 'user: Go on', 'assistant: Only v1.',
    ]);
  });

  it('leaves out reasoning, nested agents and tools, and adds only tools and errors on request', async () => {
    item('item.completed', { kind: 'reasoning', text: 'SECRET thought' });
    reply('SECRET nested', { parentItemId: 'task-1' });
    save({ type: 'text', text: 'SECRET nested v1', parentItemId: 'task-1' });
    // oxlint-disable-next-line cez/test-enum-literal -- a runner's tool item status, not a run status
    item('item.completed', { kind: 'tool', name: 'Bash', title: 'SECRET nested tool', status: 'completed', parentItemId: 'task-1' });
    // oxlint-disable-next-line cez/test-enum-literal -- a runner's tool item status, not a run status
    save({ type: 'item.started', item: { id: 'tool-1', kind: 'tool', name: 'Bash', input: { command: 'npm test' }, status: 'running' } });
    save({ type: 'tool-call', id: 'tool-1', tool: 'Bash', input: { command: 'npm test' } });
    // oxlint-disable-next-line cez/test-enum-literal -- a runner's tool item status, not a run status
    save({ type: 'item.completed', item: { id: 'tool-1', kind: 'tool', name: 'Bash', title: 'Ran npm test', output: '3 passed', status: 'completed' } });
    save({ type: 'tool-result', toolCallId: 'tool-1', result: '3 passed' });
    save({ type: 'user-message', text: '', images: ['/runs/run-1/images/SECRET.png'] });
    save({ type: 'error', message: 'Provider down' });
    save({ type: 'session.error', message: 'Provider down' });

    expect(said((await read()).entries)).toEqual(['user: Build the settings page', 'user: Attachments without text']);
    const withTools = (await read({ includeTools: true })).entries;
    expect(said(withTools)).toEqual([
      'user: Build the settings page', 'assistant: Bash\n{"command":"npm test"}', 'tool: Ran npm test (completed)\n3 passed',
      'user: Attachments without text', 'squawk: Provider down',
    ]);
    expect((await search('SECRET', { includeTools: true })).matches).toEqual([]);
    expect((await search('3 passed')).matches).toEqual([]);
    expect((await search('3 passed', { includeTools: true })).matches).toMatchObject([{ kind: 'tool-result' }]);
  });

  it('says that a nested agent ran, without what it answered', async () => {
    const task = { id: 'task-1', kind: 'tool', name: 'Task', toolKind: 'task', title: 'Task: Audit auth flow' };
    save({ type: 'item.started', item: { ...task, input: { prompt: 'Audit it' } } });
    save({ type: 'item.completed', item: { ...task, output: 'SECRET nested answer' } });
    user('Again');
    save({ type: 'tool-call', id: 'v1-task', tool: 'Agent', input: { prompt: 'Audit it again' } });
    save({ type: 'tool-result', toolCallId: 'v1-task', result: 'SECRET nested v1 answer' });
    const { entries } = await read({ includeTools: true });
    expect(entries.map(entry => entry.kind)).toEqual(['message', 'tool-call', 'tool-result', 'message', 'tool-call', 'tool-result']);
    expect(JSON.stringify(entries)).not.toContain('SECRET');
    expect((await search('SECRET', { includeTools: true })).matches).toEqual([]);
  });

  it('hides the answer of a nested agent that failed', async () => {
    save({ type: 'item.completed', item: { id: 'task-1', kind: 'tool', name: 'Agent', toolKind: 'task', title: 'Agent: Audit', error: 'SECRET nested failure' } });
    const { entries } = await read({ includeTools: true, after: 0 });
    expect(entries).toMatchObject([{ kind: 'tool-result' }]);
    expect(JSON.stringify(entries)).not.toContain('SECRET');
  });

  it('uses what a runner saved about a tool after the tool ended', async () => {
    const child = { id: 'child-1', kind: 'tool', name: 'Bash', title: 'SECRET child', input: { command: 'SECRET' } };
    const own = { id: 'own-1', kind: 'tool', name: 'Read', title: 'Read a.ts' };
    save({ type: 'turn.started' });
    for (const value of [child, own]) { save({ type: 'item.started', item: value }); save({ type: 'item.completed', item: value }); }
    save({ type: 'turn.completed' });
    user('Next');
    save({ type: 'item.updated', late: true, item: { ...child, parentItemId: 'task-1', output: 'SECRET' } });
    save({ type: 'item.updated', late: true, item: { ...own, output: 'late contents' } });
    const { entries } = await read({ includeTools: true, after: 0 });
    expect(entries.map(entry => entry.kind)).toEqual(['tool-call', 'tool-result', 'message']);
    expect(entries[1]?.text).toContain('late contents');
    expect(JSON.stringify(entries)).not.toContain('SECRET');
  });

  it('reads v1 tool events of a turn that has no v2 items', async () => {
    save({ type: 'tool-call', id: 'a', tool: 'Read', input: { path: 'a.ts' } });
    save({ type: 'tool-result', toolCallId: 'a', result: 'contents' });
    expect(said((await read({ includeTools: true, after: 0 })).entries)).toEqual(['assistant: Read\n{"path":"a.ts"}', 'tool: contents']);
  });

  it('names other agents, shows one message per delivery and hides Squawk notices', async () => {
    const message = { id: '33333333-3333-4333-8333-333333333333', senderRunId: PARENT, recipientRunId: WORKER, senderSquawkCode: '0814', kind: 'progress', text: 'Use the new API', createdAt: AT, requestHash: 'a'.repeat(64), state: 'accepted' };
    save({ type: 'conversation-message', message, delivery: 'queued' });
    save({ type: 'conversation-message', message, delivery: 'delivered' });
    save({ type: 'conversation-message', message: { ...message, id: '44444444-4444-4444-8444-444444444444', senderRunId: WORKER, recipientRunId: PARENT, text: 'Done with it' }, delivery: 'queued' });
    const input = { parentRunId: PARENT, text: 'Also add a test', createdAt: AT };
    // oxlint-disable-next-line cez/test-enum-literal -- who sent an agent input, not a wait or run value
    save({ type: 'agent-input', input: { ...input, id: '55555555-5555-4555-8555-555555555555', source: 'agent' } });
    save({ type: 'agent-input', input: { ...input, id: '66666666-6666-4666-8666-666666666666', source: 'lifecycle', text: 'Call squawk_done' } });
    save({ type: 'human-input-delivered', askSeq: 1, source: 'parent', answer: 'Also add a test', projectionId: 'ask-closed:1:55555555-5555-4555-8555-555555555555' });
    save({ type: 'human-input-delivered', askSeq: 2, source: 'parent', answer: 'Option B' });
    const { entries } = await readConversationPage(dataDir, { ...run, id: WORKER } as RunRecord, {}).then(async page => {
      // The transcript belongs to the worker, so the sender of its own message is the worker.
      expect(page.history.state).toBe('unavailable');
      renameSync(paths.plain, historyPaths(dataDir, WORKER).plain);
      return readConversationPage(dataDir, { ...run, id: WORKER } as RunRecord, {});
    });
    expect(entries.slice(1).map(({ speaker, from, to, text }) => [speaker, from ?? to, text])).toEqual([
      ['agent', '@0814', 'Use the new API'], ['assistant', PARENT, 'Done with it'], ['agent', PARENT, 'Also add a test'], ['agent', 'supervisor', 'Option B'],
    ]);
  });

  it('shows a question with its options before the answer', async () => {
    save({ type: 'ask.requested', requestId: 'q', context: 'Two ways', questions: [{ header: 'Plan', question: 'Which?', options: [{ label: 'A', description: 'fast' }, { label: 'B' }] }] });
    user('Accept all');
    expect(said((await read({ after: 0 })).entries)).toEqual(['assistant: Two ways\nWhich?\n- A: fast\n- B', 'user: Accept all']);
  });

  it('joins messages added while the task was queued to the first prompt', async () => {
    const queued = { ...run, status: RUN_STATUS.queued, queuedMessages: [{ id: 'm', text: 'And dark mode', createdAt: AT }] } as unknown as RunRecord;
    expect(await read({}, queued)).toMatchObject({ history: { state: 'complete' }, entries: [{ number: 0, text: 'Build the settings page\n\nAnd dark mode' }] });
  });
});

describe('search', () => {
  it('finds literal text in any case, the first prompt and old messages included', async () => {
    const old = user('We agreed on (a|b).* only');
    for (let index = 0; index < 300; index += 1) reply(`Filler ${index}`);
    expect((await search('SETTINGS PAGE')).matches).toMatchObject([{ number: 0, speaker: 'user', at: AT }]);
    expect((await search('AGREED ON (A|B).*')).matches).toMatchObject([{ number: old }]);
    expect(await search('never said')).toEqual({ taskId: ID, history: { state: 'complete' }, matches: [] });
  });

  it('limits matches and continues after the last one', async () => {
    const numbers = Array.from({ length: 5 }, () => user('needle'));
    const first = await search('needle', { limit: 2 });
    expect(first).toMatchObject({ next: numbers[1] });
    const rest = await search('needle', { limit: 3, after: first.next });
    expect(rest.matches.map(match => match.number)).toEqual(numbers.slice(2));
    expect(rest.next).toBeUndefined();
  });

  it('cuts a long message around the match without splitting a character', async () => {
    user(`${'😀'.repeat(400)}İ needle ${'😀'.repeat(400)}`);
    const [match] = (await search('NEEDLE')).matches;
    expect(match!.excerpt).toContain('needle');
    expect(match!.excerpt.length).toBeLessThanOrEqual(302);
    expect(() => encodeURIComponent(match!.excerpt)).not.toThrow();
  });

  it('reads compressed history', async () => {
    user('Only in the archive');
    writeFileSync(paths.compressed, brotliCompressSync(readFileSync(paths.plain)));
    rmSync(paths.plain);
    expect(await search('in the ARCHIVE')).toMatchObject({ history: { state: 'complete' }, matches: [{ number: 1 }] });
  });
});

describe('the first prompt', () => {
  const queued = (text: string, createdAt: string) => ({ id: text, text, createdAt });
  const LATER = '2098-01-02T00:00:00.000Z';

  it('holds the messages that waited for the first start, and none that came later', async () => {
    user('Continue.\n\nMessages sent while this task waited:\n\nlater');
    const started = { ...run, startedAt: '2098-01-01T12:00:00.000Z', queuedMessages: [queued('early', AT), queued('later', LATER)] };
    expect((await read({ around: 0 }, started)).entries[0]).toMatchObject({ number: 0, text: 'Build the settings page\n\nearly' });
  });

  it('stays the original when the task is edited while a Continue waits', async () => {
    user('Go on');
    const edited = { ...run, startedAt: AT, task: 'Edited task', continuationMessage: { ...queued('Continue.', LATER), task: run.task } };
    expect((await read({ around: 0 }, edited)).entries[0]).toMatchObject({ number: 0, text: run.task });
  });
});

describe('reading', () => {
  it('gives a reply its number only when the running turn has saved it in its last form', async () => {
    const running = { ...run, status: RUN_STATUS.running } as RunRecord;
    user('Go on');
    save({ type: 'turn.started' });
    save({ type: 'text', text: 'The reply.' });
    expect(said((await read({ after: 0 }, running)).entries)).toEqual(['user: Go on']);
    const number = reply('The reply.');
    expect((await read({ after: 1 }, running)).entries).toMatchObject([{ number, text: 'The reply.' }]);
    save({ type: 'turn.completed' });
    expect((await read({ after: 1 }, running)).entries).toMatchObject([{ number, text: 'The reply.' }]);
  });

  it('shows a reply once when the user writes during the turn', async () => {
    save({ type: 'turn.started' });
    save({ type: 'text', text: 'The reply.' });
    user('One more thing');
    const number = reply('The reply.');
    save({ type: 'turn.completed' });
    const { entries } = await read({ after: 0 });
    expect(said(entries)).toEqual(['user: One more thing', 'assistant: The reply.']);
    expect(entries.at(-1)).toMatchObject({ number });
  });

  it('shows a reply that has one form only after its turn ends', async () => {
    const running = { ...run, status: RUN_STATUS.running } as RunRecord;
    save({ type: 'turn.started' });
    const number = save({ type: 'text', text: 'Only v1.' });
    save({ type: 'turn.completed' });
    expect((await read({ after: 0 }, running)).entries).toMatchObject([{ number, text: 'Only v1.' }]);
  });

  it('pages back from the latest entries, and a number keeps its meaning while the task goes on', async () => {
    for (let index = 1; index <= 9; index += 1) user(`message ${index}`);
    const latest = await read({ maxChars: 27 });
    expect(said(latest.entries)).toEqual(['user: message 7', 'user: message 8', 'user: message 9']);
    expect(latest).toMatchObject({ older: 7 });
    expect(latest.newer).toBeUndefined();
    const before = await read({ before: latest.older, maxChars: 27 });
    user('message 10');
    expect(await read({ before: latest.older, maxChars: 27 })).toEqual(before);
    expect(said(before.entries)).toEqual(['user: message 4', 'user: message 5', 'user: message 6']);
    expect(before).toMatchObject({ older: 4, newer: 6 });
  });

  it('opens the exchange around a number, and the nearest one when the number holds no message', async () => {
    for (let index = 1; index <= 9; index += 1) user(`message ${index}`);
    const page = await read({ around: 5, maxChars: 27 });
    expect(said(page.entries)).toEqual(['user: message 4', 'user: message 5', 'user: message 6']);
    expect(page).toMatchObject({ older: 4, newer: 6 });
    expect((await read({ around: 5_000, maxChars: 9 })).entries).toMatchObject([{ number: 9 }]);
  });

  it('pages forward to the end', async () => {
    for (let index = 1; index <= 5; index += 1) user(`message ${index}`);
    const page = await read({ after: 1, maxChars: 18 });
    expect(page).toMatchObject({ entries: [{ number: 2 }, { number: 3 }], older: 2, newer: 3 });
    expect((await read({ after: page.newer, maxChars: 18 })).newer).toBeUndefined();
  });

  it('cuts a message that is over the limit and says how long it is', async () => {
    const number = user('x'.repeat(500));
    const page = await read({ around: number, maxChars: 100 });
    expect(page.entries).toMatchObject([{ number, text: 'x'.repeat(100), fullLength: 500 }]);
  });
});

describe('history that cannot be read whole', () => {
  it('tells missing, unreadable and damaged history from no matches', async () => {
    expect(await search('absent')).toMatchObject({ history: { state: 'unavailable' }, matches: [] });
    writeFileSync(paths.compressed, 'not brotli');
    expect(await search('settings')).toMatchObject({ history: { state: 'unavailable' }, matches: [{ number: 0 }] });
    rmSync(paths.compressed);
    user('kept');
    appendFileSync(paths.plain, '{"type":"user-message","text":"torn\n');
    user('also kept');
    expect(await search('kept')).toMatchObject({ history: { state: 'incomplete' }, matches: [{}, {}] });
  });

  it('calls a missing transcript complete only for a task that never started', async () => {
    const queued = { ...run, status: RUN_STATUS.queued } as RunRecord;
    expect((await read({}, queued)).history).toEqual({ state: 'complete' });
    expect((await read({}, { ...queued, startedAt: AT })).history).toMatchObject({ state: 'unavailable' });
  });

  it('reports an older transcript that Squawk set aside', async () => {
    user('new');
    writeFileSync(`${paths.compressed}.corrupt`, 'old');
    expect((await read()).history).toMatchObject({ state: 'incomplete' });
  });

  it('stops at the time limit and on abort', async () => {
    user('one');
    expect(await readConversation(dataDir, run, () => true, { timeoutMs: -1 })).toMatchObject({ state: 'incomplete' });
    await expect(readConversation(dataDir, run, () => true, { signal: AbortSignal.abort() })).rejects.toThrow();
  });
});
