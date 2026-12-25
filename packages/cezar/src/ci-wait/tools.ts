import { agentToolInstructions, agentToolMetadata, enabledAgentTools, type AgentToolResult } from './tool-registry.ts';
import type { SquawkActionAnswer } from '@open-mercato/cezar-contract/cards';
import type { SquawkReportAnswer } from '@open-mercato/cezar-contract/task-report';
import type { SquawkAskAnswer, SquawkWaitAnswer } from '@open-mercato/cezar-contract/wait-tools';
import { waitToolDefinition, askToolDefinition, cancelWaitToolDefinition, doneToolDefinition, actionToolDefinition, reportToolDefinition } from './tool-catalog.ts';
export { waitToolDefinition, askToolDefinition, cancelWaitToolDefinition, doneToolDefinition, actionToolDefinition, reportToolDefinition } from './tool-catalog.ts';
export { squawkToolNames, squawkToolEnvNames } from './tool-names.ts';
import { callSquawkAction, callSquawkAsk, callSquawkCancelWait, callSquawkDone, callSquawkReport, callSquawkWait } from './client.ts';

/**
 * The one list of Squawk tools (#781). The MCP adapter lists it, Pi's extension registers it, and
 * every allow-list or admission site reads its names, so adding a tool is one edit here.
 */
type ToolResult = AgentToolResult;
export type SquawkTool = {
  definition: { name: string; description: string; inputSchema: { type: 'object'; properties?: Record<string, unknown>; [key: string]: unknown } };
  /** #497: deferred-tool harnesses show a bare name, so the server instructions carry this line. */
  trigger: string;
  /** Pi's tool label. */
  label: string;
  /** `meta` is what the runner sent beside the arguments. */
  invoke(input: unknown, meta?: unknown): Promise<ToolResult>;
};
/**
 * hearsay-tools/cezarion#1428: agents asked about drafts they never sent, and treated the context
 * they cut from a rejected card as sent. Both hints say where that context belongs: `context`.
 */
export function askAnswerHint(answer: SquawkAskAnswer): string {
  if (answer.ok) return `Asked. Squawk shows the context and question card to the user. End your turn; you wake once every open question is answered or cleared.`;
  if (answer.code === 'invalid_request') return 'Not asked. The user never sees a rejected call. Fix the call from the message: put the detail in context and keep each question short.';
  return 'Not asked. Fix the call from the message, or continue without asking.';
}
export async function invokeAskTool(input: unknown) {
  return formatAskTool(await callSquawkAsk(input));
}
export function formatAskTool(answer: Awaited<ReturnType<typeof callSquawkAsk>>) {
  return { content: [{ type: 'text' as const, text: `${JSON.stringify(answer)}\n${askAnswerHint(answer)}` }], isError: !answer.ok, details: answer };
}

