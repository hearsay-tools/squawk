import {
  TASK_HISTORY_LIMITS,
  type TaskHistoryEntry,
  type TaskHistoryMatch,
  type TaskHistoryPage,
  type TaskHistoryReadRequest,
  type TaskHistorySearchRequest,
  type TaskHistorySearchResult,
} from '@open-mercato/cezar-contract/task-history';
import { readConversation, type ConversationEntry } from './conversation-history.ts';

/** The two bounded reads of a task's conversation (hearsay-tools/squawk#6369). */

type HistoryRun = Parameters<typeof readConversation>[1];

const EXCERPT_BEFORE = 100;
/** A cut shorter than this says too little to spend the rest of the budget on. */
const MIN_CUT = 200;

/** `text.slice(from, to)`, never through a surrogate pair. */
function sliceText(text: string, from: number, to: number): string {
  const inPair = (at: number) => at > 0 && at < text.length && (text.charCodeAt(at) & 0xfc00) === 0xdc00 && (text.charCodeAt(at - 1) & 0xfc00) === 0xd800;
  return text.slice(inPair(from) ? from + 1 : from, inPair(to) ? to - 1 : to);
}

function excerptOf(text: string, at: number): string {
  const start = Math.max(0, at - EXCERPT_BEFORE);
  const end = Math.min(text.length, start + TASK_HISTORY_LIMITS.excerptChars);
  return `${start > 0 ? '…' : ''}${sliceText(text, start, end)}${end < text.length ? '…' : ''}`;
}

export async function searchConversation(dataDir: string, run: HistoryRun, request: TaskHistorySearchRequest, signal?: AbortSignal): Promise<TaskHistorySearchResult> {
  // A regular expression keeps the match position in the original text; lower-casing can change its length.
  const literal = new RegExp(request.query.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'), 'iu');
  const limit = request.limit ?? TASK_HISTORY_LIMITS.matches.default;
  const matches: TaskHistoryMatch[] = [];
  let more = false;
  const history = await readConversation(dataDir, run, ({ text, ...entry }) => {
    if (request.after !== undefined && entry.number <= request.after) return true;
    const at = literal.exec(text)?.index;
    if (at === undefined) return true;
    if (matches.length === limit) { more = true; return false; }
    matches.push({ ...entry, excerpt: excerptOf(text, at) });
    return true;
  }, { includeTools: request.includeTools, signal });
  return { taskId: run.id, history, matches, ...(more ? { next: matches.at(-1)!.number } : {}) };
}

/** Entries nearest to one end, in at most `maxChars` characters. Memory stays bounded while a long history streams by. */
class Window {
  readonly entries: TaskHistoryEntry[] = [];
  private chars = 0;
  dropped = false;
  constructor(private readonly maxChars: number) {}

  /** Keeps the newest entries: older ones leave once the newer ones alone fill the budget. */
  slide(entry: ConversationEntry): void {
    const held = cut(entry, this.maxChars);
    this.entries.push(held);
    this.chars += held.text.length;
    while (this.entries.length > TASK_HISTORY_LIMITS.entries || this.chars - this.entries[0]!.text.length >= this.maxChars) {
      this.chars -= this.entries.shift()!.text.length;
      this.dropped = true;
    }
  }

  /** Keeps the oldest entries; false once there is room for no more. */
  fill(entry: ConversationEntry): boolean {
    if (this.chars >= this.maxChars || this.entries.length >= TASK_HISTORY_LIMITS.entries) { this.dropped = true; return false; }
    const held = cut(entry, this.maxChars);
    this.entries.push(held);
    this.chars += held.text.length;
    return true;
  }
}

function cut(entry: ConversationEntry | TaskHistoryEntry, max: number): TaskHistoryEntry {
  if (entry.text.length <= max) return entry;
  const fullLength = 'fullLength' in entry && entry.fullLength !== undefined ? entry.fullLength : entry.text.length;
  return { ...entry, text: sliceText(entry.text, 0, max), fullLength };
}

/** Takes entries outward from the anchor, so that the budget goes to its nearest neighbours. */
function takeNearest(older: readonly TaskHistoryEntry[], anchor: TaskHistoryEntry | undefined, newer: readonly TaskHistoryEntry[], maxChars: number) {
  const taken: TaskHistoryEntry[] = [];
  let left = maxChars;
  const take = (entry: TaskHistoryEntry, side: 'push' | 'unshift'): boolean => {
    if (taken.length >= TASK_HISTORY_LIMITS.entries || left <= 0 || (taken.length > 0 && entry.text.length > left && left < MIN_CUT)) return false;
    const held = cut(entry, left);
    taken[side](held);
    left -= held.text.length;
    return true;
  };
  if (anchor) take(anchor, 'push');
  let olderCount = 0;
  let newerCount = 0;
  for (let open = { older: true, newer: true }; open.older || open.newer;) {
    open = {
      older: open.older && olderCount < older.length && take(older[older.length - 1 - olderCount]!, 'unshift') && ++olderCount > 0,
      newer: open.newer && newerCount < newer.length && take(newer[newerCount]!, 'push') && ++newerCount > 0,
    };
  }
  return { taken, olderLeft: olderCount < older.length, newerLeft: newerCount < newer.length };
}

export async function readConversationPage(dataDir: string, run: HistoryRun, request: TaskHistoryReadRequest, signal?: AbortSignal): Promise<TaskHistoryPage> {
  const maxChars = request.maxChars ?? TASK_HISTORY_LIMITS.readChars.default;
  const older = new Window(maxChars);
  const newer = new Window(maxChars);
  let anchor: TaskHistoryEntry | undefined;
  let newerBeyond = false;
  const history = await readConversation(dataDir, run, entry => {
    if (request.after !== undefined) {
      if (entry.number > request.after) return newer.fill(entry);
      older.dropped = true;
      return true;
    }
    if (request.before !== undefined && entry.number >= request.before) { newerBeyond = true; return false; }
    if (request.around === undefined || entry.number < request.around) older.slide(entry);
    else if (anchor) return newer.fill(entry);
    else anchor = cut(entry, maxChars);
    return true;
  }, { includeTools: request.includeTools, signal });
  // A number past the end opens the newest entry, which `older` already holds.
  const { taken, olderLeft, newerLeft } = takeNearest(older.entries, anchor, newer.entries, maxChars);
  const first = taken[0];
  const last = taken.at(-1);
  return {
    taskId: run.id, history, entries: taken,
    ...(first && (olderLeft || older.dropped) ? { older: first.number } : {}),
    ...(last && (newerLeft || newer.dropped || newerBeyond) ? { newer: last.number } : {}),
  };
}
