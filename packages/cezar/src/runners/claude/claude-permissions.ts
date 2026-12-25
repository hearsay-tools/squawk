import { randomUUID } from 'node:crypto';
import { z, type PermissionOption, type SessionOptions, type UiPermissionRequestedEvent } from '@hearsay-tools/squawk/plugin';

/**
 * The flags that make Claude ask Squawk before a tool call it may not run by itself. `stdio` sends
 * the request over stream-json; `--permission-prompts host` alone sends nothing (Claude Code
 * 2.1.355, live probe). A prompt host also turns on Claude's own question and plan dialogs, whose
 * answers no permission card can carry, so they stay off: agents ask through `squawk_ask`.
 */
export const CLAUDE_PROMPT_HOST_ARGS = [
  '--permission-prompt-tool', 'stdio', '--disallowedTools', 'AskUserQuestion,EnterPlanMode,ExitPlanMode',
] as const;

const text = z.string().min(1);
const permissionFrame = z.object({
  request_id: text,
  request: z.object({
    subtype: z.literal('can_use_tool'),
    tool_name: text,
    display_name: text.optional().catch(undefined),
    input: z.record(z.string(), z.unknown()),
    tool_use_id: text.optional().catch(undefined),
    /** The subagent that asks; absent for the parent. */
    agent_id: text.optional().catch(undefined),
    decision_reason: text.optional().catch(undefined),
    decision_reason_type: text.optional().catch(undefined),
    decision_reason_rule_source: text.optional().catch(undefined),
    blocked_path: text.optional().catch(undefined),
    permission_suggestions: z.array(z.unknown()).catch([]).default([]),
  }),
});
type PermissionRequest = z.infer<typeof permissionFrame>['request'];

/** The suggestions a session grant may carry, whatever destination Claude proposes. Every other kind,
 *  a permission mode change above all, allows more than the card can show, so it is dropped. */
const sessionGrant = z.discriminatedUnion('type', [
  z.object({ type: z.literal('addRules'), behavior: z.literal('allow'), rules: z.array(z.object({ toolName: text, ruleContent: z.string().optional() })).min(1) }),
  z.object({ type: z.literal('addDirectories'), directories: z.array(text).min(1) }),
]);
type SessionGrant = z.infer<typeof sessionGrant>;

function describeGrant(grant: SessionGrant): string[] {
  return grant.type === 'addDirectories' ? grant.directories.map(directory => `directory ${directory}`)
    : grant.rules.map(rule => rule.ruleContent === undefined ? rule.toolName : `${rule.toolName}(${rule.ruleContent})`);
}

function requestReason(request: PermissionRequest): string | undefined {
  if (request.decision_reason) return request.decision_reason;
  return request.decision_reason_type === 'rule'
    ? `A permission rule in ${request.decision_reason_rule_source ?? 'the Claude settings'} asks first` : undefined;
}

interface PendingPermission {
  nativeId: string;
  /** A subagent's request outlives its parent's turn. */
  child: boolean;
  /** No native payload crosses the human-input boundary. */
  responses: ReadonlyMap<string, Record<string, unknown>>;
  event: UiPermissionRequestedEvent;
}

function pendingPermission(nativeId: string, request: PermissionRequest): PendingPermission {
  const { input } = request;
  const grants = request.permission_suggestions.flatMap(entry => sessionGrant.safeParse(entry).data ?? []);
  const options: PermissionOption[] = [];
  const responses = new Map<string, Record<string, unknown>>();
  const add = (label: string, kind: PermissionOption['kind'], response: Record<string, unknown>) => {
    const id = randomUUID();
    options.push({ id, label, kind });
    responses.set(id, response);
  };
  add('Allow once', 'allow_once', { behavior: 'allow', updatedInput: input });
  if (grants.length) {
    add('Allow for this session', 'allow_always', { behavior: 'allow', updatedInput: input,
      updatedPermissions: grants.map(grant => ({ ...grant, destination: 'session' })) });
  }
  // Without `interrupt`, Claude reads the refusal as the tool's result and goes on with the turn.
  add('Reject', 'reject_once', { behavior: 'deny', message: 'The user rejected this tool call in Squawk.' });
  const child = request.agent_id !== undefined;
  return { nativeId, child, responses, event: {
    type: 'permission.requested', requestId: randomUUID(), ...(request.tool_use_id ? { itemId: request.tool_use_id } : {}),
    title: `Claude ${child ? 'subagent ' : ''}requests permission: ${request.display_name ?? request.tool_name}`,
    details: JSON.stringify({ tool: request.tool_name, input, reason: requestReason(request), blockedPath: request.blocked_path,
      ...(grants.length ? { allowForThisSession: grants.flatMap(describeGrant) } : {}) }, null, 2),
    options,
  } };
}

