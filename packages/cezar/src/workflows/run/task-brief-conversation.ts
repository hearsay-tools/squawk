import { classifyProviderError } from '../../core/provider-error.ts';
import { linesFromEnd } from '../../runs/event-history.ts';
import { openHistorySource } from '../../runs/history-file.ts';
import type { RunEvent } from '../../runs/store.ts';
import { topLevelAssistantText } from '../../runs/task-result-builder.ts';

export interface Said { at: string; text: string }
/** What a task's transcript says about its earlier sessions; each list is newest first. */
export interface BriefConversation {
  /** An earlier session did model work: it called a tool, or wrote more than a provider's error. */
  worked: boolean;
  operator: Said[];
  assistant: Said[];
}

interface ReadLimits { operatorBytes: number; assistant: number }

/** The lines this reader parses: the rest of a transcript, tool output above all, stays unparsed. */
const RELEVANT = /"type":"(?:user-message|text|tool-call|error)"|"kind":"message"/;
/** Both streams hold a message, so more entries are read than are returned. */
const ASSISTANT_READ = 40;

function parsed(line: string): RunEvent | undefined {
  try { return JSON.parse(line) as RunEvent; } catch { return undefined; }
}

function operatorText(event: RunEvent): string {
  if (typeof event.text === 'string' && event.text.trim()) return event.text;
  return Array.isArray(event.images) && event.images.length ? 'Attachments without text' : '';
}

/** Some runners write the provider's error as assistant text, and then report the same error. */
function isProviderError(text: string, laterErrors: readonly string[]): boolean {
  return classifyProviderError(text) !== null || laterErrors.some(message => message.includes(text.trim()));
}

/** Each message once: the v1 stream repeats a v2 message whole or in parts. */
function withoutRepeats(entries: ReadonlyArray<Said & { v1: boolean }>, max: number): Said[] {
  const whole = entries.filter(entry => !entry.v1).map(entry => entry.text);
  return entries.filter(entry => !entry.v1 || !whole.some(text => text.includes(entry.text.trim()))).slice(0, max).map(({ at, text }) => ({ at, text }));
}

/** Reads the end of the transcript, as far back as `limits` need. Undefined when it is missing or cannot be read.
 *  `sent` is the message that the launch itself sends: a launch that starts again records it again, so each
 *  newest message with its text is left out. */
export async function readBriefConversation(
  dataDir: string, runId: string, limits: ReadLimits, sent?: RunEvent,
): Promise<BriefConversation | undefined> {
  const source = await openHistorySource(dataDir, runId);
  if (!source) return undefined;
  try { return await conversationIn(linesFromEnd(source), limits, sent); } finally { await source.close(); }
}

async function conversationIn(lines: AsyncIterable<string>, limits: ReadLimits, sent?: RunEvent): Promise<BriefConversation> {
  const operator: Said[] = [];
  const assistant: Array<Said & { v1: boolean }> = [];
  const errors: string[] = [];
  const sentText = sent && operatorText(sent);
  const isSent = (said: string) => operator.length === 0 && said === sentText;
  let worked = false;
  let operatorBytes = 0;
  for await (const line of lines) {
    if (worked && operatorBytes >= limits.operatorBytes && assistant.length >= ASSISTANT_READ) break;
    if (!RELEVANT.test(line)) continue;
    const event = parsed(line);
    if (!event) continue;
    const text = topLevelAssistantText(event);
    if (event.type === 'tool-call') worked = true;
    else if (event.type === 'error') errors.push(String(event.message ?? ''));
    else if (event.type === 'user-message') {
      const said = operatorText(event);
      if (!said || operatorBytes >= limits.operatorBytes || isSent(said)) continue;
      operator.push({ at: event.ts, text: said });
      operatorBytes += Buffer.byteLength(said);
    } else if (text?.trim()) {
      worked ||= !isProviderError(text, errors);
      if (assistant.length < ASSISTANT_READ) assistant.push({ at: event.ts, text, v1: event.type === 'text' });
    }
  }
  return { worked, operator, assistant: withoutRepeats(assistant, limits.assistant) };
}
