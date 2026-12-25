import { createAcpReplay, type AcpReplayHooks, type AcpReplayState } from '@hearsay-tools/squawk/plugin/acp';
import { AntigravitySubagentTracker } from './subagent-tracker.ts';
import { antigravityWireHooks } from './wire-updates.ts';

const replayHooks = (subagents: AntigravitySubagentTracker): AcpReplayHooks => ({
  hooks: antigravityWireHooks(subagents),
  fork: () => replayHooks(subagents.fork()),
});
export const createAntigravityUiState = (): AcpReplayState => createAcpReplay(replayHooks(new AntigravitySubagentTracker()));
export { mapAcpFrame as mapAntigravityFrame } from '@hearsay-tools/squawk/plugin/acp';
