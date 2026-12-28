import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scenarios } from '../.ai/scripts/copilot-acp/scenarios.mjs';
import { test } from 'node:test';
import { serialize } from '../.ai/scripts/record-copilot-acp.mjs';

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
  const text = readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /cez-agent-|copilot-wire-|\/srv\/|\/tmp\/|agent_thought_chunk|github_pat_|gh[ops]_|[\w.+-]+@[\w.-]+\.[a-z]+/i);
  return text.trim().split('\n').map(line => JSON.parse(line));
}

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
