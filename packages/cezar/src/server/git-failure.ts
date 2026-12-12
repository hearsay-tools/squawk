const DEFAULT_MAX_CHARS = 1000;
const DEFAULT_FALLBACK = 'Git operation failed';

/** Split Git output into trimmed non-empty lines, keeping the last frame of any `\r` progress line. */
function cleanLines(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/\r+$/, '').split('\r').pop()?.trim() ?? '')
    .filter(Boolean);
}

function selectFailureLines(
  stderr?: string,
  stdout?: string,
  message?: string,
  fallback = DEFAULT_FALLBACK,
): string[] {
  const errLines = cleanLines(stderr);
  const outLines = cleanLines(stdout);
  const errStart = errLines.findIndex((line) => /^(fatal|error):/i.test(line));
  if (errStart !== -1) {
    const errBlock = errLines.slice(errStart);
    const conflictLines = outLines.filter((line) => /^CONFLICT\b/i.test(line) && !errBlock.includes(line));
    return conflictLines.length > 0 ? [...conflictLines, ...errBlock] : errBlock;
  }

  const outStart = outLines.findIndex((line) => /^(CONFLICT\b|fatal:|error:)/i.test(line));
  if (outStart !== -1) return outLines.slice(outStart);

  if (errLines.length > 0) return errLines;
  if (outLines.length > 0) return outLines;
  const msgLines = cleanLines(message);
  return msgLines.length > 0 ? msgLines : [fallback];
}

function moreSuffix(remaining: number): string {
  return `\n… (+${remaining} more ${remaining === 1 ? 'line' : 'lines'})`;
}

function joinBoundedLines(lines: string[], maxChars: number): string {
  const full = lines.join('\n');
  if (full.length <= maxChars) return full;

  const first = lines[0] ?? '';
  if (first.length >= maxChars) {
    return maxChars > 1 ? `${first.slice(0, maxChars - 1)}…` : first.slice(0, maxChars);
  }

  let kept = first;
  for (let i = 1; i < lines.length; i += 1) {
    const next = `${kept}\n${lines[i]}`;
    const remaining = lines.length - (i + 1);
    const reserve = remaining > 0 ? moreSuffix(remaining).length : 0;
    if (next.length + reserve > maxChars) {
      const suffix = moreSuffix(lines.length - i);
      return kept.length + suffix.length <= maxChars ? `${kept}${suffix}` : kept;
    }
    kept = next;
  }
  return kept;
}

/**
 * Extract the actionable lines from a failed Git command, keeping multi-line details such as the
 * list of files that would be overwritten by a merge or checkout while skipping preceding fetch
 * progress and pre-error hints. When stderr carries an error block alongside stdout `CONFLICT`
 * lines (such as `pull.rebase=true`), the conflict lines are prepended so affected files stay
 * visible.
 */
export function formatGitFailure(
  output: { stderr?: string | undefined; stdout?: string | undefined; message?: string | undefined },
  options: { fallback?: string; maxChars?: number } = {},
): string {
  const lines = selectFailureLines(output.stderr, output.stdout, output.message, options.fallback);
  return joinBoundedLines(lines, options.maxChars ?? DEFAULT_MAX_CHARS);
}
