import type { RunEvent, RunRecord } from '@hearsay-tools/squawk/plugin/contract';
import { ACTIVITY_TOOL_TITLE_MAX, OUTPUT_LINES_MAX } from '@hearsay-tools/squawk/plugin/contract/activity';
import { firstLine } from './text.ts';

type Output = NonNullable<RunRecord['lastOutput']>;
type Line = { id?: string; text: string };
const STREAM_LIMIT = 64;

/** Never combine delta text: each event was redacted separately. Only an agent item's
 *  complete field supplies a line. Mirrored v1 fragments have no such item identity. */
function itemOutput(item: unknown) {
  if (!item || typeof item !== 'object' || !('id' in item) || typeof item.id !== 'string' || !('kind' in item)) return;
  const id = item.id;
  switch (item.kind) {
    case 'reasoning': return { id };
    case 'message':
      if ('role' in item && item.role === 'assistant' && 'text' in item && typeof item.text === 'string') return { id, text: item.text };
      return;
    case 'tool': return { id, tool: true, text: 'title' in item && typeof item.title === 'string' ? item.title : '' };
    default: return;
  }
}

/** The history survives the tool tracker's idle prune. Only the time and lines go on disk. */
export class RunOutput {
  private dirty = false;
  private at: string;
  /** The last work without output. Live only: a checkpoint keeps the time of the last output. */
  private progressAt = '';
  private lines: Line[];
  /** Only open agent items admit deltas. A field does not identify the kind of item:
   *  Claude streams reasoning on the text field. Retain tool titles for untitled completions. */
  private readonly streams = new Map<string, string | undefined>();

  constructor(saved: Output | undefined) {
    this.at = saved?.at ?? '';
    this.lines = saved?.lines.map(text => ({ text })) ?? [];
  }

  read(): Output { return { ...this.saved(), at: this.progressAt > this.at ? this.progressAt : this.at }; }

  private saved(): Output { return { at: this.at, lines: this.lines.map(line => line.text) }; }

  /** Move the time only, and never back. */
  progress(at: string): boolean {
    if (at <= this.read().at) return false;
    this.progressAt = at;
    return true;
  }

  takeCheckpoint(): Output | undefined {
    if (!this.dirty) return;
    this.dirty = false;
    return this.saved();
  }

  superseded(saved: Output | undefined): boolean {
    return !!saved && Date.parse(saved.at) > Date.parse(this.at);
  }

  /** Item ids belong to a session, not to the run. */
  newSession(): void {
    this.streams.clear();
    this.lines = this.lines.map(({ text }) => ({ text }));
  }

  observe(event: RunEvent): boolean {
    if (event.late || (this.at && Date.parse(event.ts) < Date.parse(this.at))) return false;
    if (event.type === 'item.delta') {
      if (typeof event.itemId !== 'string' || !this.streams.has(event.itemId)) return false;
    } else {
      const item = itemOutput(event.item);
      if (!item) return false;
      this.snapshot(item, event.type === 'item.completed');
    }
    this.at = event.ts;
    this.dirty = true;
    return true;
  }

  private snapshot(item: NonNullable<ReturnType<typeof itemOutput>>, completed: boolean): void {
    const { id } = item;
    const line = firstLine(item.text, ACTIVITY_TOOL_TITLE_MAX);
    const title = item.tool ? line ?? this.streams.get(id) ?? this.lines.find(entry => entry.id === id)?.text : undefined;
    this.streams.delete(id);
    if (!completed) {
      this.streams.set(id, title);
      if (this.streams.size > STREAM_LIMIT) this.streams.delete(this.streams.keys().next().value!);
    }
    const text = line ?? title;
    if (text) this.lines = [{ id, text }, ...this.lines.filter(entry => entry.id !== id)].slice(0, OUTPUT_LINES_MAX);
  }
}
