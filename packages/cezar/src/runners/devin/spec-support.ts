import { type AgentRunSpecSupport, SQUAWK_SIDE_SPEC_SUPPORT } from '@hearsay-tools/squawk/plugin';

export const DEVIN_SPEC_SUPPORT: AgentRunSpecSupport = {
  ...SQUAWK_SIDE_SPEC_SUPPORT,
  systemPrompt: { honored: true, via: 'prepended to the opening turn in session/prompt' },
  squawkTools: { honored: true, via: 'private loopback HTTP MCP bridge named squawk in session/new and session/load' },
  userPrompt: { honored: true, via: 'session/prompt text content' },
  skill: { honored: true, via: 'leading /id args in session/prompt' },
  resumeFallbackSkill: { honored: true, via: 'leading /id args when opening a fresh session' },
  resumeFallbackContextPrefix: { honored: true, via: 'prepended to the opening turn only when bootstrap opens a fresh session' },
  images: { honored: true, via: 'session/prompt image content' },
  cwd: { honored: true, via: 'session/new cwd and child working directory' },
  toolGrant: { honored: true, via: 'accept-edits mode plus fail-closed session/request_permission policy' },
  restrictCrossSessionMessaging: { honored: false, reason: 'Devin CLI exposes no cross-session messaging tool in its default ACP toolset' },
  minimal: { honored: false, reason: 'Devin CLI offers no minimal or no-context ACP launch mode' },
  additionalDirectories: { honored: false, reason: 'Multi-root ACP additionalDirectories is not wired into Squawk task checkouts' },
  env: { honored: true, via: 'buildChildEnv over the runner allow-list' },
  model: { honored: true, via: 'session/set_config_option model' },
  effort: { honored: true, via: 'session/set_config_option thought_level category' },
  timeoutMs: { honored: true, via: 'wall-clock process-tree deadline' },
  sessionId: { honored: true, via: 'saved sessionId on session/load; session/new mints its own slug id' },
  resume: { honored: true, via: 'session/load with loadFallback enabled and history replay suppressed' },
  resumeFallbackSystemPrompt: { honored: true, via: 'a refused session/load opens a fresh session whose opening turn carries it, with a note' },
};
