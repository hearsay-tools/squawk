import { REVIEW_THREAD_LIMITS } from '@hearsay-tools/squawk/plugin/contract/review-threads';

/** Tags that GitHub draws in a comment. Another word in angle brackets, such as `Map<string>`, is text. */
const INLINE_TAGS = 'a|b|code|del|em|font|i|ins|kbd|mark|s|samp|small|span|strong|sub|sup|u|var|wbr';
const BLOCK_TAGS = 'blockquote|br|dd|details|div|dl|dt|h[1-6]|hr|li|ol|p|pre|summary|table|tbody|td|th|thead|tr|ul';
const IMAGE_TAGS = 'img|picture|source|video';

/** The leftmost match wins, so nothing inside code is touched. */
const TOKENS = new RegExp([
  '(?<fence>^[ \\t]{0,3}(?<mark>`{3,}(?!`)|~{3,}(?!~))[^\\n]*\\n(?:[\\s\\S]*?^[ \\t]{0,3}\\k<mark>[`~]*[ \\t]*$|[\\s\\S]*))',
  '(?<span>(?<ticks>(?<!`)`+(?!`))[\\s\\S]*?(?<!`)\\k<ticks>(?!`))',
  '(?<comment><!--[\\s\\S]*?(?:-->|(?![\\s\\S])))',
  '!\\[(?<alt>[^\\[\\]]*)\\]\\([^()\\n]*\\)',
  `(?<image></?(?:${IMAGE_TAGS})\\b[^<>]*>[ \\t]*)`,
  `(?<block></?(?:${BLOCK_TAGS})\\b[^<>]*>)`,
  `(?<inline></?(?:${INLINE_TAGS})\\b[^<>]*>)`,
].join('|'), 'gim');

/** Cut before a character that takes two code units, never inside it. */
function cutAt(text: string, max: number): string {
  if (text.length <= max) return text;
  const code = text.charCodeAt(max - 1);
  return text.slice(0, code >= 0xd800 && code <= 0xdbff ? max - 1 : max);
}

/**
 * A comment's Markdown without the parts that only GitHub's page draws: hidden HTML comments, HTML
 * tags and images. Review apps wrap their findings in them. This makes the text readable, not safe:
 * whoever shows it still treats it as untrusted.
 */
export function readableCommentText(body: string, max: number = REVIEW_THREAD_LIMITS.commentText): { text: string; cut: boolean } {
  const read = cutAt(body.replaceAll('\r\n', '\n'), max * 5);
  const text = read.replace(TOKENS, (match, ...rest) => {
    const groups = rest.at(-1) as Record<string, string | undefined>;
    if (groups.fence !== undefined || groups.span !== undefined) return match;
    return groups.block !== undefined ? '\n' : groups.alt ?? '';
  }).replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n').trim();
  return text.length > max
    ? { text: cutAt(text, max).trimEnd(), cut: true }
    : { text, cut: body.length > max * 5 };
}
