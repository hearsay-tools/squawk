#!/usr/bin/env node
// A stand-in for the Devin CLI in record-devin-acp.test.mjs. It leaks account data on purpose:
// an email address, an organization, a token and its home path. `--model broken` refuses each session.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const TOKEN = 'eyJhbGciOiJIUzI1NiJ9abcDEF0123456789abcDEF0123456789';
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('devin 0.0.0-fake'); process.exit(0); }
if (args.includes('status')) { console.log('Logged in.\n  Email: robin@corp-mail.io\n  Organization: Acme Rockets\n  Credentials path: /nowhere'); process.exit(0); }

const send = frame => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
const update = (sessionId, body) => send({ method: 'session/update', params: { sessionId, update: body } });
const say = (sessionId, text) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const permission = new Map();
let asked = 0;
let stopTurn;

function runTurn(id, { sessionId, prompt: [{ text }] }) {
  const line = /nothing else: (.*)/.exec(text)?.[1];
  const done = () => { say(sessionId, `DONE by robin@corp-mail.io of Acme Rockets in ${process.env.HOME}`); send({ id, result: { stopReason: 'end_turn' } }); };
  if (!line) return done();
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'call-1', title: line });
  const request = `permission-${++asked}`;
  permission.set(request, optionId => {
    if (optionId !== 'yes') return done();
    const child = spawn('sh', ['-c', `exec ${line}`]);
    stopTurn = () => { child.removeAllListeners(); child.kill(); send({ id, result: { stopReason: 'cancelled' } }); };
    child.on('exit', done);
  });
  send({ id: request, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'call-1' }, options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Deny', kind: 'reject_once' }] } });
}

const handlers = {
  initialize: id => send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, _meta: { mcpConfigPath: `${process.env.HOME}/mcp.json` } } }),
  'session/new': id => {
    if (args.includes('broken')) return send({ id, error: { code: -32000, message: 'Refused for robin@corp-mail.io' } });
    send({ method: '_cognition.ai/account', params: { sessionId: 'quiet-fox', plan: 'Acme special', limit: 5 } });
    send({ id, result: { sessionId: 'quiet-fox', orgId: 'org-1234567890', _meta: { note: `token ${TOKEN}` } } });
  },
  'session/prompt': runTurn,
  'session/cancel': () => stopTurn?.(),
};
createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params, result } = JSON.parse(line);
  if (permission.has(id)) return permission.get(id)(result.outcome.optionId);
  if (handlers[method]) return handlers[method](id, params);
  if (id !== undefined) send({ id, error: { code: -32601, message: 'Method not found' } });
});
