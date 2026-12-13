import { clampText } from '../../core/clamp-text.ts';

/** The first line that is not blank, trimmed and clamped; undefined when there is none. */
export function firstLine(text: string | undefined, max: number): string | undefined {
  const line = text?.split(/\r?\n/).map((part) => part.trim()).find((part) => part.length > 0);
  return line === undefined ? undefined : clampText(line, max);
}
