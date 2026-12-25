// Claude's tool permission requests over stream-json (hearsay-tools/squawk#5656). Frame shapes follow
// a live Claude Code 2.1.355 with `--permission-prompt-tool stdio`; without the flag Claude refuses
// the call itself and sends nothing. Prompts:
// - `mock:approval`: one request with a rule suggestion; the reply text names the answer;
// - `mock:approval-resolved`: a hook answers first, once the test releases it;
// - `mock:approval-turn-end`: the turn ends around the request, once the test releases it;
// - `mock:approval-malformed`: a request without its tool; the reply text names the refusal;
// - `mock:permission-late`: a background subagent asks right after its parent's result, and its end
//   starts a parent turn.
import { isDeepStrictEqual } from 'node:util';
import { waitForRelease } from './mock-lifecycle.mjs';
import { DONE } from './mock-ci-tool.mjs';

const pending = new Map();
let requests = 0;

/** Hand a `control_response` line to the request that waits for it. */
export function takeControlResponse({ response }) {
  pending.get(response.request_id)?.(response);
  pending.delete(response.request_id);
}

/** EOF: Claude fails every call that still waits for an answer and finishes. */
export function closePermissions() {
  for (const settle of pending.values()) settle({ subtype: 'closed' });
  pending.clear();
}

const INPUT = { command: 'git status --short', description: 'Show the changes' };
const RULE = { type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'git status *' }] };

function replyName(response) {
  if (response.subtype === 'error') return 'error';
  const decision = response.response;
  if (decision?.behavior !== 'allow') return 'reject';
  if (!isDeepStrictEqual(decision.updatedInput, INPUT)) return 'changed-input';
  if (!decision.updatedPermissions) return 'once';
  return isDeepStrictEqual(decision.updatedPermissions, [{ ...RULE, destination: 'session' }]) ? 'session' : 'changed-rule';
}

export async function replyWithPermission(userText, { emit, lifecycle }) {
  const scenario = /mock:(approval-resolved|approval-turn-end|approval-malformed|approval|permission-late)\b/.exec(userText)[1];
  const say = text => emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'text', text }] } });
  const finish = text => {
    say(text);
    emit({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 20, output_tokens: 10 } });
  };
  const done = async text => finish(text + await lifecycle(DONE));
  if (!process.argv.includes('--permission-prompt-tool')) return done('Claude refused the call without a permission request.');

  const ask = request => {
    requests += 1;
    const id = `req_mock_${requests}`;
    const toolUseId = `toolu_approval_${requests}`;
    const answer = new Promise(resolve => pending.set(id, resolve));
    if (!request.agent_id) {
      emit({ type: 'assistant', parent_tool_use_id: null, message: { role: 'assistant', content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: INPUT }] } });
    }
    emit({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', display_name: 'Bash', input: INPUT,
      description: INPUT.description, decision_reason_type: 'rule', decision_reason_rule_source: 'projectSettings',
      permission_suggestions: [RULE], tool_use_id: toolUseId, ...request } });
    return { id, answer };
  };

  if (scenario === 'permission-late') {
    await done('The turn finished before the late request.');
    const response = await ask({ agent_id: 'agent_mock_late' }).answer;
    if (response.subtype === 'closed') return;
    return finish(`Approval response: {"reply":"${replyName(response)}"}`);
  }
  const { id, answer } = ask(scenario === 'approval-malformed' ? { tool_name: undefined } : {});
  if (scenario === 'approval-resolved' || scenario === 'approval-turn-end') {
    await waitForRelease();
    pending.delete(id);
    if (scenario === 'approval-turn-end') return done('Turn ended with the approval still pending.');
    emit({ type: 'control_cancel_request', request_id: id });
    return done('Native approval settled without a cockpit answer.');
  }
  const response = await answer;
  if (response.subtype === 'closed') return finish('Tool permission stream closed before a response was received.');
  return done(scenario === 'approval-malformed' ? `Approval refused as ${replyName(response)}: ${response.error}` : `Approval response: {"reply":"${replyName(response)}"}`);
}
