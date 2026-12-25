/** The frames of one skill turn: the agent reads the skill's file, then answers. `skillRead` holds the
 *  fields of the CLI's own read call. */
export function acpSkillTrigger(sessionId, skillRead) {
  const update = value => ({ from: 'agent', frame: { jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: value } } });
  return [
    update({ sessionUpdate: 'tool_call', ...skillRead, status: 'in_progress' }),
    update({ sessionUpdate: 'tool_call_update', ...skillRead, status: 'completed' }),
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TRIGGER-FIXTURE' } }),
  ];
}
