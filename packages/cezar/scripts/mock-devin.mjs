#!/usr/bin/env node
// Devin CLI ACP v1 mock. Shared scenarios own content; this module owns native Devin CLI flags and ACP framing.
import readline from 'node:readline';
import { appendFileSync, closeSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { lifecycleCall, ciPrompt, toolPrompt, probeCiTool } from './mock-ci-tool.mjs';
import { scenarioFor, play } from './mock-scenario.mjs';
import { withoutSessionContextParts } from './mock-session-context.mjs';
import { loadControls } from './mock-controls.mjs';
import { waitForRelease } from './mock-lifecycle.mjs';
import { answerNudge } from './mock-nudge.mjs';
import { PI_FAILURES } from './mock-provider-failures.mjs';
function devinStorePath() {
  if (process.env.HSQ_MOCK_DEVIN_SESSIONS_FILE) return process.env.HSQ_MOCK_DEVIN_SESSIONS_FILE;
  if (process.env.HSQ_MOCK_ARGS_FILE) return `${process.env.HSQ_MOCK_ARGS_FILE}.devin-sessions.json`;
  return undefined;
}
function readDevinStore(path) {
  try { const store = JSON.parse(readFileSync(path, 'utf8')); if (store?.sessions) return store; } catch { /* absent */ }
  return { seq: 0, sessions: {} };
}
function saveSession(id) {
  const path = devinStorePath();
  if (!path) return;
  const store = readDevinStore(path);
  store.sessions[id] = { id };
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(store));
}
function knownSession(id) {
  if (id === 'missing-session-id' || id === 'unknown-id') return false;
  const path = devinStorePath();
  if (!path) return true;
  return existsSync(path) && Boolean(readDevinStore(path).sessions[id]);
}
import { SKILL_TOKEN } from './mock-skill-trigger.mjs';

if (process.argv.includes('--version') || process.argv.includes('-V')) {
  console.log('devin 3000.18.13 (mock)');
  process.exit(0);
}
if (process.argv.includes('auth') && process.argv.includes('status')) {
  if (process.env.HSQ_MOCK_DEVIN_LOGGED_OUT === '1') {
    console.log('Not logged in.\n  Credentials path: /home/probe/.local/share/devin/credentials.toml\nRun `devin auth login` to authenticate.');
  } else {
    console.log('Logged in (via Devin).\n\nAccount:\n  Tier:              Devin Max');
  }
  process.exit(0);
}
if (process.argv.includes('skills') && process.argv.includes('list')) {
  const { mockSkillList } = await import('./mock-skill-list.mjs');
  console.log(JSON.stringify(mockSkillList('devin')));
  process.exit(0);
}

const { failureControl, delivery } = await loadControls({
  failure: ['provider', 'unread'],
  delivery: ['reject', 'hold-ack', 'hold-steer-ack', 'hold-response'],
});

const write = frame => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
const reply = (id, result) => write({ id, result });

let sessionId = 'mock-devin-session';
let mintedId;
let active;
let sessionParams = {};
const steers = [];
let serverId = 0;
const pending = new Map();
let ignoreEof = false;

const recordedArgs = process.argv.slice(2);
if (process.env.HSQ_MOCK_ARGS_FILE) appendFileSync(process.env.HSQ_MOCK_ARGS_FILE, `${JSON.stringify(recordedArgs)}\n`);

const update = value => write({ method: 'session/update', params: { sessionId, update: value } });
const content = (sessionUpdate, text) => update({ sessionUpdate, content: { type: 'text', text } });
const request = (method, params, nativeId) => new Promise(resolve => {
  const id = nativeId ?? `agent-${++serverId}`;
  pending.set(id, resolve);
  write({ id, method, params });
});

const DEFAULT_CONFIG_OPTIONS = [
  {
    id: 'mode', name: 'Session Mode', category: 'mode', type: 'select', currentValue: 'accept-edits',
    options: [
      { value: 'accept-edits', name: 'Code' },
      { value: 'smart', name: 'Smart' },
      { value: 'ask', name: 'Ask' },
      { value: 'plan', name: 'Plan' },
      { value: 'bypass', name: 'Bypass Permissions' },
    ],
  },
  {
    id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'swe-2-high',
    options: [
      { value: 'swe-2-high', name: 'SWE-2 High' },
      { value: 'swe-2-1-medium', name: 'SWE-2.1 Medium' },
      { value: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
    ],
  },
  {
    id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select', currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'XHigh' },
      { value: 'max', name: 'Max' },
    ],
  },
];

