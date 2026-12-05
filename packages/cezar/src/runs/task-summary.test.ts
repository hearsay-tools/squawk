import { describe, expect, it } from 'vitest';
import { WORKER_SUMMARY_PAGE_CHARS } from '@open-mercato/cezar-contract/delegation';
import { messageLineCount, summaryPage } from '../runs/task-summary.ts';

describe('worker summary line pages (hearsay-tools/squawk#4556)', () => {
  it('counts lines, ignoring one trailing newline', () => {
    expect(messageLineCount('one')).toBe(1);
    expect(messageLineCount('one\ntwo')).toBe(2);
    expect(messageLineCount('one\ntwo\n')).toBe(2);
    expect(messageLineCount('one\n\nthree')).toBe(3);
  });

  it('returns the whole message by default and names no next page', () => {
    expect(summaryPage('a\nb\nc')).toEqual({ totalLines: 3, offset: 1, lineCount: 3, text: 'a\nb\nc' });
  });

  it('returns the requested window and the offset of the next page', () => {
    const text = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n');
    expect(summaryPage(text, 3, 4)).toEqual({ totalLines: 10, offset: 3, lineCount: 4, text: 'line 3\nline 4\nline 5\nline 6', nextOffset: 7 });
    expect(summaryPage(text, 7, 4)).toEqual({ totalLines: 10, offset: 7, lineCount: 4, text: 'line 7\nline 8\nline 9\nline 10' });
  });

  it('returns an empty page past the last line', () => {
    expect(summaryPage('a\nb', 5)).toEqual({ totalLines: 2, offset: 5, lineCount: 0, text: '' });
  });

  it('ends a page at a line boundary before the character cap', () => {
    const line = 'x'.repeat(40_000);
    const page = summaryPage([line, line, line].join('\n'));
    expect(page).toMatchObject({ totalLines: 3, offset: 1, lineCount: 2, nextOffset: 3 });
    expect(page.text.length).toBeLessThanOrEqual(WORKER_SUMMARY_PAGE_CHARS);
  });

  it('counts a line longer than a page as several lines, so every character is readable', () => {
    const long = `${'a'.repeat(WORKER_SUMMARY_PAGE_CHARS)}${'b'.repeat(10)}`;
    expect(messageLineCount(`${long}\nnext`)).toBe(3);
    const first = summaryPage(`${long}\nnext`);
    expect(first).toMatchObject({ totalLines: 3, offset: 1, lineCount: 1, nextOffset: 2 });
    expect(first.text).toBe('a'.repeat(WORKER_SUMMARY_PAGE_CHARS));
    expect(summaryPage(`${long}\nnext`, 2)).toEqual({ totalLines: 3, offset: 2, lineCount: 2, text: `${'b'.repeat(10)}\nnext` });
  });
});
