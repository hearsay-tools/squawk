import { agentInputEventSchema, conversationMessageEventSchema } from '@open-mercato/cezar-contract/events';
import { askOf } from '@open-mercato/cezar-contract/pending-ask';
import type { TaskHistoryEntry, TaskHistoryState } from '@open-mercato/cezar-contract/task-history';
import { toolDisplay } from '@open-mercato/cezar-contract/tool-display';
import { canonicalSessionItems } from './event-history.ts';
import { hasSetAsideHistory, readHistoryLines } from './history-file.ts';
import type { RunEvent, RunRecord } from './store.ts';
import { topLevelAssistantText } from './task-result-builder.ts';

/**
 * A task's saved conversation, oldest entry first (hearsay-tools/squawk#6369): the first prompt
 * from the task record, then what the transcript says, each message once. Tool calls, results and
 * errors are opt-in. Reasoning, nested agent output and attachment contents never leave here.
 */

export type ConversationEntry = Omit<TaskHistoryEntry, 'fullLength'>;
type ConversationRun = Pick<RunRecord, 'id' | 'task' | 'createdAt' | 'status' | 'startedAt' | 'queuedMessages' | 'continuationMessage' | 'taskImages'>;

export interface ReadConversationOptions {
  includeTools?: boolean | undefined;
  signal?: AbortSignal | undefined;
  /** Stop reading after this long, and say that the history is incomplete. */
  timeoutMs?: number | undefined;
}

const READ_TIMEOUT_MS = 20_000;
const ATTACHMENTS_ONLY = 'Attachments without text';
const NESTED_ANSWER = 'The output of a nested agent is not shown.';
/** The lines this reader parses: tool output and other large records stay unparsed unless asked for. */
const MESSAGE_LINE = /"type":"(?:user-message|turn\.started|turn\.completed|text|ask\.requested|agent-input|conversation-message|human-input-delivered)"/;
const TOOL_LINE = /"type":"(?:tool-call|tool-result|error|session\.error|step-end)"/;
const ITEM_MESSAGE = /"kind":"message"/;
const ITEM_TOOL = /"kind":"tool"/;

/** What a person wrote; a message that holds only attachments says so. */
export function userMessageText(event: RunEvent): string {
  if (typeof event.text === 'string' && event.text.trim()) return event.text;
  return Array.isArray(event.images) && event.images.length ? ATTACHMENTS_ONLY : '';
}

/**
 * The prompt as the agent got it: messages added while the task waited for its first start belong
 * to it. Later ones, and a task edited while a Continue waits, are in that Continue's message.
 */
function openingPrompt(run: ConversationRun): ConversationEntry | undefined {
  const { startedAt } = run;
  const queued = (run.queuedMessages ?? [])
    .filter(message => !message.replayAfterOpen && (startedAt === undefined || message.createdAt <= startedAt))
    .map(message => message.text);
  const task = (startedAt === undefined ? undefined : run.continuationMessage?.task) ?? run.task;
  const text = [task, ...queued].filter(part => part.trim()).join('\n\n') || (run.taskImages?.length ? ATTACHMENTS_ONLY : '');
  return text ? { number: 0, at: run.createdAt, kind: 'message', speaker: 'user', text } : undefined;
}

interface StoredItem { id?: unknown; kind?: unknown; toolKind?: unknown; name?: unknown; title?: unknown; status?: unknown; input?: unknown; output?: unknown; error?: unknown; parentItemId?: unknown }

function itemOf(event: RunEvent): StoredItem | undefined {
  return event.item && typeof event.item === 'object' ? event.item as StoredItem : undefined;
}

function plain(value: unknown): string {
  return value === undefined || value === null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
}

function lines(...parts: unknown[]): string {
  return parts.map(plain).filter(part => part.trim()).join('\n');
}

function askText(event: RunEvent): string {
  const ask = askOf(event);
  if (!ask) return '';
  const questions = Array.isArray(ask.questions) ? ask.questions as Array<{ question?: unknown; options?: unknown }> : [];
  return lines(ask.context, ...questions.flatMap(({ question, options }) => [
    question,
    ...(Array.isArray(options) ? options as Array<{ label?: unknown; description?: unknown }> : [])
      .map(option => `- ${[option.label, option.description].map(plain).filter(Boolean).join(': ')}`),
  ]));
}

/** A call that runs a nested agent: its result is that agent's answer. */
function runsNestedAgent(name: unknown, toolKind?: unknown): boolean {
  return toolKind === 'task' || (typeof name === 'string' && toolDisplay(name).toolKind === 'task');
}

type Shaped = Pick<ConversationEntry, 'kind' | 'speaker' | 'text'> & { from?: string; to?: string };