const context = {
  runner: 'devin',
  session: {},
  nativeFailureControl: Boolean(failureControl),
  lifecycle: ([name, args]) => lifecycleCall('devin', sessionParams, name, args),
  toolPrompt: text => toolPrompt('devin', sessionParams, text),
  ciPrompt: text => ciPrompt('devin', sessionParams, text),
  async crash(text) {
    const { crashWithStderr } = await import('./mock-runner-crash.mjs');
    if (crashWithStderr(text, '{"jsonrpc":"2.0","method":"session/update')) await new Promise(() => {});
  },
};

function echoSteers(turn) {
  while (steers.length) {
    const steered = steers.shift();
    if (steered && !turn.cancelled) content('agent_message_chunk', steered.startsWith('/probe-') ? `${SKILL_TOKEN} ${steered}` : `Steered: ${steered}`);
  }
}

function encoder(turn) {
  return {
    open() {},
    text: ({ parts }) => { for (const part of parts) content('agent_message_chunk', part); },
    reasoning: ({ text }) => content('agent_thought_chunk', text),
    toolStart: ({ call }) => update({
      sessionUpdate: 'tool_call',
      toolCallId: call.id,
      title: call.name,
      kind: call.name === 'bash' ? 'execute' : call.name === 'read' ? 'read' : 'other',
      status: 'in_progress',
      rawInput: call.input,
      _meta: { 'cognition.ai/inferenceToolName': call.name === 'bash' ? 'exec' : call.name },
    }),
    toolEnd: ({ call }) => update({
      sessionUpdate: 'tool_call_update',
      toolCallId: call.id,
      status: call.isError ? 'failed' : 'completed',
      rawOutput: call.output,
      _meta: { 'cognition.ai/inferenceToolName': call.name === 'bash' ? 'exec' : call.name },
    }),
    progress: () => update({ sessionUpdate: 'usage_update', used: 7, size: 262000 }),
    end: ({ error } = {}) => {
      if (error) content('agent_message_chunk', `\n⚠ agent executor error: ${PI_FAILURES[error] ?? error}\n`);
      echoSteers(turn);
      turn.finishPrompt?.();
    },
    readSteers: () => { echoSteers(turn); return []; },
    closeInput: () => closeSync(0),
    child: (_step, playChild) => playChild(encoder(turn)),
    reply: ({ prompt }) => content('agent_message_chunk', `Investigating: ${prompt}`),
  };
}

const promptText = frame => withoutSessionContextParts(frame.params.prompt)
  .filter(block => block.type === 'text')
  .map(block => block.text)
  .join('\n');

const sendProbe = marker => update({ sessionUpdate: 'usage_update', used: Number(marker), size: 262000 });

function acknowledge(frame, result, text) {
  if (delivery) delivery.ack(text, () => reply(frame.id, result));
  else reply(frame.id, result);
}

function steer(frame, text) {
  steers.push(text);
  const { carrier, carrierText, frameId } = active;
  const answer = () => {
    if (!carrier) reply(frameId, { stopReason: 'end_turn' });
    else acknowledge(carrier, { stopReason: 'end_turn' }, carrierText);
  };
  if (delivery) { delivery.steerAck(text, answer); delivery.probe(sendProbe); }
  else answer();
  active.carrier = frame;
  active.carrierText = text;
}