export interface ClaudePermissionHost {
  /** Write one stream-json frame to Claude; false when stdin takes no more. */
  write(frame: Record<string, unknown>): boolean;
  /** The cockpit's channel; absent when no one can answer a card. */
  emit: SessionOptions['onUiEvent'];
  note(message: string): void;
  /** Work goes on: called before a card shows and before an answered or withdrawn one resolves. */
  working(): void;
  /** The last open card resolved while the session lives. */
  settled(): void;
}

/** Claude's tool permission requests, from the `control_request` frame to the answer on stdin. */
export class ClaudePermissions {
  private readonly pending = new Map<string, PendingPermission>();
  private expired = false;
  private readonly host: ClaudePermissionHost;

  constructor(host: ClaudePermissionHost) { this.host = host; }

  get open(): boolean { return this.pending.size > 0; }

  /** Take a control frame Claude sent; false for every other frame. */
  handle(frame: { type?: string; request_id?: unknown }): boolean {
    if (frame.type === 'control_request') this.request(frame);
    // A hook answered first, or the asking subagent stopped.
    else if (frame.type === 'control_cancel_request') this.withdraw(frame.request_id);
    else return false;
    return true;
  }

  private request(frame: { request_id?: unknown }): void {
    if (this.expired) return;
    const parsed = permissionFrame.safeParse(frame);
    if (!parsed.success) {
      // Claude waits for an answer to every request, so one Squawk cannot show gets an error.
      this.host.note('claude: refused a control request Squawk does not support');
      this.host.write({ type: 'control_response', response: { subtype: 'error', request_id: frame.request_id, error: 'Squawk does not support this request' } });
      return;
    }
    const nativeId = parsed.data.request_id;
    if (this.byNativeId(nativeId)) return;
    const entry = pendingPermission(nativeId, parsed.data.request);
    if (!this.host.emit) {
      this.respond(entry, { behavior: 'deny', message: 'No one is attached to answer this permission request.' });
      return;
    }
    this.host.working();
    this.pending.set(entry.event.requestId, entry);
    try {
      this.host.emit(entry.event);
    } catch {
      this.respond(entry, { behavior: 'deny', message: 'Squawk could not show this permission request.' });
      this.resolve(entry, { reason: 'permission card unavailable' });
    }
  }

  private respond(entry: PendingPermission, response: Record<string, unknown>): boolean {
    return this.host.write({ type: 'control_response', response: { subtype: 'success', request_id: entry.nativeId, response } });
  }

  answer(requestId: string, optionId: string): boolean {
    const entry = this.pending.get(requestId);
    const response = entry?.responses.get(optionId);
    if (!entry || !response || !this.respond(entry, response)) return false;
    this.settle(entry, { optionId });
    return true;
  }

  /** The parent's turn ended, so nothing waits for its own requests. A subagent still waits for its. */
  endTurn(): void { for (const entry of [...this.pending.values()]) if (!entry.child) this.resolve(entry, { reason: 'turn ended' }); }

  /** The session ended: Claude can no longer read an answer, also to a request still in the pipe. */
  expire(): void {
    this.expired = true;
    for (const entry of [...this.pending.values()]) this.resolve(entry, { reason: 'session ended' });
  }

  private withdraw(nativeId: unknown): void {
    const entry = this.byNativeId(nativeId);
    if (entry) this.settle(entry, { reason: 'withdrawn by Claude' });
  }

  private byNativeId(nativeId: unknown): PendingPermission | undefined {
    return [...this.pending.values()].find(entry => entry.nativeId === nativeId);
  }

  private settle(entry: PendingPermission, resolution: { optionId?: string; reason?: string }): void {
    this.host.working();
    this.resolve(entry, resolution);
    if (!this.open) this.host.settled();
  }

  private resolve(entry: PendingPermission, resolution: { optionId?: string; reason?: string }): void {
    this.pending.delete(entry.event.requestId);
    try {
      this.host.emit?.({ type: 'permission.resolved', requestId: entry.event.requestId, ...resolution });
    } catch { /* The other cards still resolve. */ }
  }
}
