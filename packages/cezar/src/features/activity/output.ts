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
    case 'reasoning': return { id, field: 'reasoning' };
    case 'message':
      if ('role' in item && item.role === 'assistant' && 'text' in item && typeof item.text === 'string') return { id, field: 'text', text: item.text };
      return;
    case 'tool': return { id, field: 'output', text: 'title' in item && typeof item.title === 'string' ? item.title : '' };
    default: return;
  }
}

/** The history survives the tool tracker's idle prune. Only the time and lines go on disk. */
export class RunOutput {
  private dirty = false;
  private at: string;
  private lines: Line[];
  /** Open item fields gate deltas (in particular, not the user's). Keep tool titles for
   *  completions without a title even when the start scrolled off the three visible lines. */
  private readonly streams = new Map<string, { field: string; title: string | undefined }>();

  constructor(saved: Output | undefined) {
    this.at = saved?.at ?? '';
    this.lines = saved?.lines.map(text => ({ text })) ?? [];
  }

  read(): Output { return { at: this.at, lines: this.lines.map(line => line.text) }; }

  takeCheckpoint(): Output | undefined {
    if (!this.dirty) return;
    this.dirty = false;
    return this.read();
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
      if (typeof event.itemId !== 'string' || !event.field || this.streams.get(event.itemId)?.field !== event.field) return false;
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
    const { id, field } = item;
    const line = firstLine(item.text, ACTIVITY_TOOL_TITLE_MAX);
    const title = field === 'output' ? line ?? this.streams.get(id)?.title ?? this.lines.find(entry => entry.id === id)?.text : undefined;
    this.streams.delete(id);
    if (!completed) {
      this.streams.set(id, { field, title });
      if (this.streams.size > STREAM_LIMIT) this.streams.delete(this.streams.keys().next().value!);
    }
    const text = line ?? title;
    if (text) this.lines = [{ id, text }, ...this.lines.filter(entry => entry.id !== id)].slice(0, OUTPUT_LINES_MAX);
  }
}