async function policyProbe() {
  const calls = [
    { kind: 'read', title: 'Read README.md', rawInput: { path: 'README.md' }, _meta: { 'cognition.ai/inferenceToolName': 'read_file' } },
    { kind: 'execute', title: 'Ran git', rawInput: { command: 'git status --short' }, _meta: { 'cognition.ai/inferenceToolName': 'exec' } },
    { kind: 'execute', title: 'Ran pwd', rawInput: { command: 'pwd' }, _meta: { 'cognition.ai/inferenceToolName': 'exec' } },
  ];
  for (const [index, call] of calls.entries()) {
    await request('session/request_permission', {
      sessionId,
      toolCall: { toolCallId: `policy-tool-${index}`, ...call },
      options: [
        { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
        { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
      ],
    }, `policy-${index}`);
  }
}

async function permissionPrompt(text, turn) {
  const defaultPermission = text.includes('mock:permission-default');
  const malformed = text.includes('mock:approval-malformed');
  const toolCall = {
    toolCallId: 'permission-tool',
    title: defaultPermission ? 'Ran pwd' : 'Run generate_image',
    kind: defaultPermission ? 'execute' : 'other',
    rawInput: defaultPermission ? { command: 'pwd' } : {},
    _meta: { 'cognition.ai/inferenceToolName': defaultPermission ? 'exec' : 'generate_image' },
  };
  let options = [
    { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
    { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' },
  ];
  if (text.includes('one-option')) options = options.slice(0, 1);
  const responsePromise = request(
    'session/request_permission',
    { sessionId, toolCall, options: malformed ? [] : options },
    text.includes('long-id') ? 'native-id-'.repeat(64) : undefined,
  );
  if (text.includes('mock:approval-turn-end')) {
    await waitForRelease();
    content('agent_message_chunk', `Turn ended with the approval still pending.${await context.lifecycle(['squawk_done', {}])}`);
    return;
  }
  const response = await responsePromise;
  if (turn.cancelled) return;
  if (malformed) content('agent_message_chunk', `Malformed permission refused${await context.lifecycle(['squawk_done', {}])}`);
  else content('agent_message_chunk', `Approval response: ${response.outcome.optionId === 'allow-once' ? 'allow' : 'deny'}${await context.lifecycle(['squawk_done', {}])}`);
}

async function runPrompt(text, turn) {
  if (text.includes('mock:provider-unavailable')) { content('agent_message_chunk', '\n⚠ agent executor error: 503 Service Unavailable\n'); return; }
  if (process.env.HSQ_MOCK_PERMISSION_PROBE === '1') await policyProbe();
  if (/mock:(?:approval|permission-default)/.test(text)) return permissionPrompt(text, turn);
  if (text.startsWith('/probe-')) { content('agent_message_chunk', `${SKILL_TOKEN} ${text}`); return; }
  if (process.env.HSQ_MOCK_CI_PR) await probeCiTool('devin', sessionParams);
  const scenario = scenarioFor(text, context);
  const wire = encoder(turn);
  if (scenario) {
    if (scenario.name === 'no-progress' && text.includes('ignore-term')) ignoreEof = true;
    await Promise.race([play(scenario, wire), turn.cancelledPromise]);
    if (scenario.name === 'no-progress') await turn.cancelledPromise;
  } else {
    wire.text({ parts: ['Investigating: ', text] });
    const call = { id: 'read-1', name: 'read_file', input: { path: 'README.md' }, output: 'mock file' };
    wire.toolStart({ call });
    wire.toolEnd({ call });
  }
}

async function playTurn(frame, text, turn) {
  turn.finishPrompt = () => {
    if (turn.replied) return;
    turn.replied = true;
    if (!turn.cancelled) update({ sessionUpdate: 'usage_update', used: 7, size: 262000 });
    acknowledge(
      turn.carrier ?? frame,
      { stopReason: turn.cancelled ? 'cancelled' : 'end_turn', usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } },
      turn.carrierText ?? text,
    );
  };
  if (failureControl?.failure === 'unread' && failureControl.failureFor(text) === 'unread') process.exit(1);
  const held = delivery?.holdResponse(text);
  delivery?.probe(sendProbe);
  await held;
  const failure = await failureControl?.failureFor(text);
  if (failure) {
    content('agent_message_chunk', `\n⚠ agent executor error: ${PI_FAILURES[failure]}\n`);
    steers.length = 0;
  } else {
    await runPrompt(answerNudge(text), turn);
    echoSteers(turn);
  }
  turn.finishPrompt();
}

async function prompt(frame) {
  const text = promptText(frame);
  if (delivery?.rejects(text)) { write({ id: frame.id, error: { code: -32000, message: 'owned turn rejected' } }); return; }
  if (active) { steer(frame, text); return; }
  let cancel;
  const turn = {
    cancelled: false,
    cancelledPromise: new Promise(resolve => { cancel = resolve; }),
    cancel: () => { turn.cancelled = true; cancel(); },
    frameId: frame.id,
  };
  active = turn;
  try { await playTurn(frame, text, turn); }
  catch (error) { write({ id: (turn.carrier ?? frame).id, error: { code: -32603, message: error.message } }); }
  finally { active = undefined; }
}

function recorded(frame) {
  const copy = structuredClone(frame);
  for (const server of copy.params?.mcpServers ?? []) {
    if (server.type !== 'http') continue;
    server.url = 'http://127.0.0.1:0/mcp';
    server.headers = [{ name: 'Authorization', value: '<session-token>' }];
  }
  if (mintedId && copy.params?.sessionId === mintedId) copy.params.sessionId = 'mock-devin-session';
  return JSON.stringify(copy);
}

function setConfig(frame) {
  if (frame.params.configId === 'model' && frame.params.value === 'mock-invalid-model') {
    write({ id: frame.id, error: { code: -32602, message: 'Requested model is unavailable' } });
    return;
  }
  if (frame.params.configId === 'model' && frame.params.value === 'mock-no-thinking') {
    reply(frame.id, { configOptions: DEFAULT_CONFIG_OPTIONS.filter(opt => opt.id !== 'thought_level') });
    return;
  }
  if (frame.params.configId === 'model' && frame.params.value === 'mock-low-thinking') {
    reply(frame.id, {
      configOptions: DEFAULT_CONFIG_OPTIONS.map(opt =>
        opt.id === 'thought_level' ? { ...opt, options: [{ value: 'low', name: 'Low' }] } : opt),
    });
    return;
  }
  reply(frame.id, { configOptions: DEFAULT_CONFIG_OPTIONS });
}

async function handle(frame) {
  if (process.env.HSQ_MOCK_STDIN_FILE) appendFileSync(process.env.HSQ_MOCK_STDIN_FILE, `${recorded(frame)}\n`);
  if (process.env.HSQ_MOCK_ARGS_FILE) appendFileSync(process.env.HSQ_MOCK_ARGS_FILE, `${recorded(frame)}\n`);
  if (!frame.method) {
    pending.get(frame.id)?.(frame.result);
    pending.delete(frame.id);
    return;
  }
  switch (frame.method) {
    case 'initialize':
      reply(frame.id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true }, promptCapabilities: { image: true, audio: false, embeddedContext: true } },
        authMethods: [{ id: 'devin-browser', name: 'Log in with browser' }],
        agentInfo: { name: 'affogato', title: 'Devin Agent', version: '3000.18.13' },
      });
      break;
    case 'session/new':
      sessionParams = frame.params;
      sessionId = mintedId = `mock-devin-${randomUUID()}`;
      saveSession(sessionId);
      reply(frame.id, { sessionId, configOptions: DEFAULT_CONFIG_OPTIONS });
      break;
    case 'session/load':
      if (!knownSession(frame.params.sessionId)) {
        write({ id: frame.id, error: { code: -32603, message: 'session not found' } });
        break;
      }
      context.session.resumeAfterAsk = true;
      sessionParams = frame.params;
      sessionId = frame.params.sessionId;
      // Mirror real Devin CLI replay during session/load so replay suppression is exercised.
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Replayed historical turn' } });
      reply(frame.id, { configOptions: DEFAULT_CONFIG_OPTIONS });
      break;
    case 'session/set_config_option':
      setConfig(frame);
      break;
    case 'session/prompt':
      await prompt(frame);
      break;
    case 'session/cancel':
      active?.cancel();
      break;
    default:
      if (frame.id !== undefined) write({ id: frame.id, error: { code: -32601, message: `Unknown method: ${frame.method}` } });
  }
}

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', line => { void handle(JSON.parse(line)); });
lines.on('close', () => {
  active?.cancel();
  for (const resolve of pending.values()) resolve({ outcome: { outcome: 'cancelled' } });
  if (!ignoreEof) process.exit(0);
});