/** JSON first, then one hint sentence, as `invokePreviewTool` answers. */
export function waitAnswerHint(answer: SquawkWaitAnswer): string {
  if (!answer.ok) return answer.effect === undefined || answer.effect === 'unknown' ? 'Outcome unknown. Retry the same operation_id and arguments; do not add a fallback wait.'
    : answer.code === 'duplicate_deadline' ? 'Deadline change refused. The retained wait remains active; do not cancel it as a duplicate.'
      : 'Not registered by this call. Follow the message; previously registered waits remain unchanged.';
  if (answer.wait_phase === 'unavailable') return 'Registration receipt recovered; current wait state is unavailable. Inspect task history before arranging another wait.';
  if (answer.wait_phase && answer.wait_phase !== 'open') return 'Registration receipt recovered. This wait has already settled; inspect its result before arranging another wait.';
  return answer.replayed || answer.deduplicated ? 'Existing wait retained. This is its real ID and deadline; do not cancel it as a duplicate. End your turn to wait.'
    : 'Registered. End your turn to wait; any open wait wakes you when it resolves.';
}
export async function invokeWaitTool(input: unknown) {
  return formatWaitTool(await callSquawkWait(input));
}
export function formatWaitTool(answer: Awaited<ReturnType<typeof callSquawkWait>>) {
  const hint = waitAnswerHint(answer);
  return { content: [{ type: 'text' as const, text: `${JSON.stringify(answer)}\n${hint}` }], isError: !answer.ok, details: answer };
}
export async function invokeCancelWaitTool(input: unknown) {
  return formatCancelWaitTool(await callSquawkCancelWait(input));
}
export function formatCancelWaitTool(answer: Awaited<ReturnType<typeof callSquawkCancelWait>>) {
  const hint = answer.cancelled ? 'Cancelled. The waits in open_waits stay open.' : 'Not cancelled. Check the message and the waits in open_waits.';
  return { content: [{ type: 'text' as const, text: `${JSON.stringify(answer)}\n${hint}` }], isError: !answer.cancelled, details: answer };
}
export async function invokeDoneTool(input: unknown) {
  return formatDoneTool(await callSquawkDone(input));
}
export function formatDoneTool(answer: Awaited<ReturnType<typeof callSquawkDone>>) {
  const hint = !answer.ok && answer.code === 'native_subagent' ? 'Not finished. Do not call squawk_done again; end with your result as your final message.'
    : !answer.ok ? 'Not finished. Do what the message says, then call squawk_done again.'
    : answer.reminder ? 'Accepted. Call squawk_report first, then end your turn; the finish stays accepted.'
    : answer.completes === 'step' ? `Accepted. End your turn; Squawk completes this step at its end and starts "${answer.next_step}".`
    : `Accepted. End your turn; Squawk finishes the task at its end.`;
  return { content: [{ type: 'text' as const, text: `${JSON.stringify(answer)}\n${hint}` }], isError: !answer.ok, details: answer };
}
export function actionAnswerHint(answer: SquawkActionAnswer): string {
  if (!answer.ok) return 'Card action refused. Fix the arguments from the message or continue without this card.';
  if (answer.action === 'clear') return 'Card cleared.';
  return `${answer.updated ? 'Card updated.' : 'Card attached to this task.'}${answer.notice ? ` ${answer.notice}` : ''}`;
}
export async function invokeActionTool(input: unknown) {
  return formatActionTool(await callSquawkAction(input));
}
export function formatActionTool(answer: SquawkActionAnswer) {
  return { content: [{ type: 'text' as const, text: `${JSON.stringify(answer)}\n${actionAnswerHint(answer)}` }], isError: !answer.ok, details: answer };
}
export function reportAnswerHint(answer: SquawkReportAnswer): string {
  if (!answer.ok) return answer.code === 'invalid_report' ? 'Not stored. Fix each issue and call squawk_report again; the earlier report is kept.'
    : 'Not stored. Retry once with the same fields, then continue your work; the earlier report is kept.';
  return 'unchanged' in answer ? 'The stored report already says this. Continue your work.' : 'Report stored. Continue your work.';
}
export async function invokeReportTool(input: unknown) {
  return formatReportTool(await callSquawkReport(input));
}
export function formatReportTool(answer: SquawkReportAnswer) {
  return { content: [{ type: 'text' as const, text: `${JSON.stringify(answer)}\n${reportAnswerHint(answer)}` }], isError: !answer.ok, details: answer };
}

export const WAIT_TOOL: SquawkTool = { definition: waitToolDefinition, trigger: 'load when you are waiting on a background job you started, or want to re-check something later; end your turn after it answers.', label: 'Wait', invoke: invokeWaitTool };
export const ASK_TOOL: SquawkTool = { definition: askToolDefinition, trigger: 'load for a user decision or missing input; provide the full draft or findings in its rendered context field.', label: 'Ask the user', invoke: invokeAskTool };
export const CANCEL_WAIT_TOOL: SquawkTool = { definition: cancelWaitToolDefinition, trigger: 'load when a wait you registered is no longer needed.', label: 'Cancel wait', invoke: invokeCancelWaitTool };
export const DONE_TOOL: SquawkTool = { definition: doneToolDefinition, trigger: 'load when the task is complete and verified.', label: 'Done', invoke: invokeDoneTool };
export const ACTION_TOOL: SquawkTool = { definition: actionToolDefinition, trigger: 'load when the user must do something themselves, such as a manual step: attach a card for it, or clear one.', label: 'Supervisor card', invoke: invokeActionTool };
export const REPORT_TOOL: SquawkTool = { definition: reportToolDefinition, trigger: 'load when the task reaches a milestone, to record where it stands for a person who returns later.', label: 'Task report', invoke: invokeReportTool };
export function squawkTools(env: NodeJS.ProcessEnv = process.env): SquawkTool[] {
  return enabledAgentTools(env).map(tool => ({ definition: agentToolMetadata(tool), trigger: tool.trigger, label: tool.label, invoke: tool.invoke }));
}
export function squawkServerInstructions(env: NodeJS.ProcessEnv = process.env): string {
  return agentToolInstructions(enabledAgentTools(env));
}
