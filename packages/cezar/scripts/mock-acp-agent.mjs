// The parts of an ACP v1 mock that every ACP runner shares: JSON-RPC framing, the session, prompt
// turns with steers and controls, permission scenarios and recordings. A runner's mock script adds
// its CLI flags, tool names and native scenarios.
import readline from 'node:readline';
import { appendFileSync, closeSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { lifecycleCall, ciPrompt, toolPrompt, probeCiTool } from './mock-ci-tool.mjs';
import { scenarioFor, play } from './mock-scenario.mjs';
import { withoutSessionContextParts } from './mock-session-context.mjs';
import { loadControls } from './mock-controls.mjs';
import { waitForRelease } from './mock-lifecycle.mjs';
import { answerNudge } from './mock-nudge.mjs';
import { PI_FAILURES } from './mock-provider-failures.mjs';

const USAGE = { inputTokens: 3, outputTokens: 4, totalTokens: 7 };
const DECISIONS = [{ optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' }, { optionId: 'reject-once', name: 'Deny', kind: 'reject_once' }];
const promptText = frame => withoutSessionContextParts(frame.params.prompt).filter(block => block.type === 'text').map(block => block.text).join('\n');

/**
 * Create the mock, then call `serve` with the runner's own behaviour. Options:
 * - `runner`: the key of the runner in mock-ci-tool.mjs.
 * - `sessionPrefix`: each session gets `<prefix>-<uuid>`; recordings show it as `<prefix>-session`.
 * - `contextSize`: the `size` of usage updates.
 * - `skillToken`: the start of a reply to a `/probe-*` skill, `SKILL_TOKEN` of mock-skill-trigger.mjs.
 *   The import in the mock script is what marks a runner that serves skills.
 * - `failure(message)`: the text the CLI writes when a model step fails.
 * - `tool(name, input)`: the fields of a scenario's tool call that name it as this CLI does.
 */
export async function acpMock({ runner, sessionPrefix, contextSize, skillToken, failure, tool }) {
  const { failureControl, delivery } = await loadControls({ failure: ['provider', 'unread'], delivery: ['reject', 'hold-ack', 'hold-steer-ack', 'hold-response'] });
  if (process.env.HSQ_MOCK_ARGS_FILE) appendFileSync(process.env.HSQ_MOCK_ARGS_FILE, `${JSON.stringify(process.argv.slice(2))}\n`);
  const steers = [];
  const pending = new Map();
  let serverId = 0;
  let sessionId = `${sessionPrefix}-session`;
  let mintedId;
  let sessionParams = {};
  let active;
  let ignoreEof = false;
  let agent;

  const write = frame => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...frame })}\n`);
  const reply = (id, result) => write({ id, result });
  const refuse = (id, code, message) => write({ id, error: { code, message } });
  const update = value => write({ method: 'session/update', params: { sessionId, update: value } });
  const content = (sessionUpdate, text) => update({ sessionUpdate, content: { type: 'text', text } });
  const say = text => content('agent_message_chunk', text);
  const usage = (used = 7) => update({ sessionUpdate: 'usage_update', used, size: contextSize });
  const sendProbe = marker => usage(Number(marker));
  const request = (method, params, nativeId) => new Promise(resolve => {
    const id = nativeId ?? `agent-${++serverId}`;
    pending.set(id, resolve); write({ id, method, params });
  });
  const context = {
    runner, session: {}, nativeFailureControl: Boolean(failureControl),
    lifecycle: ([name, args]) => lifecycleCall(runner, sessionParams, name, args),
    toolPrompt: text => toolPrompt(runner, sessionParams, text),
    ciPrompt: text => ciPrompt(runner, sessionParams, text),
    async crash(text) { const { crashWithStderr } = await import('./mock-runner-crash.mjs'); if (crashWithStderr(text, '{"jsonrpc":"2.0","method":"session/update')) await new Promise(() => {}); },
  };
  const done = () => context.lifecycle(['squawk_done', {}]);

  /** The wire of one turn, for the shared scenarios. */
  function encoder(turn) {
    const send = value => { if (active === turn && !turn.cancelled) update(value); };
    const text = (sessionUpdate, value) => send({ sessionUpdate, content: { type: 'text', text: value } });
    return {
      open() {},
      text: ({ parts }) => text('agent_message_chunk', parts.join('')),
      reasoning: step => text('agent_thought_chunk', step.text),
      toolStart: ({ call }) => send({ sessionUpdate: 'tool_call', toolCallId: call.id, status: 'in_progress', ...tool(call.name, call.input) }),
      toolEnd: ({ call }) => send({ sessionUpdate: 'tool_call_update', toolCallId: call.id, status: call.isError ? 'failed' : 'completed', rawOutput: call.output }),
      progress: () => send({ sessionUpdate: 'usage_update', used: 7, size: contextSize }),
      end: ({ error } = {}) => {
        if (error) text('agent_message_chunk', failure(PI_FAILURES[error] ?? error));
        echoSteers(turn);
        turn.finishPrompt?.();
      },
      // The CLI reads a steer in the running turn, early or late.
      readSteers: () => { echoSteers(turn); return []; },
      closeInput: () => closeSync(0),
      child: (_step, playChild) => playChild(encoder(turn)),
      reply: ({ prompt }) => text('agent_message_chunk', `Investigating: ${prompt}`),
    };
  }

  function acknowledge(frame, result, text) {
    if (delivery) delivery.ack(text, () => reply(frame.id, result));
    else reply(frame.id, result);
  }
  function echoSteers(turn) {
    if (turn.cancelled) return;
    for (const text of steers.splice(0)) say(text.startsWith('/probe-') ? `${skillToken} ${text}` : `saw: ${text}`);
  }
  /** A steer ends the running prompt at once; the steer's own response ends the turn. */
  function steer(frame, text) {
    if (agent.interceptSteer?.(frame, text, active)) return;
    steers.push(text);
    const { carrier, carrierText, frameId } = active;
    const answer = () => {
      if (!carrier) reply(frameId, { stopReason: 'end_turn' });
      else acknowledge(carrier, { stopReason: 'end_turn' }, carrierText);
    };
    if (delivery) { delivery.steerAck(text, answer); delivery.probe(sendProbe); } else answer();
    active.carrier = frame; active.carrierText = text;
    active.onSteerAccepted?.(text);
  }

  async function prompt(frame) {
    const text = promptText(frame);
    const own = agent.ownPrompt?.(text);
    if (own) { await own(frame); return; }
    if (delivery?.rejects(text)) { refuse(frame.id, -32000, 'owned turn rejected'); return; }
    if (active) { steer(frame, text); return; }
    let cancel;
    const turn = { cancelled: false, cancelledPromise: new Promise(resolve => { cancel = resolve; }), cancel: () => { turn.cancelled = true; cancel(); } };
    turn.frameId = frame.id;
    active = turn;
    const answer = agent.pendingAnswer?.();
    if (answer) { await answer(text); finishAnswer(frame, text, turn); return; }
    try { await playTurn(frame, text, turn); }
    catch (error) { refuse((turn.carrier ?? frame).id, -32603, error.message); }
    finally { active = undefined; await turn.afterTurn?.(); }
  }
  function finishAnswer(frame, text, turn) {
    echoSteers(turn);
    usage();
    active = undefined;
    acknowledge(turn.carrier ?? frame, { stopReason: 'end_turn', usage: USAGE }, turn.carrierText ?? text);
  }
  async function playTurn(frame, text, turn) {
    turn.finishPrompt = () => {
      if (turn.replied) return;
      turn.replied = true;
      if (!turn.cancelled) usage();
      acknowledge(turn.carrier ?? frame, { stopReason: turn.cancelled ? 'cancelled' : 'end_turn', usage: USAGE }, turn.carrierText ?? text);
    };
    // An unread crash stops before the first yield can accept a concurrent steer.
    if (failureControl?.failure === 'unread' && failureControl.failureFor(text) === 'unread') process.exit(1);
    const held = delivery?.holdResponse(text);
    delivery?.probe(sendProbe);
    await held;
    const failed = await failureControl?.failureFor(text);
    if (failed) { say(failure(PI_FAILURES[failed])); steers.length = 0; }
    else { await runPrompt(answerNudge(text), turn); echoSteers(turn); }
    turn.finishPrompt();
  }
  async function runPrompt(text, turn) {
    if (await agent.playPrompt?.(text, turn)) return;
    if (process.env.HSQ_MOCK_PERMISSION_PROBE === '1') await policyProbe();
    if (/mock:(?:acp-permission|acp-ask|approval|permission-default)/.test(text)) return permissionPrompt(text, turn);
    if (text.startsWith('/probe-')) { say(`${skillToken} ${text}`); return; }
    if (process.env.HSQ_MOCK_CI_PR) await probeCiTool(runner, sessionParams);
    const scenario = scenarioFor(text, context);
    const wire = { ...encoder(turn), ...agent.encoder?.(turn) };
    if (!scenario) {
      wire.text({ parts: ['Investigating: ', text] });
      const call = { id: 'read-1', name: 'read', input: { path: 'README.md' }, output: 'mock file' };
      wire.toolStart({ call }); wire.toolEnd({ call });
      return;
    }
    if (scenario.name === 'no-progress' && text.includes('ignore-term')) ignoreEof = true;
    await Promise.race([play(scenario, wire), turn.cancelledPromise]);
    if (scenario.name === 'no-progress') await turn.cancelledPromise;
  }

  async function permissionPrompt(text, turn) {
    const malformed = text.includes('mock:approval-malformed');
    const toolCall = { toolCallId: 'permission-tool', ...(text.includes('mock:permission-default') ? agent.commandTool('pwd') : agent.otherTool('generate_image')) };
    const options = text.includes('one-option') ? DECISIONS.slice(0, 1) : DECISIONS;
    const responsePromise = request('session/request_permission', { sessionId, toolCall, options: malformed ? [] : options }, text.includes('long-id') ? 'native-id-'.repeat(64) : undefined);
    if (text.includes('mock:approval-turn-end')) {
      await waitForRelease();
      say(`Turn ended with the approval still pending.${await done()}`);
      return;
    }
    const response = await responsePromise;
    if (turn.cancelled) return;
    if (malformed) say(`Malformed permission refused${await done()}`);
    else if (text.includes('mock:acp-')) say(JSON.stringify(response));
    else say(`Approval response: ${response.outcome.optionId === 'allow-once' ? 'allow' : 'deny'}${await done()}`);
  }
  async function policyProbe() {
    const calls = [agent.readTool('README.md'), agent.commandTool('git status --short', 'git status'), agent.commandTool('pwd')];
    for (const [index, call] of calls.entries()) {
      await request('session/request_permission', { sessionId, toolCall: { toolCallId: `policy-tool-${index}`, ...call },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }, { optionId: 'deny', name: 'Deny', kind: 'reject_once' }],
      }, `policy-${index}`);
    }
  }

  function recorded(frame) {
    // Connection credentials stay in memory; recordings retain only their structure.
    const copy = structuredClone(frame);
    for (const server of copy.params?.mcpServers ?? []) {
      if (server.type !== 'http') continue;
      server.url = 'http://127.0.0.1:0/mcp'; server.headers = [{ name: 'Authorization', value: '<session-token>' }];
    }
    // This process's session/new id differs per process; two recordings of the same requests compare
    // equal. A resumed id is the caller's and stays as it is.
    if (mintedId && copy.params?.sessionId === mintedId) copy.params.sessionId = `${sessionPrefix}-session`;
    return JSON.stringify(copy);
  }
  function setConfig(frame) {
    const { configId, value } = frame.params;
    const model = configId === 'model' ? value : undefined;
    const options = agent.configOptions(configId, value);
    if (model === 'mock-invalid-model') refuse(frame.id, -32602, 'Requested model is unavailable');
    else if (model === 'mock-no-thinking') reply(frame.id, { configOptions: options.filter(option => option.category !== 'thought_level') });
    else if (model === 'mock-low-thinking') reply(frame.id, { configOptions: options.map(option => option.category === 'thought_level' ? { ...option, options: [{ value: 'low', name: 'Low' }] } : option) });
    else reply(frame.id, { configOptions: options });
  }
  function newSession(frame) {
    sessionParams = frame.params; sessionId = mintedId = `${sessionPrefix}-${randomUUID()}`; agent.sessions.save(sessionId);
    reply(frame.id, { sessionId, configOptions: agent.configOptions() });
  }
  function reopenSession(frame) {
    if (!agent.sessions.has(frame.params.sessionId)) { refuse(frame.id, -32603, 'conversation not found'); return; }
    context.session.resumeAfterAsk = true; sessionParams = frame.params; sessionId = frame.params.sessionId;
    // ACP replays the history before it answers session/load.
    if (frame.method === 'session/load') say('Replayed history');
    reply(frame.id, { configOptions: agent.configOptions() });
  }
  async function handle(frame) {
    if (process.env.HSQ_MOCK_STDIN_FILE) appendFileSync(process.env.HSQ_MOCK_STDIN_FILE, `${recorded(frame)}\n`);
    if (process.env.HSQ_MOCK_ARGS_FILE) appendFileSync(process.env.HSQ_MOCK_ARGS_FILE, `${recorded(frame)}\n`);
    if (!frame.method) { pending.get(frame.id)?.(frame.result); pending.delete(frame.id); return; }
    switch (frame.method) {
      case 'initialize': reply(frame.id, { protocolVersion: 1, ...agent.hello }); break;
      case 'authenticate': agent.authenticate(frame); break;
      case 'session/new': newSession(frame); break;
      case 'session/resume': case 'session/load': reopenSession(frame); break;
      case 'session/set_config_option': setConfig(frame); break;
      case 'session/prompt': await prompt(frame); break;
      case 'session/cancel': active?.cancel(); break;
      default: if (frame.id !== undefined) refuse(frame.id, -32601, `Unknown method: ${frame.method}`);
    }
  }

  return {
    context, pending, write, reply, refuse, update, content, usage, request, encoder,
    get sessionId() { return sessionId; },
    get sessionParams() { return sessionParams; },
    /**
     * Read stdin until it closes. `behaviour` holds, for this CLI:
     * - `hello`: the `initialize` result without `protocolVersion`.
     * - `sessions`: an `acpSessionStore`.
     * - `configOptions(id, value)`: the session options after a change; no arguments at session start.
     * - `commandTool(line, title)`, `readTool(path)`, `otherTool(name)`: a tool call that asks permission.
     * - `authenticate(frame)`: optional when no method of `hello.authMethods` is ever selected.
     * - `ownPrompt(text)`: optional; a function of the frame that plays and answers this prompt.
     * - `pendingAnswer()`: optional; a function of the text when the next prompt answers a question.
     * - `interceptSteer(frame, text, turn)`, `playPrompt(text, turn)`: optional; true when it handled the input.
     * - `encoder(turn)`: optional; the parts of the wire that differ.
     */
    serve(behaviour) {
      agent = behaviour;
      const lines = readline.createInterface({ input: process.stdin });
      lines.on('line', line => { void handle(JSON.parse(line)); });
      lines.on('close', () => {
        active?.cancel(); for (const resolve of pending.values()) resolve({ outcome: { outcome: 'cancelled' } });
        if (!ignoreEof) process.exit(0);
      });
    },
  };
}
