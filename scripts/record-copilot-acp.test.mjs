import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scenarios } from '../.ai/scripts/copilot-acp/scenarios.mjs';
import { test } from 'node:test';
import { agentEnv, serialize } from '../.ai/scripts/record-copilot-acp.mjs';

test('Copilot fixtures keep session links but omit paths, identities and split email addresses', () => {
  const sessionId = '971fbcba-aed9-42ca-859b-009ae53c0364';
  const frames = ['test@', 'private.invalid'].map(text => ({ from: 'agent', frame: {
    method: 'session/update', params: { sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } },
  } }));
  frames.push({ from: 'agent', frame: { result: { sessionId, cwd: '/private/repo', login: 'private-login', accountId: 123456 } } });
  const output = serialize(frames, { '/private/repo': '/repo' });
  assert.doesNotMatch(output, /private|123456|971fbcba/);
  const rows = output.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(rows[0].frame.params.sessionId);
  assert.equal(rows[0].frame.params.sessionId, rows.at(-1).frame.result.sessionId);
});

function recording(name) {
  const file = new URL(`../docs/runners/copilot-fixtures/${name}.ndjson`, import.meta.url);
  return parseRecording(name, readFileSync(file, 'utf8'));
}

function parseRecording(name, text) {
  assert.doesNotMatch(text, /cez-agent-|copilot-wire-|\/srv\/|\/tmp\/|agent_thought_chunk|github_pat_|gh[ops]_|[\w.+-]+@[\w.-]+\.[a-z]+/i);
  const rows = text.trim().split('\n').map(line => JSON.parse(line));
  assert.ok(!rows.some(row => row.incomplete), `incomplete recording: ${name}`);
  return rows;
}

test('a clean handshake and exit cannot mask an incomplete recording', () => {
  const rows = [...recording('steering').slice(0, 3), { incomplete: true }];
  const partial = rows.map(row => JSON.stringify(row)).join('\n');
  assert.throws(() => parseRecording('steering', partial), /incomplete recording: steering/);
});

test('each live probe has a parseable ACP handshake and a clean exit', () => {
  for (const name of Object.keys(scenarios)) {
    const [launch, request, response] = recording(name);
    assert.equal(launch.exit, 'exit 0', name);
    assert.equal(request.frame.method, 'initialize', name);
    assert.equal(response.frame.result.agentInfo.name, 'Copilot', name);
  }
});

test('Stop precedes load of the same session and child limits have filesystem evidence', () => {
  const frames = recording('resume').flatMap(row => row.frame ?? []);
  const stop = frames.findIndex(f => f.method === 'session/cancel');
  const load = frames.findIndex(f => f.method === 'session/load');
  assert.ok(stop > 0 && load > stop);
  assert.equal(frames[stop].params.sessionId, frames[load].params.sessionId);
  assert.ok(frames.slice(stop, load).some(f => f.result?.stopReason === 'cancelled'));
  assert.deepEqual(recording('allowlist').at(-1), { parent: false, child: false });
  assert.equal(recording('limited-background').at(-1).child, false);
});

function scratch(t) {
  const root = mkdtempSync(join(tmpdir(), 'copilot-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test('each skills run adds the late skill only after opening the session', async t => {
  const home = scratch(t);
  const late = join(home, '.copilot/skills/wire-later/SKILL.md');
  const run = async (_, action) => {
    assert.equal(existsSync(late), false);
    await action({ home, prompt: async () => {} });
    assert.equal(existsSync(late), true);
  };
  await scenarios.skills(run, home);
  await scenarios.skills(run, home);
});

test('a symlinked recorder saves partial evidence and continues without exposing the checkout', {
  skip: process.platform === 'win32' ? 'requires POSIX executable symlinks and a shebang' : false,
}, t => {
  const root = scratch(t);
  const home = join(root, 'home');
  const out = join(root, 'out');
  mkdirSync(home);
  symlinkSync(process.execPath, join(root, 'node'));
  symlinkSync(execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim(), join(root, 'git'));
  symlinkSync(new URL('./fixtures/fake-devin.mjs', import.meta.url), join(root, 'copilot'));
  const entry = join(root, 'record.mjs');
  symlinkSync(new URL('../.ai/scripts/record-copilot-acp.mjs', import.meta.url), entry);
  const result = spawnSync(process.execPath, [entry, home, out, 'steering', 'squawk'], {
    cwd: root, env: { PATH: root, HOME: root }, encoding: 'utf8', timeout: 15_000,
  });
  assert.equal(result.status, 1, result.stderr);
  const partial = readFileSync(join(out, 'steering.ndjson'), 'utf8');
  assert.match(partial, /session\/prompt/);
  assert.match(partial, /"incomplete":true/);
  assert.match(partial, /No tool call to interrupt/);
  assert.match(result.stderr, /steering: incomplete recording: No tool call to interrupt/);
  assert.match(readFileSync(join(out, 'squawk.ndjson'), 'utf8'), /\/source\/packages\/cezar\/scripts\/mock-wire-tools.mjs/);
});

test('the isolated environment passes network settings but not account or task variables', () => {
  const network = { HTTPS_PROXY: 'https://proxy.invalid', NODE_EXTRA_CA_CERTS: '/certs/ca.pem' };
  assert.deepEqual(agentEnv('/probe', { ...network, PATH: '/bin', HOME: '/user', GH_TOKEN: 'unused', HSQ_TASK_ID: 'unused' }),
    { ...network, PATH: '/bin', HOME: '/probe', TERM: 'dumb' });
});

test('settings requires the recorder’s late skill before starting a session', async t => {
  const home = scratch(t);
  const run = async (_, action) => action({ home, prompt: async () => {} });
  await assert.rejects(scenarios.settings(run, home), /Missing wire-later skill/);
  await scenarios.skills(run, home);
  await scenarios.settings(run, home);
  writeFileSync(join(home, '.copilot/skills/wire-later/SKILL.md'), 'unexpected');
  await assert.rejects(scenarios.settings(run, home), /Unexpected wire-later skill/);
});
