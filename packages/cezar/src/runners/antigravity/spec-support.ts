import { ACP_SESSION_SPEC_SUPPORT, type AgentRunSpecSupport, SQUAWK_SIDE_SPEC_SUPPORT } from '@hearsay-tools/squawk/plugin';
export const ANTIGRAVITY_SPEC_SUPPORT: AgentRunSpecSupport = {
  ...SQUAWK_SIDE_SPEC_SUPPORT,
  ...ACP_SESSION_SPEC_SUPPORT,
  systemPrompt: { honored: true, via: '_meta.antigravity.systemPrompt.append on session/new, which the CLI saves; a resume prepends it to the opening turn' },
  squawkTools: { honored: true, via: 'private loopback HTTP MCP bridge named squawk in session/new and session/resume' },
  env: { honored: true, via: 'buildChildEnv over the runner allow-list' },
  cwd: { honored: true, via: 'session/new cwd and the only active workspace; native command cwd is the task checkout' },
  toolGrant: { honored: true, via: 'default mode plus fail-closed session/request_permission policy; CLI 1.5.14 runs read_file with no request, so a grant cannot withhold native reads (a note says so when Read is not granted)' },
  restrictCrossSessionMessaging: { honored: false, reason: 'The Antigravity CLI send_message tool reaches only the session\'s own subagents; it has no tool that messages another session' },
  minimal: { honored: false, reason: 'The Antigravity CLI offers no minimal or no-context launch mode' },
  additionalDirectories: { honored: false, reason: 'The CLI --add-dir flag is not verified to keep the task checkout as command cwd; the registry server let extra roots displace it' },
  sessionId: { honored: true, via: 'saved sessionId on session/resume; session/new mints its own UUID' },
  resume: { honored: true, via: 'session/resume without history replay; the saved system prompt carries over' },
  resumeFallbackSystemPrompt: { honored: true, via: 'a refused session/resume opens a fresh session whose session/new carries it, with a note' },
};
