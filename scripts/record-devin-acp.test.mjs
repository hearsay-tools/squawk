import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os'; // test-home-read: the test asserts that no output holds it
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { formAnswer, WireClient } from '../.ai/scripts/devin-acp/client.mjs';
import { shellQuote } from '../.ai/scripts/devin-acp/scenarios.mjs';
import { accountValues, compactStreamChunks, createScrubber, REDACTED } from '../.ai/scripts/devin-acp/scrub.mjs';
import { prepareHome, record, writeNdjson } from '../.ai/scripts/record-devin-acp.mjs';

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
  const realStatus = [
    'Logged in (via Devin).',
    '  File:              /home/robin/.local/share/devin/credentials.toml',
    '  Name:              Robin Vance',
    '  Email:             robin@corp-mail.io',
    '  User ID:           user-0123456789abcdef0123456789abcdef',
    '  Organization:      Acme Rockets',
    '  Tier:              Devin Free',
    '  Plan:              Free',
    '  Team ID:           devin-team$account-fedcba9876543210fedcba9876543210',
    '  Team membership:   Approved',
  ].join('\n');
  const values = accountValues(realStatus);
  assert.ok(!values.includes('Approved'), 'status words like Approved must not be redacted');
  assert.ok(values.includes('Robin') && values.includes('Vance'), 'multi-word personal names should redact each token');
  const scrub = createScrubber({ paths: { '/home/robin': '/home/user' }, values });
  assert.equal(scrub.text('see /home/robin/x, plan Free, Approved by Robin'), 'see /home/user/x, plan Free, Approved by <redacted>');
  assert.equal(scrub.text('team devin-team$account-fedcba9876543210fedcba9876543210'), 'team <redacted>');
  const kept = ['7f7a1c1e-8a3f-4a55-9a43-0d5a0e8d7b11', 'claude-sonnet-4-5-with-extended-thinking-high-effort', 'toolu_01AbCdEfGhIjKlMn', 'subagent_general'];
  for (const text of kept) assert.equal(scrub.text(text), text);
  const token = 'abcDEF0123456789abcDEF0123456789abcDEF0123456789';
  assert.equal(scrub.text(`${token} ${token}`), '<opaque-1> <opaque-1>');
  assert.equal(scrub.frame({ result: { userId: '12', items: [{ email: 'x' }] } }).result.userId, REDACTED);
  assert.deepEqual(scrub.leaks('ACME ROCKETS wrote to jo@corp.io from /home/robin'), ['a host path', 'an account value', 'an email address']);
  const tmpScrub = createScrubber({ paths: { '/tmp/squawk-antigravity-8DIVaF/devin-rec-abc': '/work', '/tmp/squawk-antigravity-8DIVaF': '/tmp' }, values: ['Robin'] });
  assert.equal(tmpScrub.text('Hook "/tmp/squawk-antigravity-8DIV… (pre_tool)"'), 'Hook "/tmp/… (pre_tool)"');
  const scrubbedRows = tmpScrub.rows([
    { t: 1, from: 'agent', frame: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'path /tmp/squawk-anti' } } } } },
    { t: 1.1, from: 'agent', frame: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'gravity-8DIVaF/devin-rec-abc/repo/a.txt by Ro' } } } } },
    { t: 1.2, from: 'agent', frame: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'bin' } } } } },
  ]);
  assert.equal(scrubbedRows.map(row => row.frame.params.update.content.text).join(''), 'path /work/repo/a.txt by <redacted>');
});

test('a form gets one valid answer for each field', () => {
  assert.deepEqual(formAnswer({ properties: { one: { type: 'string', oneOf: [{ const: 'red' }] }, many: { type: 'array', items: { enum: ['a', 'b'] } }, free: { type: 'string' }, yes: { type: 'boolean' }, n: { type: 'integer' } } }),
    { one: 'red', many: ['a'], free: 'blue', yes: true, n: 1 });
});

test('writeNdjson splits oversized recordings on line boundaries without dropping frames', () => {
  const dir = join(root, 'split');
  mkdirSync(dir, { recursive: true });
  const rows = Array.from({ length: 6 }, (_, i) => ({ t: i, text: 'x'.repeat(20) }));
  assert.deepEqual(writeNdjson(dir, 'small.ndjson', rows, 10_000), ['small.ndjson']);
  const parts = writeNdjson(dir, 'large.ndjson', rows, 80);
  assert.deepEqual(parts, ['large.part1.ndjson', 'large.part2.ndjson', 'large.part3.ndjson']);
  const combined = parts.flatMap(part => readFileSync(join(dir, part), 'utf8').trim().split('\n').map(line => JSON.parse(line)));
  assert.deepEqual(combined, rows);
  assert.deepEqual(writeNdjson(dir, 'large.ndjson', rows.slice(0, 1), 10_000), ['large.ndjson']);
  assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('large.')).sort(), ['large.ndjson']);
});