/** Turns saved events into entries. One turn is held at a time, since a v1 event can repeat a v2 one. */
class ConversationProjection {
  private turn: RunEvent[] = [];
  /** Delivery steps and replays save one message more than once. */
  private readonly seen = new Set<string>();
  /** v1 calls that run a nested agent: a v1 result does not name its tool. */
  private readonly nestedCalls = new Set<unknown>();
  /** A runner with v2 events is between `turn.started` and `turn.completed`. */
  private turnOpen = false;

  constructor(private readonly run: ConversationRun, private readonly includeTools: boolean, private readonly emit: (entry: ConversationEntry) => void) {}

  add(event: RunEvent): void {
    if (event.type === 'user-message' || event.type === 'turn.started') this.flush();
    if (event.type === 'turn.started') this.turnOpen = true;
    if (event.type === 'turn.completed') this.turnOpen = false;
    this.turn.push(event);
  }

  /**
   * Ends the conversation. A v1 event of a turn that still runs can get its v2 twin at any moment,
   * and the twin gives the number. So such an event waits, and no number changes after it was read.
   */
  finish(): void {
    this.flush(this.turnOpen && this.run.status === 'running');
  }

  private flush(twinsCanFollow = false): void {
    const events = this.turn;
    this.turn = [];
    if (events.length === 0) return;
    // A v2 snapshot before the last one repeats it, and `started` holds no whole text.
    const compared = events.filter(event => !event.type.startsWith('item.') || event.type === 'item.completed' || itemOf(event)?.kind === 'tool');
    const kept = new Set(canonicalSessionItems(compared).filter(item => item.key.startsWith('v1-')).flatMap(item => [item.firstSeq, item.lastSeq]));
    const errors = new Set<string>();
    for (const event of events) {
      const v1 = event.type === 'text' || event.type === 'tool-call' || event.type === 'tool-result';
      const repeated = v1 && (twinsCanFollow || !kept.has(event.seq));
      const shaped = repeated ? undefined : this.shape(event);
      // A v1 `error` and a v2 `session.error` report one failure.
      if (shaped?.kind === 'error' && errors.size === errors.add(shaped.text).size) continue;
      if (shaped?.text.trim()) this.emit({ number: event.seq, at: event.ts, ...shaped });
    }
  }

  private first(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return true;
  }

  private shape(event: RunEvent): Shaped | undefined {
    const question = askText(event);
    if (question) return { kind: 'question', speaker: 'assistant', text: question };
    switch (event.type) {
      case 'user-message': return { kind: 'message', speaker: 'user', text: userMessageText(event) };
      case 'agent-input': return this.agentInput(event);
      case 'conversation-message': return this.conversationMessage(event);
      case 'human-input-delivered': return this.supervisorAnswer(event);
      case 'text': return { kind: 'message', speaker: 'assistant', text: topLevelAssistantText(event) ?? '' };
      case 'item.started': case 'item.completed': return this.item(event);
      default: return this.includeTools ? this.toolEvent(event) : undefined;
    }
  }

  /** Squawk's own notices (`lifecycle`) are not part of the conversation. */
  private agentInput(event: RunEvent): Shaped | undefined {
    const parsed = agentInputEventSchema.safeParse(event);
    if (!parsed.success || parsed.data.input.source !== 'agent') return undefined;
    const { id, text, conversation, parentRunId } = parsed.data.input;
    return this.first(id) ? { kind: 'message', speaker: 'agent', from: addressOf(conversation?.senderSquawkCode, conversation?.senderRunId ?? parentRunId), text } : undefined;
  }

  private conversationMessage(event: RunEvent): Shaped | undefined {
    const parsed = conversationMessageEventSchema.safeParse(event);
    if (!parsed.success || !this.first(parsed.data.message.id)) return undefined;
    const { message } = parsed.data;
    return message.senderRunId === this.run.id
      ? { kind: 'message', speaker: 'assistant', to: addressOf(message.recipientSquawkCode, message.recipientRunId), text: message.text }
      : { kind: 'message', speaker: 'agent', from: addressOf(message.senderSquawkCode, message.senderRunId), text: message.text };
  }

  /** A supervisor's answer has no `user-message`; the event that closes the question carries it. */
  private supervisorAnswer(event: RunEvent): Shaped | undefined {
    if (event.source !== 'parent' || typeof event.answer !== 'string') return undefined;
    // `ask-closed:<askSeq>:<inputId>`: the input can also be saved as a message.
    const inputId = typeof event.projectionId === 'string' ? /^ask-closed:\d+:(.+)$/.exec(event.projectionId)?.[1] : undefined;
    const fresh = inputId === undefined || this.first(inputId);
    return this.first(`answer:${String(event.askSeq)}`) && fresh ? { kind: 'message', speaker: 'agent', from: 'supervisor', text: event.answer } : undefined;
  }

