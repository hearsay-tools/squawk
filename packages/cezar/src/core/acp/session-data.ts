import type { AgentRunSpecSupport } from '../agent-runner.ts';
import type { RunnerFacts } from '../runner-facts.ts';

/**
 * What `AcpAgentSession` decides for every runner built on it. Data only: a runner's `facts.ts` and
 * `spec-support.ts` load at boot, so they cannot read it from the module that holds the session.
 */

/** The `RunnerFacts` of the session: the runner adds the facts of its own agent. */
export const ACP_SESSION_FACTS = {
  shutdownDescendants: 'observed-tree', transport: 'stdio', sessionIdSource: 'native',
  // A refused resume opens a new session.
  missingSessionOnResume: 'replaced',
  // A steer joins the running turn, and ACP has no turn-start frame: the first agent work of the turn
  // a prompt opens acknowledges it, and a turn without any is acknowledged by its response.
  inputDelivery: { mode: 'steer', consumption: 'unobservable', acknowledgement: 'response', humanInputAtTurnEnd: 'never-held', via: 'second session/prompt while busy' },
  humanPromptHold: 'acknowledgement', turnStart: 'on-write',
} as const satisfies Partial<RunnerFacts>;

/** The `AgentRunSpec` fields the session puts on the wire the same way for every agent. */
export const ACP_SESSION_SPEC_SUPPORT = {
  userPrompt: { honored: true, via: 'session/prompt text content' },
  skill: { honored: true, via: 'leading /id args in session/prompt' },
  resumeFallbackSkill: { honored: true, via: 'leading /id args when opening a fresh session' },
  resumeFallbackContextPrefix: { honored: true, via: 'prepended to the opening turn only when bootstrap opens a fresh session' },
  images: { honored: true, via: 'session/prompt image content' },
  env: { honored: true, via: 'buildChildEnv over the runner allow-list' },
  model: { honored: true, via: 'session/set_config_option model' },
  effort: { honored: true, via: 'session/set_config_option thought_level category' },
  timeoutMs: { honored: true, via: 'wall-clock process-tree deadline' },
} as const satisfies Partial<AgentRunSpecSupport>;