test('retries merge into existing summary.json, recover corrupt JSON, preserve mixed CLI versions, and skip identity path leaks', async () => {
  const out = join(root, 'merge-summary');
  await record(['prompt-command', 'permission-reject'], { devin, home, out, jobs: 1, values: accountValues(STATUS) });
  const retried = await record(['permission-reject'], { devin, home, out, jobs: 1, values: accountValues(STATUS) });
  assert.deepEqual(retried.scenarios.map(row => row.name), ['prompt-command', 'permission-reject']);
  assert.equal(retried.cli, 'devin 0.0.0-fake');

  writeFileSync(join(out, 'summary.json'), `${JSON.stringify({ ...retried, cli: 'devin 0.0.0-old' }, null, 2)}\n`);
  const mixed = await record(['permission-reject'], { devin, home, out, jobs: 1, values: accountValues(STATUS) });
  assert.equal(mixed.cli, 'mixed');
  assert.deepEqual(mixed.scenarios.map(row => [row.name, row.cli]), [
    ['prompt-command', 'devin 0.0.0-old'],
    ['permission-reject', 'devin 0.0.0-fake'],
  ]);

  const corruptOut = join(root, 'corrupt-summary');
  mkdirSync(corruptOut, { recursive: true });
  writeFileSync(join(corruptOut, 'summary.json'), '{"cli":"broken');
  const recovered = await record(['missing-session'], { devin, home, out: corruptOut, jobs: 1, values: accountValues(STATUS) });
  assert.deepEqual(recovered.scenarios.map(row => row.name), ['missing-session']);
  assert.equal(JSON.parse(readFileSync(join(corruptOut, 'summary.json'), 'utf8')).scenarios.length, 1);

  const scrub = createScrubber({ paths: { '/tmp': '/tmp', '/home/robin': '/home/user' }, values: [] });
  assert.deepEqual(scrub.leaks('stored under /tmp/scratch'), []);
  assert.equal(shellQuote('/tmp/a "b" $c `d` e\'f'), '\'/tmp/a "b" $c `d` e\'\\\'\'f\'');
});

test('WireClient rejects immediately after exit and reports close({ killGroup }) outcomes accurately', async () => {
  const client = new WireClient({ command: process.execPath, args: ['-e', 'process.exit(0)'], cwd: root, env: process.env });
  await client.exited;
  await assert.rejects(() => client.request('session/prompt', {}, 5_000), /exited with code 0/);
  const script = 'const { spawn } = require("node:child_process"); spawn("sleep", ["60"], { stdio: "ignore" }); console.log(JSON.stringify({ jsonrpc: "2.0", method: "ready" })); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));';
  const alive = new WireClient({ command: process.execPath, args: ['-e', script], cwd: root, env: process.env });
  try {
    assert.ok(await alive.waitFor(frame => frame.method === 'ready', { timeoutMs: 5_000 }));
    assert.equal(await alive.close({ killGroup: false }), 'exit 0');
    assert.doesNotThrow(() => process.kill(-alive.child.pid, 0), 'child in process group should survive close({ killGroup: false })');
  } finally {
    alive.killGroup();
  }
  const stubborn = new WireClient({ command: process.execPath, args: ['-e', 'console.log(JSON.stringify({ jsonrpc: "2.0", method: "ready" })); setInterval(() => {}, 1000);'], cwd: root, env: process.env });
  try {
    assert.ok(await stubborn.waitFor(frame => frame.method === 'ready', { timeoutMs: 5_000 }));
    assert.equal(await stubborn.close({ killGroup: false, graceMs: 50 }), 'still running after stdin close');
    assert.equal(await stubborn.close({ killGroup: true, graceMs: 50 }), 'stopped by a signal');
  } finally {
    stubborn.killGroup();
  }
});

test('compactStreamChunks merges adjacent text chunks with matching non-timestamp metadata only', () => {
  const mk = (text, meta) => ({ t: 1, from: 'agent', frame: { jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text }, _meta: meta } } } });
  const compacted = compactStreamChunks([
    mk('hel', { 'cognition.ai/timestamp': '2026-01-01T00:00:01Z' }),
    mk('lo', { 'cognition.ai/timestamp': '2026-01-01T00:00:02Z' }),
    mk('child', { 'cognition.ai/timestamp': '2026-01-01T00:00:03Z', 'cognition.ai/subagent_context': { parentAgentId: 'a1b2c3d4' } }),
  ]);
  assert.equal(compacted.length, 2);
  assert.equal(compacted[0].frame.params.update.content.text, 'hello');
  assert.equal(compacted[1].frame.params.update.content.text, 'child');
});

test('committed Devin fixtures and wire doc hold no scrubbed leaks', () => {
  const fixturesDir = fileURLToPath(new URL('../docs/runners/devin-fixtures', import.meta.url));
  const wireDoc = fileURLToPath(new URL('../docs/runners/devin-wire.md', import.meta.url));
  const scrub = createScrubber({ paths: { [homedir()]: '/home/user' }, values: [] }); // test-home-read: checks committed docs hold no host home path
  const files = [
    wireDoc,
    ...readdirSync(fixturesDir).sort().map(name => join(fixturesDir, name)),
  ];
  assert.ok(files.length >= 22, 'expected wire doc plus recorded fixtures');
  for (const file of files) {
    const raw = readFileSync(file, 'utf8');
    let extra = '';
    if (file.endsWith('.ndjson')) {
      const rows = raw.trimEnd().split('\n').map(line => JSON.parse(line));
      extra = rows.map(row => row?.frame?.params?.update?.content?.text ?? '').join('');
    }
    const combined = `${raw}\n${extra}`;
    assert.deepEqual(scrub.leaks(combined), [], `${file} leaked sensitive values`);
    assert.equal(/\/(?:home\/(?!user\b)|Users\/)|\/tmp\/squawk-/.test(combined), false, `${file} leaked a host path`);
  }
});
