/** Types for the OpenCode plugin in opencode-subagent-done.mjs, for its tests. */
export interface SubagentDoneClient {
  session: {
    get(options: { path: { id: string }; sessionID: string }): Promise<{ data?: { id: string; parentID?: string } | undefined }>;
  };
}

export interface SubagentDoneHooks {
  'tool.execute.before': (input: { tool: string; sessionID: string; callID: string }) => Promise<void>;
}

export declare const SquawkSubagentDone: (input: { client: SubagentDoneClient }) => Promise<SubagentDoneHooks>;
