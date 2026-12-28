import { clampText } from '../../core/clamp-text.ts';

/** The first line that is not blank, trimmed and clamped; undefined when there is none. */
export function firstLine(text: string | undefined, max: number): string | undefined {
  const line = text?.match(/\S[^\r\n\u2028\u2029]*/)?.[0].trimEnd();
  return line === undefined ? undefined : clampText(line, max);
}
