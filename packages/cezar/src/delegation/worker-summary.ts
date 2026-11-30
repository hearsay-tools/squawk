import { WORKER_SUMMARY_PAGE_CHARS } from '@open-mercato/cezar-contract/delegation';
import type { WorkerSummaryPage } from '@open-mercato/cezar-contract';

/** The default line window of one `worker summary` call. */
export const WORKER_SUMMARY_DEFAULT_LIMIT = 500;

/** The lines of a message. One trailing newline ends the last line; it starts no empty line. */
function messageLines(text: string): string[] {
  const lines = text.split('\n');
  if (lines.length > 1 && lines.at(-1) === '') lines.pop();
  return lines;
}

/** How many lines `worker summary` counts in a message. */
export const messageLineCount = (text: string): number => messageLines(text).length;

/**
 * One line window of a worker's final message (hearsay-tools/squawk#4556). The page holds at most
 * `limit` lines and ends at a line boundary before the page character cap. A first line longer than
 * the cap is returned cut, so every page moves the reader forward.
 */
export function summaryPage(text: string, offset = 1, limit = WORKER_SUMMARY_DEFAULT_LIMIT): Pick<WorkerSummaryPage, 'totalLines' | 'offset' | 'lineCount' | 'text' | 'lineTruncated' | 'nextOffset'> {
  const lines = messageLines(text);
  const window = lines.slice(offset - 1, offset - 1 + limit);
  let size = 0; let lineCount = 0;
  for (const line of window) {
    const next = size + (lineCount === 0 ? 0 : 1) + line.length;
    if (next > WORKER_SUMMARY_PAGE_CHARS) break;
    size = next; lineCount++;
  }
  const lineTruncated = lineCount === 0 && window.length > 0;
  const pageText = lineTruncated ? window[0]!.slice(0, WORKER_SUMMARY_PAGE_CHARS) : window.slice(0, lineCount).join('\n');
  const returned = lineTruncated ? 1 : lineCount;
  const nextOffset = offset + returned;
  return { totalLines: lines.length, offset, lineCount: returned, text: pageText,
    ...(lineTruncated ? { lineTruncated } : {}), ...(nextOffset <= lines.length ? { nextOffset } : {}) };
}
