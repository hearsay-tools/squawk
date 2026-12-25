// OpenCode plugin that Squawk loads with its tools through OPENCODE_CONFIG_CONTENT
// (hearsay-tools/squawk#5865). An OpenCode MCP request does not say which session made the call, so
// this hook refuses a subagent's `squawk_done` before the request leaves: a subagent runs in a
// session that has a parent. The answer is the one Squawk gives on the other runners.

const REFUSAL = `{"ok":false,"code":"native_subagent","message":"You are a subagent, so you cannot finish this task. Return your result to the agent that started you. Only that agent calls squawk_done."}
Not finished. Do not call squawk_done again; end with your result as your final message.`;

/** Squawk's MCP server name and the tool's, as OpenCode joins them. */
const DONE_TOOL = /^squawk_[0-9a-f]{32}_squawk_done$/;

/** False when the lookup fails: a wrong refusal would keep the task's own agent from finishing. */
async function isSubagent(client, id) {
  try {
    // SDK v1 reads `path`; the flat v2 form reads `sessionID`. Each ignores the other key.
    const result = await client.session.get({ path: { id }, sessionID: id });
    return Boolean(result?.data?.parentID);
  } catch { return false; }
}

// The only export: OpenCode may call every exported function as a plugin.
export const SquawkSubagentDone = async ({ client }) => ({
  'tool.execute.before': async input => {
    if (DONE_TOOL.test(input.tool) && await isSubagent(client, input.sessionID)) throw new Error(REFUSAL);
  },
});
