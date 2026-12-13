/**
 * Strip `//` line and slash-star block comments from JSONC, string-aware so a
 * `//` or `/*` inside a JSON string is preserved. Whitespace-preserving (spans
 * are blanked, not removed) so parser error offsets still line up with the
 * source. Only used to parse — the original bytes are what gets written.
 */
export function stripJsonComments(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && input[i + 1] === '/') {
      // Line comment runs to EOL; nothing follows it on the line, so dropping the
      // body doesn't shift any later token — only the newline must be preserved.
      while (i < input.length && input[i] !== '\n') i++;
      out += input[i] === '\n' ? '\n' : '';
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      out += '  '; // the opening `/*`, blanked in place so same-line offsets after it hold
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        out += input[i] === '\n' ? '\n' : ' ';
        i++;
      }
      i++; // land on the closing '/'
      out += '  '; // the closing `*/`
      continue;
    }
    out += ch;
  }
  return out;
}
