import { WORKER_SUMMARY_PAGE_CHARS } from '@open-mercato/cezar-contract/delegation';
import type { WorkerSummaryPage } from '@open-mercato/cezar-contract';

/** The default line window of one `task summary` / `worker summary` call. */
export const TASK_SUMMARY_DEFAULT_LIMIT = 500;

/** The lines of a message. One trailing newline ends the last line; it starts no empty line. A line
 *  longer than a page counts as several lines of at most a page each, so every character is readable. */
function messageLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return lines.flatMap(line => line.length <= WORKER_SUMMARY_PAGE_CHARS ? [line]
    : Array.from({ length: Math.ceil(line.length / WORKER_SUMMARY_PAGE_CHARS) }, (_, i) => line.slice(i * WORKER_SUMMARY_PAGE_CHARS, (i + 1) * WORKER_SUMMARY_PAGE_CHARS)));
}

/** How many lines `summary` counts in a message. */
export const messageLineCount = (text: string): number => messageLines(text).length;

/**
 * One line window of a task's final message (hearsay-tools/squawk#4556). The page holds at most
 * `limit` lines and ends at a line boundary before the page character cap. No line is longer than the
 * cap, so every page that has lines left holds at least one.
 */
export function summaryPage(text: string, offset = 1, limit = TASK_SUMMARY_DEFAULT_LIMIT): Pick<WorkerSummaryPage, 'totalLines' | 'offset' | 'lineCount' | 'text' | 'nextOffset'> {
  const lines = messageLines(text);
  const window = lines.slice(offset - 1, offset - 1 + limit);
  let size = 0; let lineCount = 0;
  for (const line of window) {
    const next = size + (lineCount === 0 ? 0 : 1) + line.length;
    if (next > WORKER_SUMMARY_PAGE_CHARS) break;
    size = next; lineCount++;
  }
  const nextOffset = offset + lineCount;
  return { totalLines: lines.length, offset, lineCount, text: window.slice(0, lineCount).join('\n'), ...(nextOffset <= lines.length ? { nextOffset } : {}) };
}
