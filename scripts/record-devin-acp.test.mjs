import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os'; // test-home-read: the test asserts that no output holds it
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formAnswer } from '../.ai/scripts/devin-acp/client.mjs';
import { accountValues, createScrubber, REDACTED } from '../.ai/scripts/devin-acp/scrub.mjs';
import { prepareHome, record } from '../.ai/scripts/record-devin-acp.mjs';

const devin = fileURLToPath(new URL('./fixtures/fake-devin.mjs', import.meta.url));
const STATUS = 'Logged in.\n  Email: robin@corp-mail.io\n  Organization: Acme Rockets\n  Plan: Free\n  Credentials path: /home/robin/credentials.toml';
let root;
let home;
before(() => { root = mkdtempSync(join(tmpdir(), 'record-devin-acp-')); home = join(root, 'home'); prepareHome(home); });
after(() => rmSync(root, { recursive: true, force: true }));

test('a recording saves every frame and no account data', async () => {
  const out = join(root, 'out');
  const summary = await record(['prompt-command', 'permission-reject'], { devin, home, out, jobs: 2, values: accountValues(STATUS) });
  assert.deepEqual(summary.scenarios.map(row => [row.name, row.ok, row.notes['permission requests'], row.notes['command ran']]), [
    ['prompt-command', true, 1, true],
    ['permission-reject', true, 1, false],
  ]);
  assert.deepEqual(readdirSync(out).sort(), ['permission-reject.ndjson', 'prompt-command.ndjson', 'summary.json']);
  const saved = readdirSync(out).map(file => readFileSync(join(out, file), 'utf8')).join('');
  for (const secret of ['robin', 'corp-mail', 'Acme', 'eyJhbGci', 'org-1234567890', home, homedir(), tmpdir()]) assert.ok(!saved.includes(secret), `the recording holds ${secret}`); // test-home-read: compares only
  const frames = readFileSync(join(out, 'prompt-command.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(frames[0].frame.method, 'initialize');
  assert.ok(frames.every(({ frame }) => frame.jsonrpc === '2.0'));
  assert.deepEqual(frames.find(({ frame }) => frame.method === '_cognition.ai/account').frame.params, { sessionId: 'quiet-fox', plan: REDACTED, limit: 5 });
});

test('a scenario that fails is reported, scrubbed, and does not stop the others', async () => {
  const { scenarios } = await record(['prompt-edit', 'missing-session'], { devin, home, model: 'broken', out: join(root, 'failed'), jobs: 1, values: accountValues(STATUS) });
  assert.deepEqual(scenarios.map(row => [row.name, row.ok, row.error]), [
    ['prompt-edit', false, 'session/new failed: Refused for <redacted>'],
    ['missing-session', true, undefined],
  ]);
});

test('Stop ends the prompt and the recorder leaves no command behind', async () => {
  const { scenarios: [row] } = await record(['cancel'], { devin, home, out: join(root, 'cancel'), jobs: 1, values: [] });
  assert.equal(row.ok, true, row.error);
  assert.deepEqual([row.notes['stopped prompt'], row.notes['command left running'], row.notes['next prompt']], ['cancelled', false, 'end_turn']);
});

test('the scrubber keeps ids, models and commits a reader needs and hides the rest', () => {
  const scrub = createScrubber({ paths: { '/home/robin': '/home/user' }, values: accountValues(STATUS) });
  assert.deepEqual(accountValues(STATUS), ['robin@corp-mail.io', 'robin@corp-mail.io', 'Acme Rockets', 'Acme Rockets']);
  assert.equal(scrub.text('see /home/robin/x, plan Free'), 'see /home/user/x, plan Free');
  const kept = ['7f7a1c1e-8a3f-4a55-9a43-0d5a0e8d7b11', 'claude-sonnet-4-5-with-extended-thinking-high-effort', 'toolu_01AbCdEfGhIjKlMn', 'subagent_general'];
  for (const text of kept) assert.equal(scrub.text(text), text);
  const token = 'abcDEF0123456789abcDEF0123456789abcDEF0123456789';
  assert.equal(scrub.text(`${token} ${token}`), '<opaque-1> <opaque-1>');
  assert.equal(scrub.frame({ result: { userId: '12', items: [{ email: 'x' }] } }).result.userId, REDACTED);
  assert.deepEqual(scrub.leaks('ACME ROCKETS wrote to jo@corp.io from /home/robin'), ['a host path', 'an account value', 'an email address']);
});

test('a form gets one valid answer for each field', () => {
  assert.deepEqual(formAnswer({ properties: { one: { type: 'string', oneOf: [{ const: 'red' }] }, many: { type: 'array', items: { enum: ['a', 'b'] } }, free: { type: 'string' }, yes: { type: 'boolean' }, n: { type: 'integer' } } }),
    { one: 'red', many: ['a'], free: 'blue', yes: true, n: 1 });
});
