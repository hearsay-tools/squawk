#!/usr/bin/env node
// The Antigravity CLI: its flags, tool names, transcripts, native question and subagents. The ACP
// session itself is mock-acp-agent.mjs.
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { afterParityPark } from './mock-scenario.mjs';
import { acpMock } from './mock-acp-agent.mjs';
import { acpSessionStore } from './mock-acp-sessions.mjs';
import { SKILL_TOKEN } from './mock-skill-trigger.mjs';

// The Antigravity CLI's identity: a bare version and a help text that lists its acp command.
if (process.argv.includes('--version')) { console.log('1.5.18'); process.exit(0); }
if (process.argv.includes('--help')) { console.log('Usage of antigravity:\n  acp  Start the Agent Client Protocol (ACP) stdio server'); process.exit(0); }
const flag = name => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
if (process.argv.includes('--login')) {
  const { mockLogin } = await import('./mock-acp-login.mjs');
  process.exit(await mockLogin(flag('--gemini-dir')));
}
if (process.argv.includes('--print=/skills')) {
  const { mockSkillList } = await import('./mock-skill-list.mjs');
  console.log(JSON.stringify(mockSkillList('antigravity')));
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: '', status: 'SUCCESS', response: '' } }));
  process.exit(0);
}
const failureText = message => `\n⚠ agent executor error: ${message}\n`;
const mock = await acpMock({
  runner: 'acp', sessionPrefix: 'mock-acp', contextSize: 1048576, skillToken: SKILL_TOKEN, failure: failureText,
  tool: (name, input) => ({ title: name, kind: 'other', rawInput: input }),
});
const { context, pending, write, reply, refuse, update, content, usage, request } = mock;
let mcpTurns = 0;
let pendingAsk;
function childTranscriptEncoder(childId, step) {
  const planned = new Map();
  return {
    open() {},
    text: ({ parts }) => appendTranscriptRows(childId, [{ step_index: ++step.n, type: 'PLANNER_RESPONSE', status: 'DONE', content: parts.join('') }]),
    reasoning: ({ text }) => appendTranscriptRows(childId, [{ step_index: ++step.n, type: 'PLANNER_RESPONSE', status: 'DONE', thinking: text }]),
    toolStart: ({ call }) => {
      const planStep = ++step.n;
      const resultStep = ++step.n;
      planned.set(call.id, resultStep);
      appendTranscriptRows(childId, [{ step_index: planStep, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: call.name === 'read' ? 'read_file' : call.name, args: call.input }] }]);
    },
    toolEnd: ({ call }) => {
      const resultStep = planned.get(call.id) ?? ++step.n;
      appendTranscriptRows(childId, [{ step_index: resultStep, type: 'GENERIC', status: call.isError ? 'ERROR' : 'DONE', content: `Created At: 2026-11-26T23:30:33+01:00\nCompleted At: 2026-11-26T23:30:34+01:00\n${call.output ?? ''}` }]);
    },
    progress() {},
    end() {},
    readSteers: () => [],
    closeInput() {},
    child: (_step, playChild) => playChild(childTranscriptEncoder(childId, step)),
    reply() {},
  };
}
/** The scenario's task call is a native subagent, whose steps the CLI writes to a transcript. */
function encoder(turn) {
  const wire = mock.encoder(turn);
  let childId;
  const childStep = { n: 0 };
  return {
    toolStart: step => {
      if (step.call.name !== 'task') { wire.toolStart(step); return; }
      childId = '9dd5e689-4ed3-4ffe-c184-fd285bcce2a8'; spawnMockSubagent(childId, step.call.id, 'Park Reviewer');
    },
    toolEnd: step => { if (step.call.name !== 'task') wire.toolEnd(step); },
    child: (step, playChild) => childId ? playChild(childTranscriptEncoder(childId, childStep)) : wire.child(step, playChild),
  };
}
const OWN_PROMPTS = new Map([
  ['mock:account-homes', accountHomes], ['mock:transcript-read', transcriptRead], ['mock:transcript-hooks', transcriptHooks], ['mock:subagent-nested', subagentNested],
]);
const permissionWaitError = () =>
  `Can't add this prompt to session ${mock.sessionId}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`;
