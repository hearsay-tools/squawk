/** Claude `tool_result` wire helpers, shared by the v2 mapper and the v1 path in the runner. */

/** Flatten a `tool_result.content` (string or block array) to display text.
 *  Image blocks become a placeholder — they ride as their own events. */
export function stringifyToolResultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        const b = c as { type?: string; text?: string } | null;
        if (b?.type === 'text' && typeof b.text === 'string') return b.text;
        if (b?.type === 'image') return '[screenshot]'; // emitted as its own image event
        try {
          return JSON.stringify(b);
        } catch {
          return String(b);
        }
      })
      .join('\n');
  }
  try {
    // `JSON.stringify(undefined)` is `undefined`: a result without content is empty text.
    return JSON.stringify(content) ?? '';
  } catch {
    return String(content);
  }
}

/** base64 image blocks inside a tool_result's content, if any. */
export function toolResultImageBlocks(content: unknown): Array<{ media_type: string; data: string }> {
  if (!Array.isArray(content)) return [];
  const out: Array<{ media_type: string; data: string }> = [];
  for (const c of content) {
    const b = c as { type?: string; source?: { type?: string; media_type?: string; data?: string } } | null;
    if (b?.type === 'image' && b.source?.type === 'base64' && b.source.media_type && b.source.data) {
      out.push({ media_type: b.source.media_type, data: b.source.data });
    }
  }
  return out;
}
