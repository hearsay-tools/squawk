// Native captures for the devin mock, equal to runners/devin/__fixtures__/skill-list.json.
export const skillList = [
  {
    "name": "probe-project",
    "display_name": "probe-project",
    "description": "Project probe skill.",
    "triggers": [
      "user",
      "model"
    ],
    "provider": "Devin",
    "base_dir": "/tmp/skill-list-probe/repo/.agents/skills/probe-project",
    "warnings": [],
    "errors": []
  },
  {
    "name": "probe-user",
    "display_name": "probe-user",
    "description": "User probe skill.",
    "triggers": [
      "user",
      "model"
    ],
    "provider": "Devin",
    "base_dir": "/home/probe/.config/devin/skills/probe-user",
    "warnings": [],
    "errors": []
  }
];

const skillRead = {
  toolCallId: 'read_file:0#a1b2c3d4',
  title: 'Read .agents/skills/probe-project/SKILL.md',
  kind: 'read',
  rawInput: { path: '/probe/repo/.agents/skills/probe-project/SKILL.md' },
  _meta: { 'cognition.ai/inferenceToolName': 'read_file' },
};

const sessionUpdate = update => ({
  from: 'agent',
  frame: {
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 'mock-devin-skill-session', update },
  },
});

export const skillTrigger = [
  sessionUpdate({ sessionUpdate: 'tool_call', ...skillRead, status: 'in_progress' }),
  sessionUpdate({ sessionUpdate: 'tool_call_update', ...skillRead, status: 'completed' }),
  sessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'TRIGGER-FIXTURE' } }),
];