/** CLI 1.5.14 rejects a mid-turn steer while the running prompt waits on a permission or question. */
function interceptSteer(frame, text, turn) {
  if (turn.onSteer?.(frame, text)) return true;
  if (pending.size > 0) refuse(frame.id, -32603, permissionWaitError());
  return pending.size > 0;
}
function accountHomes(frame) {
  content('agent_message_chunk', JSON.stringify({ gemini: flag('--gemini-dir'), appData: flag('--app-data-dir'), geminiHome: process.env.GEMINI_HOME, home: process.env.HOME, config: process.env.XDG_CONFIG_HOME, ssh: process.env.SSH_CONNECTION,
    addDir: flag('--add-dir') }));
  usage();
  reply(frame.id, { stopReason: 'end_turn' });
}
/** A CLI 1.5.18 turn-held subagent: spawn via invoke_subagent, child read_file in transcript,
 *  child run_command forwarded over ACP with permission, then child reply and parent summary. */
async function subagentNested(frame) {
  const childId = '7bb3c467-2cb1-4fdc-a962-db063faac0e6';
  const invokeArgs = { TypeName: 'self', Role: 'Shell Runner', Prompt: 'Read sample.txt and run echo sub-ok' };
  const invoke = { toolCallId: 'call_sub_spawn', name: 'invoke_subagent', args: invokeArgs, kind: 'other', title: 'Run invoke_subagent', rawInput: invokeArgs };
  update({ sessionUpdate: 'tool_call', ...invoke, status: 'in_progress' });
  update({ sessionUpdate: 'tool_call_update', ...invoke, status: 'completed' });
  appendTranscriptRows(frame.params.sessionId, [
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: invokeArgs }] },
    { step_index: 2, type: 'GENERIC', status: 'DONE', content: `Created At: 2026-11-26T23:30:25+01:00\nCompleted At: 2026-11-26T23:30:28+01:00\nCreated the following subagent:\n{\n  "conversationId": "${childId}"\n}` },
  ]);
  const readArgs = { Path: '/work/project/sample.txt' };
  const cmdArgs = { CommandLine: 'echo sub-ok', WaitMsBeforeAsync: 5000, toolSummary: 'Echo sub-ok command' };
  const mcpArgs = { query: 'shared' };
  const childCall = { toolCallId: `${childId}:call_child_cmd`, name: 'run_command', args: cmdArgs, kind: 'execute', title: 'echo sub-ok', rawInput: cmdArgs };
  update({ sessionUpdate: 'tool_call', ...childCall, status: 'pending' });
  const perm = await request('session/request_permission', { sessionId: mock.sessionId, toolCall: { sessionUpdate: 'tool_call', ...childCall, status: 'pending' }, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] });
  const allowed = perm.outcome?.optionId === 'allow';
  if (allowed) {
    update({ sessionUpdate: 'tool_call_update', ...childCall, status: 'in_progress' });
    update({ sessionUpdate: 'tool_call_update', ...childCall, status: 'completed', rawOutput: { output: 'sub-ok\n', exit_code: 0 }, content: [{ type: 'content', content: { type: 'text', text: 'sub-ok\n' } }] });
  } else {
    update({ sessionUpdate: 'tool_call_update', ...childCall, status: 'failed', rawOutput: { output: '' } });
  }
  const childMcp = { toolCallId: `${childId}:call_child_mcp`, name: 'mcp_demo_lookup', args: mcpArgs, kind: 'other', title: 'Run mcp_demo_lookup', rawInput: mcpArgs };
  update({ sessionUpdate: 'tool_call', ...childMcp, status: 'in_progress' });
  update({ sessionUpdate: 'tool_call_update', ...childMcp, status: 'completed' });
  const parentMcp = { toolCallId: 'call_parent_mcp', name: 'mcp_demo_lookup', args: mcpArgs, kind: 'other', title: 'Run mcp_demo_lookup', rawInput: mcpArgs };
  update({ sessionUpdate: 'tool_call', ...parentMcp, status: 'in_progress' });
  update({ sessionUpdate: 'tool_call_update', ...parentMcp, status: 'completed' });
  appendTranscriptRows(childId, [
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', thinking: 'Checking sample.txt and running echo.', tool_calls: [{ name: 'read_file', args: readArgs }, { name: 'run_command', args: cmdArgs }, { name: 'mcp_demo_lookup', args: mcpArgs }] },
    { step_index: 2, type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-11-26T23:30:33+01:00\nCompleted At: 2026-11-26T23:30:34+01:00\n1: hello from sample file' },
    { step_index: 3, type: 'GENERIC', status: allowed ? 'DONE' : 'ERROR', content: allowed ? 'Command exited with code 0.\nsub-ok\n' : 'Permission denied' },
    { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-11-26T23:30:35+01:00\nCompleted At: 2026-11-26T23:30:36+01:00\nchild-mcp-result' },
    { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', content: allowed ? 'Reported results to the parent agent.' : 'Command was denied.' },
  ]);
  appendTranscriptRows(frame.params.sessionId, [
    { step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'mcp_demo_lookup', args: mcpArgs }] },
    { step_index: 4, type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-11-26T23:30:37+01:00\nCompleted At: 2026-11-26T23:30:37+01:00\nparent-mcp-result' },
    { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: `<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-26T22:30:38Z sender=${childId} priority=MESSAGE_PRIORITY_HIGH content=${allowed ? 'sub-ok' : 'denied'}\n</SYSTEM_MESSAGE>` },
  ]);
  content('agent_message_chunk', allowed ? 'Subagent reported: sub-ok' : 'Subagent command denied');
  usage();
  reply(frame.id, { stopReason: 'end_turn', usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 } });
}
/** Appends rows to the session's Antigravity transcript file, matching the CLI 1.5.14 layout. */
function appendTranscriptRows(targetSessionId, rows) {
  const logs = join(flag('--gemini-dir') ?? '.', 'antigravity-cli', 'brain', targetSessionId, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  appendFileSync(join(logs, 'transcript_full.jsonl'), `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
}
function hookTranscriptRow(stepIndex, eventName, text) {
  return {
    step_index: stepIndex, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', status: 'DONE',
    content: `The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a ${eventName} hook:\n${text}\n</SYSTEM_MESSAGE>`,
  };
}
/** A read whose completed update carries no result, as on the CLI 1.5.14 wire; its transcript row
 *  lands after that update (cli-tool-output fixture). */
function transcriptRead(frame) {
  const args = { Path: 'notes.txt' };
  const call = { toolCallId: 'call_transcript', name: 'read_file', args, kind: 'read', title: 'File notes.txt', rawInput: args };
  update({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
  update({ sessionUpdate: 'tool_call_update', ...call, status: 'completed' });
  appendTranscriptRows(frame.params.sessionId, [
    { step_index: 0, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'read_file', args }] },
    { step_index: 1, type: 'GENERIC', status: 'DONE', content: 'Created At: 2026-11-22T21:27:12+01:00\nCompleted At: 2026-11-22T21:27:12+01:00\n1: mock transcript line' },
  ]);
  content('agent_message_chunk', 'Read notes.txt.');
  usage();
  reply(frame.id, { stopReason: 'end_turn' });
}
/** SessionStart and internal SYSTEM reminders written to transcript_full.jsonl, with no tool call. */
function transcriptHooks(frame) {
  appendTranscriptRows(frame.params.sessionId, [
    hookTranscriptRow(1, 'SessionStart', 'SQUEAL · registered at revision 0'),
    { step_index: 2, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>' },
  ]);
  content('agent_message_chunk', 'Checked hooks.');
  appendTranscriptRows(frame.params.sessionId, [hookTranscriptRow(3, 'Stop', 'Stop hook finished.')]);
  usage();
  reply(frame.id, { stopReason: 'end_turn' });
}
function authenticate(frame) {
  if (frame.params.methodId !== 'oauth-personal' || existsSync(join(flag('--gemini-dir') ?? '.', 'antigravity-cli', 'mock-login.json'))) { reply(frame.id, {}); return; }
  refuse(frame.id, -32603, 'No browser is available here (this is a remote (SSH) session, so the browser\'s sign-in redirect can\'t reach this machine). Run `agy acp --login` in a terminal on this machine, then retry; or use a Gemini API key.');
}
async function runtimeProbe(text, turn) {
  if (text === 'mock:acp-mcp-name-limit') {
    const server = mock.sessionParams.mcpServers[0];
    const response = await fetch(server.url, { method: 'POST', headers: Object.fromEntries(server.headers.map(header => [header.name, header.value])), body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    const { result } = await response.json();
    // The CLI drops a tool whose qualified name breaks its 64-character limit.
    if (++mcpTurns > 1 && result.tools.some(tool => !/^[a-zA-Z0-9_-]{1,64}$/.test(`mcp_${server.name}_${tool.name}`))) {
      content('agent_message_chunk', 'MISSING'); return true;
    }
    const toolCall = { toolCallId: `mcp-${mcpTurns}`, name: `mcp_${server.name}_squawk_ask`, title: `Run mcp_${server.name}_squawk_ask`, kind: 'other', rawInput: {} };
    update({ sessionUpdate: 'tool_call', ...toolCall, status: 'pending' });
    const answer = await request('session/request_permission', { sessionId: mock.sessionId, toolCall, options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }] });
    if (answer.outcome?.optionId !== 'allow') throw new Error('Squawk MCP permission was not trusted');
    update({ sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: 'completed', rawOutput: 'Asked' });
    content('agent_message_chunk', mcpTurns === 1 ? 'FIRST_OK' : 'SECOND_OK'); return true;
  }
  if (text === 'mock:acp-detached-command') {
    // Native harness commands lead their own sessions. A stubborn one tests the
    // runner's cleanup after the harness exits, beyond normal cancellation.
    const command = spawn(process.execPath, ['-e', `process.on('SIGTERM',()=>{}); setInterval(()=>{try{process.kill(${process.ppid},0)}catch{process.kill(process.pid,'SIGKILL')}},1000).unref(); setInterval(()=>{},1000); console.log('ready')`], { detached: true, stdio: ['ignore', 'pipe', 'ignore'] }); // stubborn-child: guarded by the test worker, to survive harness exit and prove runner cleanup.
    await once(command.stdout, 'data');
    update({ sessionUpdate: 'tool_call', toolCallId: 'foreground', title: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { pid: command.pid } });
    await turn.cancelledPromise;
    update({ sessionUpdate: 'tool_call_update', toolCallId: 'foreground', status: 'failed', rawOutput: 'Cancelled by agent' });
    return true;
  }
  if (text === 'mock:acp-runtime-workspace') {
    writeFileSync(join(mock.sessionParams.cwd, 'workspace-proof'), JSON.stringify({ processCwd: process.cwd(), sessionCwd: mock.sessionParams.cwd, additionalDirectories: mock.sessionParams.additionalDirectories }));
    return true;
  }
  if (text === 'mock:acp-eager-done') {
    content('agent_message_chunk', `Done${await context.lifecycle(['squawk_done', {}])}`); return true;
  }
  return false;
}
async function nativePrompt(text, turn) {
  if (await runtimeProbe(text, turn)) return true;
  if (text.includes('mock:hook-after-park')) { await hookAfterPark(text, turn); return true; }
  if (/\bmock:subagent(?![\w-])/.test(text)) { await subagentParity(); return true; }
  if (text.includes('mock:permission-race-')) { await permissionRacePrompt(text, turn); return true; }
  if (text.includes('mock:permission-late')) { await latePermission(turn, text.includes('mock:permission-late-error')); return true; }
  return false;
}
async function playPrompt(text, turn) {
  if (await nativePrompt(text, turn)) return true;
  // The CLI's quota refusal, verbatim from a live CLI 1.5.14 turn (hearsay-tools/squawk#4098).
  if (text.includes('mock:quota')) { content('agent_message_chunk', '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h54m9s.\n'); return true; }
  if (text.includes('mock:late-error')) {
    // A background command wakes the idle session, and that model step fails.
    content('agent_message_chunk', 'Started in the background.');
    turn.afterTurn = async () => { content('agent_message_chunk', failureText('503 Service Unavailable')); usage(); };
    return true;
  }
  if (scheduleWakeup(text)) return true;
  if (/mock:(?:ask-native|ask-bad)/.test(text)) { await askQuestion(text); return true; }
  // A resumed process holds no open question: the answer arrives as the opening prompt (or card barrier wake).
  if (context.session.resumeAfterAsk && /(?:^|:\s+)Question:\s*(?:Vitest|Node test)\s*$/m.test(text)) {
    content('agent_message_chunk', `Answer received: ${text.trim()}${await context.lifecycle(['squawk_done', {}])}`); return true;
  }
  if (text.includes('mock:acp-extended-updates')) extendedUpdates();
  return false;
}

/** Reproduces CLI 1.5.14 mid-turn steer races with permission/question waits (hearsay-tools/squawk#4181). */
async function permissionRacePrompt(text, turn) {
  const gated = text.includes('gated');
  const autoBeforeReject = text.includes('mock:permission-race-auto');
  const askRace = text.includes('mock:permission-race-ask');
  const call = { toolCallId: 'call_race', name: gated ? 'generate_image' : 'run_command',
    title: gated ? 'Run generate_image' : 'pwd', kind: gated ? 'other' : 'execute',
    rawInput: gated ? {} : { CommandLine: 'pwd' } };
  const options = [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' }];
  update({ sessionUpdate: 'tool_call', ...call, status: 'in_progress' });
  let raced = false;
  let resolvePermission;
  const permissionDone = new Promise(resolve => { resolvePermission = resolve; });
  let resolveSteer;
  const steerAccepted = new Promise(resolve => { resolveSteer = resolve; });
  turn.onSteerAccepted = () => resolveSteer();
  turn.onSteer = frame => {
    if (raced) return false;
    raced = true;
    if (askRace) {
      refuse(frame.id, -32603, permissionWaitError());
      resolvePermission({ outcome: { outcome: 'ask' } });
      return true;
    }
    if (autoBeforeReject) {
      // Incident order: permission arrives and settles before the steer's RPC rejection lands.
      void request('session/request_permission', { sessionId: mock.sessionId, toolCall: call, options }).then(answer => {
        refuse(frame.id, -32603, permissionWaitError());
        resolvePermission(answer);
      });
      return true;
    }
    if (text.includes('perm-first')) {
      // Permission frame reaches stdout before the racing steer's RPC rejection, while still open.
      void request('session/request_permission', { sessionId: mock.sessionId, toolCall: call, options }).then(resolvePermission);
      refuse(frame.id, -32603, permissionWaitError());
      return true;
    }
    // Early-rejection order: RPC rejection arrives before session/request_permission is read.
    refuse(frame.id, -32603, permissionWaitError());
    void request('session/request_permission', { sessionId: mock.sessionId, toolCall: call, options }).then(resolvePermission);
    return true;
  };
  const answer = await Promise.race([permissionDone, turn.cancelledPromise]);
  if (turn.cancelled) return;
  if (askRace) {
    update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'completed', rawOutput: { output: 'ready' } });
    await askQuestion('mock:ask-native');
    return;
  }
  const allowed = answer?.outcome?.optionId === 'allow-once';
  if (!allowed) {
    update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'failed', rawOutput: { output: '' } });
    return;
  }
  update({ sessionUpdate: 'tool_call_update', toolCallId: call.toolCallId, status: 'completed', rawOutput: { output: 'ok' } });
  if (!text.includes('no-steer-wait')) await Promise.race([steerAccepted, turn.cancelledPromise]);
  if (turn.cancelled) return;
  if (text.includes('with-done')) content('agent_message_chunk', `Race completed.${await context.lifecycle(['squawk_done', {}])}`);
}

/** The native timer stays open until it fires; this turn ends at once. */
function scheduleWakeup(text) {
  const wakeup = /mock:schedule-wakeup:(\d+)/.exec(text);
  if (!wakeup) return false;
  update({ sessionUpdate: 'tool_call', toolCallId: 'call_schedule', name: 'schedule', title: 'Run schedule', kind: 'other', status: 'in_progress', rawInput: { DurationSeconds: Number(wakeup[1]), Prompt: 'wake up' } });
  content('agent_message_chunk', 'Scheduled.');
  return true;
}
/** ask_question ends the prompt with the question as text; the next prompt is the answer. */
async function askQuestion(text) {
  const questions = text.includes('mock:ask-bad') ? [] : [{ question: 'Which test library?', options: ['(Recommended) Vitest', 'Node test'] }];
  pendingAsk = { id: 'call_ask_question', done: text.includes('mock:resume-cezar-done') };
  update({ sessionUpdate: 'tool_call', toolCallId: pendingAsk.id, name: 'ask_question', title: 'Run ask_question', kind: 'other', status: 'in_progress', rawInput: { questions } });
  update({ sessionUpdate: 'tool_call_update', toolCallId: pendingAsk.id, name: 'ask_question', status: 'pending' });
  if (!questions.length) {
    update({ sessionUpdate: 'tool_call_update', toolCallId: pendingAsk.id, status: 'failed', rawOutput: { output: 'questions must not be empty' } });
    pendingAsk = undefined;
    content('agent_message_chunk', `Malformed permission refused${await context.lifecycle(['squawk_done', {}])}`); return;
  }
  content('agent_message_chunk', '\nWhich test library?\n- [1] (Recommended) Vitest\n- [2] Node test\n');
}
async function answerAsk(text) {
  const ask = pendingAsk; pendingAsk = undefined;
  update({ sessionUpdate: 'tool_call_update', toolCallId: ask.id, status: 'completed', rawOutput: { output: text } });
  content('agent_message_chunk', `Answer received: ${text}${ask.done || context.session.resumeAfterAsk ? await context.lifecycle(['squawk_done', {}]) : ''}`);
}
function spawnMockSubagent(childId, toolCallId, role) {
  const invokeArgs = { TypeName: 'research', Role: role, Prompt: 'Review the change' };
  const invoke = { toolCallId, name: 'invoke_subagent', args: invokeArgs, kind: 'other', title: 'Run invoke_subagent', rawInput: invokeArgs };
  update({ sessionUpdate: 'tool_call', ...invoke, status: 'in_progress' });
  update({ sessionUpdate: 'tool_call_update', ...invoke, status: 'completed' });
  appendTranscriptRows(mock.sessionId, [
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'invoke_subagent', args: invokeArgs }] },
    { step_index: 2, type: 'GENERIC', status: 'DONE', content: `Created At: 2026-11-26T23:30:25+01:00\nCompleted At: 2026-11-26T23:30:28+01:00\nCreated the following subagent:\n{\n  "conversationId": "${childId}"\n}` },
  ]);
}
/** S9 & R12: turn-held native subagent whose child message stays nested in child transcript. */
async function subagentParity() {
  const childId = '8cc4d578-3dc2-4eed-b073-ec174abbd1f7';
  spawnMockSubagent(childId, 'call_sub_parity', 'Parity Reviewer');
  const wait = await context.lifecycle(['squawk_wait', { kind: 'timer', seconds: 600, note: 'Re-check the sub-agent.' }]);
  appendTranscriptRows(childId, [
    { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Child review finished.' },
  ]);
  content('agent_message_chunk', `Parent summary after child.${wait}`);
}
/** R77: a mid-turn hook in transcript_full.jsonl, a squawk_wait park, then a late hook after the park. */
async function hookAfterPark(text, turn) {
  const targetSession = mock.sessionId;
  appendTranscriptRows(targetSession, [hookTranscriptRow(1, 'PreInvocation', 'Mid-turn hook context.')]);
  const wait = await context.lifecycle(['squawk_wait', { kind: 'timer', seconds: 600, note: 'Check hook status.' }]);
  content('agent_message_chunk', `Watching.${wait}`);
  turn.afterTurn = async () => {
    await afterParityPark(text);
    appendTranscriptRows(targetSession, [hookTranscriptRow(5, 'Stop', 'Late hook processed.')]);
  };
}
/** P8: the turn ends after squawk_done; a background command then wakes the idle session, which asks. */
async function latePermission(turn, fail) {
  content('agent_message_chunk', `The turn finished before the late request.${await context.lifecycle(['squawk_done', {}])}`);
  turn.afterTurn = async () => {
    const toolCall = { toolCallId: 'call_late', name: 'generate_image', title: 'Run generate_image', kind: 'other', rawInput: {} };
    update({ sessionUpdate: 'tool_call', ...toolCall, status: 'in_progress' });
    const response = await request('session/request_permission', { sessionId: mock.sessionId, toolCall,
      options: [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' }] });
    const allowed = response?.outcome?.optionId === 'allow-once';
    // The model step after the answer fails: the CLI's failure text, then the step's usage update.
    if (fail) { content('agent_message_chunk', failureText('503 Service Unavailable')); usage(); return; }
    update({ sessionUpdate: 'tool_call_update', toolCallId: toolCall.toolCallId, status: allowed ? 'completed' : 'failed', rawOutput: { output: '' } });
    content('agent_message_chunk', `Approval response: ${allowed ? '{"reply":"once"}' : '{"reply":"reject"}'}${await context.lifecycle(['squawk_done', {}])}`);
    usage();
  };
}

function extendedUpdates() {
  content('agent_message_chunk', 'before extensions');
  update({ sessionUpdate: 'tool_call', toolCallId: 'extended-tool', title: 'Vendor tool', kind: 'vendor_extension', status: 'in_progress' });
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'extended-tool', status: 'vendor_waiting' });
  update({ sessionUpdate: 'plan', entries: [{ content: 'Vendor plan', status: 'cancelled', priority: 'high' }] });
  update({ sessionUpdate: 'usage_update', used: 3 });
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'resource_link', uri: 'file:///repo/a' } });
  update({ sessionUpdate: 123 });
  update({ sessionUpdate: 'vendor_update', value: {} });
  update({ sessionUpdate: 'tool_call', toolCallId: 'bad-tool', title: 42 });
  write({ method: 'session/update', params: { update: null } });
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'extended-tool', status: 'completed', rawOutput: 'extension survived' });
}

/** Started without the CLI's `acp` argument, the mock is a plain ACP agent that echoes the option. */
const antigravity = () => process.argv.includes('acp') || Boolean(mock.sessionParams._meta?.antigravity);
function configOptions(id, value) {
  if (id && !antigravity()) return [{ id, currentValue: value }];
  if (id === 'model' && value.startsWith('mock-')) console.error('/archive/google/genai/types.py:18270: SyntaxWarning: invalid escape sequence');
  return [{ id: 'thought_level', category: 'thought_level', currentValue: id === 'thought_level' ? value : 'medium' }];
}

mock.serve({
  hello: { agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} }, mcpCapabilities: { http: true, sse: true } }, authMethods: [{ id: 'gemini-api-key', name: 'Gemini API key' }, { id: 'oauth-personal', name: 'Google' }], agentInfo: { name: 'Antigravity ACP Server', version: '1.5.18' } },
  // The CLI refuses a session it does not hold, such as one the retired registry server saved.
  sessions: acpSessionStore({ file: process.env.HSQ_MOCK_ANTIGRAVITY_SESSIONS_FILE, suffix: '.antigravity-sessions.json', refused: ['registry-session'] }),
  configOptions, authenticate, encoder, interceptSteer, playPrompt,
  ownPrompt: text => OWN_PROMPTS.get(text),
  pendingAnswer: () => pendingAsk && answerAsk,
  commandTool: (line, title = line) => ({ name: 'run_command', title, kind: 'execute', rawInput: { CommandLine: line } }),
  readTool: path => ({ kind: 'read', title: 'Run read_file?', rawInput: { path } }),
  otherTool: name => ({ name, title: `Run ${name}`, kind: 'other', rawInput: {} }),
});
