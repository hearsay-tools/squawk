import { describe, expect, it } from 'vitest';
import { readableCommentText } from './github-comment-text.ts';

const text = (body: string) => readableCommentText(body).text;

describe('readableCommentText', () => {
  it.each([
    ['a hidden comment', 'Fix this.\n<!-- fingerprint: abc -->', 'Fix this.'],
    ['a hidden comment that never ends', 'Fix this.\n<!-- fingerprint', 'Fix this.'],
    ['a details block', '<details>\n<summary>Suggested fix</summary>\n\nUse `x`.\n</details>', 'Suggested fix\n\nUse `x`.'],
    ['inline tags', '**<sub><sub>P2</sub></sub> Badge** text', '**P2 Badge** text'],
    ['a badge image', '![P1 Badge](https://img.shields.io/badge/P1-orange?style=flat) Lost write', 'P1 Badge Lost write'],
    ['an HTML image', '<picture><img alt="x" src="https://a.example/x.png"></picture>Hello', 'Hello'],
    ['a line break tag', 'one<br/>two', 'one\ntwo'],
    ['Windows line ends', 'one\r\n\r\n\r\ntwo', 'one\n\ntwo'],
    ['words in angle brackets', 'Return a Map<string, number> or <T>.', 'Return a Map<string, number> or <T>.'],
    ['text after a longer closing row of backticks', '```\n<b>\n`````\n<b>x</b>', '```\n<b>\n`````\nx'],
    ['text after a longer closing row of tildes', '~~~\n<b>\n~~~~~\n<b>x</b>', '~~~\n<b>\n~~~~~\nx'],
    ['a link', 'See [the rule](https://example.com/a).', 'See [the rule](https://example.com/a).'],
  ])('reads %s', (_, body, expected) => {
    expect(text(body)).toBe(expected);
  });

  it.each([
    '```html\n<div><!-- keep --></div>\n```',
    '~~~\n![a](b)\n~~~',
    'Use `<img src=x>` or ``a ` <br>``.',
  ])('leaves code alone: %s', (body) => {
    expect(text(body)).toBe(body);
  });

  it('gives no text for a comment that is only markup', () => {
    expect(readableCommentText('<!-- a --><p>\n</p>')).toEqual({ text: '', cut: false });
  });

  it('cuts long text and says so, never inside a character', () => {
    expect(readableCommentText('abcdef', 4)).toEqual({ text: 'abcd', cut: true });
    expect(readableCommentText('abcd', 4)).toEqual({ text: 'abcd', cut: false });
    expect(readableCommentText('abc😀d', 4)).toEqual({ text: 'abc', cut: true });
    expect(readableCommentText(`${'<br>'.repeat(20)}end`, 4)).toEqual({ text: '', cut: true });
  });

  it('reads a long hostile comment in linear time', () => {
    // CPU time of this thread, so a busy host adds nothing. At this size linear reading takes a few
    // milliseconds and quadratic reading takes several seconds.
    const size = 100_000;
    for (const part of ['<!--', '![', '`', '~', '```\n', '<img ', '<a']) {
      const start = process.threadCpuUsage();
      readableCommentText(part.repeat(size / part.length), size);
      const { user, system } = process.threadCpuUsage(start);
      expect((user + system) / 1_000, part).toBeLessThan(500);
    }
  });
});
