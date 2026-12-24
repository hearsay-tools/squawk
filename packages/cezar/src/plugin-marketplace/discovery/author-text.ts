/** Text that a plugin author or a visitor wrote (spec 2026-12-25-plugin-marketplace § Discovery). */

const DESCRIPTION_MAX = 300;

/** Line and field breaks, which become a space so that the words around them stay apart. */
const BREAKS = /[\s\u0085\u2028\u2029]+/gu;
/** Control characters, halves of a broken character, and the characters that change the reading direction of the text around them. */
const CONTROL_OR_BIDI = /[\p{Cc}\p{Cs}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu;

/** Author text as one line of plain text of at most 300 characters, or null when nothing is left. */
export function cleanAuthorText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.replace(BREAKS, ' ').replace(CONTROL_OR_BIDI, '').replace(/ +/g, ' ').trim();
  const characters = [...text];
  if (characters.length === 0) return null;
  return characters.length > DESCRIPTION_MAX ? `${characters.slice(0, DESCRIPTION_MAX - 1).join('').trimEnd()}…` : text;
}

/**
 * A search query with no character that could add a search qualifier. Lower case keeps `OR` and
 * `NOT` plain words and gives one cache row to two spellings.
 */
export function cleanQuery(query: string): string {
  return query.replace(/[^\p{L}\p{N}@/._-]+/gu, ' ').trim().toLowerCase();
}