  private item(event: RunEvent): Shaped | undefined {
    const text = topLevelAssistantText(event);
    if (text !== undefined) return { kind: 'message', speaker: 'assistant', text };
    const item = itemOf(event);
    if (!this.includeTools || item?.kind !== 'tool' || item.parentItemId !== undefined) return undefined;
    const call = `call:${event.stepId ?? ''}:${plain(item.id)}`;
    if (event.type === 'item.started') {
      this.seen.add(call);
      return { kind: 'tool-call', speaker: 'assistant', text: lines(item.name, item.input) };
    }
    const started = this.seen.delete(call);
    const output = item.output !== undefined && runsNestedAgent(item.name, item.toolKind) ? NESTED_ANSWER : item.output;
    return { kind: 'tool-result', speaker: 'tool', text: lines(`${plain(item.title) || plain(item.name)} (${plain(item.status)})`, started ? undefined : item.input, output, item.error) };
  }

  private toolEvent(event: RunEvent): Shaped | undefined {
    if (event.parentItemId !== undefined) return undefined;
    switch (event.type) {
      case 'tool-call':
        if (runsNestedAgent(event.tool)) this.nestedCalls.add(event.id);
        return { kind: 'tool-call', speaker: 'assistant', text: lines(event.tool, event.input) };
      case 'tool-result': return { kind: 'tool-result', speaker: 'tool', text: this.nestedCalls.has(event.toolCallId) ? NESTED_ANSWER : plain(event.result) };
      case 'error': case 'session.error': return { kind: 'error', speaker: 'squawk', text: plain(event.message) };
      case 'step-end': return event.status === 'failed' ? { kind: 'error', speaker: 'squawk', text: lines('Step failed', event.error) } : undefined;
      default: return undefined;
    }
  }
}

function addressOf(code: string | undefined, id: string): string {
  return code === undefined ? id : `@${code}`;
}

function relevant(line: string, includeTools: boolean): boolean {
  if (MESSAGE_LINE.test(line)) return true;
  if (line.includes('"type":"item.')) {
    return (line.includes('"type":"item.completed"') && ITEM_MESSAGE.test(line))
      || (includeTools && !line.includes('"type":"item.updated"') && ITEM_TOOL.test(line));
  }
  return includeTools && TOOL_LINE.test(line);
}

function parsed(line: string): RunEvent | undefined {
  try {
    const event = JSON.parse(line) as Partial<RunEvent>;
    return typeof event.seq === 'number' && typeof event.type === 'string' && typeof event.ts === 'string' ? event as RunEvent : undefined;
  } catch { return undefined; }
}

class StopReading extends Error {}

/**
 * Visits the conversation in order until `visit` returns false. An answer other than `complete`
 * says that the visited entries do not show everything that was said.
 */
export async function readConversation(
  dataDir: string,
  run: ConversationRun,
  visit: (entry: ConversationEntry) => boolean,
  options: ReadConversationOptions = {},
): Promise<TaskHistoryState> {
  const includeTools = options.includeTools === true;
  const deadline = performance.now() + (options.timeoutMs ?? READ_TIMEOUT_MS);
  const emit = (entry: ConversationEntry) => { if (!visit(entry)) throw new StopReading(); };
  const projection = new ConversationProjection(run, includeTools, emit);
  let damaged = 0;
  let late = false;
  try {
    const opening = openingPrompt(run);
    if (opening) emit(opening);
    await readHistoryLines(dataDir, run.id, line => {
      options.signal?.throwIfAborted();
      if (performance.now() > deadline) { late = true; throw new StopReading(); }
      if (!line.trim()) return;
      const wanted = relevant(line, includeTools);
      const event = wanted ? parsed(line) : undefined;
      if (event) projection.add(event);
      else if (wanted || !line.startsWith('{') || !line.trimEnd().endsWith('}')) damaged += 1;
    });
    projection.finish();
  } catch (error) {
    options.signal?.throwIfAborted();
    if (!(error instanceof StopReading)) return unreadable(run, error);
  }
  if (late) return { state: 'incomplete', reason: 'Reading took too long. Later messages are missing.' };
  if (damaged > 0) return { state: 'incomplete', reason: `${damaged} damaged record(s) in the saved history could not be read.` };
  if (await hasSetAsideHistory(dataDir, run.id)) return { state: 'incomplete', reason: 'Squawk could not read an older part of the saved history and set it aside.' };
  return { state: 'complete' };
}

function unreadable(run: ConversationRun, error: unknown): TaskHistoryState {
  const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
  // A task that waits for its first start has nothing saved yet.
  if (missing && run.status === 'queued' && run.startedAt === undefined && run.continuationMessage === undefined) return { state: 'complete' };
  return { state: 'unavailable', reason: missing ? 'The saved history of this task is missing.' : 'The saved history of this task could not be read.' };
}
