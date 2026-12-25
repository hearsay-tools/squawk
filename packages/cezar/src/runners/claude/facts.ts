import type { RunnerFacts } from '@hearsay-tools/squawk/plugin';

/** What the Claude runner's wire can do (`RunnerFacts`). Data only: the adapter class and the
 *  definition read this value, so importing it loads no adapter. */
export const CLAUDE_FACTS = {
  shutdownDescendants: 'process-group',
  skillTriggerMidTurn: false, skillUnknownName: 'silent', skillsSeenBySession: 'at-start',
  // childWork: a subagent's stream-json messages carry parent_tool_use_id (claude-ui-mapper.ts).
  // hookEvents: --include-hook-events streams each hook run (claude-cli-runner.ts).
  // nativePermission: --permission-prompt-tool stdio sends can_use_tool control requests in every
  // mode but dontAsk, which refuses an unapproved tool without one. A background subagent also asks
  // after its parent's result (Claude Code 2.1.355, live probe).
  // transport: claude -p --input-format stream-json --output-format stream-json over stdio.
  // humanPromptHold: sendAgentMessage refuses only for closed stdin, a refusal retry or a pending
  // agent write; a human prompt is a stdin line, and the pipe keeps the order (claude-cli-runner.ts).
  childWork: 'nested', hookEvents: 'reported', nativePermission: 'after-turn', transport: 'stdio', humanPromptHold: 'none',
  inputDelivery: {
    mode: 'steer', consumption: 'observable', acknowledgement: 'write', humanInputAtTurnEnd: 'held-when-late',
    via: 'stream-json stdin line with uuid; --replay-user-messages echo at consumption',
  },
  // missingSessionOnResume: claude --resume exits when it has no such conversation (claude-cli-runner.ts).
  systemPromptOnResume: 'resent', missingSessionOnResume: 'fails',
  nativeAsk: 'none', nativeSubagents: 'reported', nativeTimerTool: 'ScheduleWakeup', costReport: 'cumulative', sessionIdSource: 'launch',
  claudeModelAliases: true,
  // A stdin user line to an idle session emits claudeTurnStarted in the same write.
  turnStart: 'on-write',
} as const satisfies RunnerFacts;
