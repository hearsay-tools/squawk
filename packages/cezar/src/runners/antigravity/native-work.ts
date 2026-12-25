import type { AgentEvent, UiEvent, UiToolItem } from '@hearsay-tools/squawk/plugin';
import type { AcpSession } from '@hearsay-tools/squawk/plugin/acp';
import { AntigravitySubagentTracker, parseChildToolCallId } from './subagent-tracker.ts';
import { AntigravityChildTranscripts } from './subagent-transcript.ts';
import { AntigravityToolOutputs, antigravityTranscriptPath } from './tool-transcript.ts';

/** The work the ACP wire leaves out: subagent steps, tool results and hook output, read from the
 *  CLI's transcript files. */
export class AntigravityNativeWork {
  readonly subagents = new AntigravitySubagentTracker();
  private readonly childTranscripts;
  /** Reads read, MCP and subagent results plus injected hook messages from the CLI transcript; the wire carries none. */
  private readonly toolOutputs;

  constructor(private readonly geminiDir: string, private readonly acp: () => AcpSession, uiEvent: (event: UiEvent) => void) {
    this.childTranscripts = new AntigravityChildTranscripts(uiEvent);
    this.toolOutputs = new AntigravityToolOutputs(
      item => uiEvent({ type: 'item.updated', item, late: true }),
      Date.now,
      hook => uiEvent({ type: 'item.completed', item: hook }),
      undefined,
      {
        onSpawn: (parentItemId, childId) => {
          this.subagents.bindChild(parentItemId, childId);
          this.acp().reparentTools(id => parseChildToolCallId(id)?.childId === childId.toLowerCase(), parentItemId);
          this.childTranscripts.openChild(childId, parentItemId, antigravityTranscriptPath(this.geminiDir, childId));
        },
        onMessage: (childId, body) => { this.observeSubagentMessage(childId, body); },
      },
    );
  }

  private observeSubagentMessage(childId: string, body: string): void {
    const parentId = this.subagents.recordChildMessage(childId, body);
    if (parentId && body) this.acp().updateHeldTool(parentId, body);
    void this.childTranscripts.poll();
  }

  /** The `filterUpdate` hook: it reads each update and drops none. */
  observeWireUpdate(update: Record<string, unknown>): true {
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : '';
    const child = parseChildToolCallId(id);
    if (!child) this.toolOutputs.observe(update);
    else if (typeof update.name === 'string') this.childTranscripts.recordWireTool(child.childId, id, update.name, update.args ?? update.rawInput);
    return true;
  }

  observeEvent(event: AgentEvent): void {
    if (event.type === 'session') this.toolOutputs.open(antigravityTranscriptPath(this.geminiDir, event.sessionId));
  }

  /** A turn started or ended: the files may hold new rows. */
  poll(): void { void this.toolOutputs.poll(); void this.childTranscripts.poll(); }

  /** A tool closed with no output: its transcript row may hold it. */
  toolCompleted(item: UiToolItem): void {
    const child = parseChildToolCallId(item.id);
    if (child) this.childTranscripts.completedWireTool(child.childId, item);
    else this.toolOutputs.completed(item);
    if (item.status !== 'declined') return;
    const killedChild = this.subagents.childForParent(item.id);
    if (killedChild) void this.childTranscripts.closeChild(killedChild);
  }

  async close(): Promise<void> {
    await this.toolOutputs.flush();
    await this.childTranscripts.flushAll();
    this.toolOutputs.close(); this.childTranscripts.close();
  }
}
