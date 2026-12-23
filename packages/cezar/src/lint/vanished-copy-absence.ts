import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitSync } from '../git-command.ts';
import { repoRoot } from './source-rule.ts';

/**
 * Advisory repo-wide vanished-copy absence scanner.
 *
 * Flags multi-word instructional-copy string literals inside `.not.toContain(...)`,
 * `.not.toContainText(...)`, and `.not.toHaveTextContent(...)` assertions in test files
 * when that string appears nowhere else in the same test file (outside `.not.*` absence calls)
 * and nowhere else in any other tracked code file.
 *
 * Runs as an advisory note in `packages/cezar/src/lint/run.ts` (never fails exit code), because
 * runtime-composed phrases can legitimately appear only in tests.
 */

const SCANNED_CODE_FILE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_FILE = /\.(?:test|spec|e2e|testkit)\.[^./]+$/;
const ABSENCE_MATCHER = /\.not\.(?:toContain|toContainText|toHaveTextContent)\(\s*/g;
const PRESENT_MATCHER = /(?<!\.not)\.(?:toContain|toContainText|toHaveTextContent)\(\s*/g;

/** Shared prefix long enough to treat two needles as siblings of the same template family. */
const SIBLING_PREFIX_LENGTH = 16;

const SIMPLE_ESCAPES: Record<string, string> = {
  n: '\n',
  r: '\r',
  t: '\t',
  b: '\b',
  f: '\f',
  v: '\v',
  '0': '\0',
};

const SKIP_NEEDLE_PATTERNS: readonly RegExp[] = [
  /[<>]/,
  /&[a-z]+;/i,
  /^(?:data-|href=|action=|id=|class=|aria-|src=|style=)/,
  /^https?:\/\//,
  /<script|javascript:|onerror=/i,
];

const RAW_HEX_ESCAPE = /\\(?:u[0-9a-f]{4}|x[0-9a-f]{2})/i;
const SENTENCE_END = /[.!?…]$/;
const TITLE_WORD = /^[A-Z]/;

export interface VanishedCopyAbsenceCandidate {
  file: string;
  line: number;
  column: number;
  needle: string;
}

interface QuotedString {
  decoded: string;
  rawInner: string;
  end: number;
}

interface ContainCall {
  kind: 'absent' | 'present';
  start: number;
  end: number;
  quoted: QuotedString;
}

interface LocalCandidate {
  file: string;
  line: number;
  column: number;
  quoted: QuotedString;
}

/** True when `relativePath` is a test, spec, e2e, or testkit file. */
export function isTestFilePath(relativePath: string): boolean {
  return TEST_FILE.test(relativePath);
}

/** True when a quoted literal looks like multi-word instructional or UI copy worth checking. */
export function isInstructionalCopyNeedle(decoded: string, rawInner: string): boolean {
  const trimmed = decoded.trim();
  if (!/[A-Za-z]/.test(trimmed) || !/\s/.test(trimmed)) return false;
  if (RAW_HEX_ESCAPE.test(rawInner)) return false;
  if (SKIP_NEEDLE_PATTERNS.some((pattern) => pattern.test(trimmed))) return false;
  const words = trimmed.split(/\s+/).filter(Boolean);
  const titleCaseLabel = words.length === 2 && words.every((word) => TITLE_WORD.test(word));
  return words.length >= 3 || titleCaseLabel || SENTENCE_END.test(trimmed);
}

function longestCommonPrefixLength(left: string, right: string): number {
  const limit = Math.min(left.length, right.length);
  let index = 0;
  while (index < limit && left[index] === right[index]) index += 1;
  return index;
}

function indexToLoc(source: string, index: number): { line: number; column: number } {
  let line = 1;
  let column = 0;
  for (let offset = 0; offset < index; offset += 1) {
    if (source[offset] === '\n') {
      line += 1;
      column = 0;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

function readHexEscape(source: string, index: number, kind: 'x' | 'u'): { value: string; end: number } | undefined {
  if (kind === 'u' && source[index + 1] === '{') {
    const close = source.indexOf('}', index + 2);
    if (close === -1) return undefined;
    const hex = source.slice(index + 2, close);
    if (!/^[0-9a-fA-F]+$/.test(hex)) return undefined;
    const codePoint = Number.parseInt(hex, 16);
    if (codePoint > 0x10ffff) return undefined;
    return { value: String.fromCodePoint(codePoint), end: close + 1 };
  }
  const width = kind === 'x' ? 2 : 4;
  const hex = source.slice(index + 1, index + 1 + width);
  if (hex.length !== width || !/^[0-9a-fA-F]+$/.test(hex)) return undefined;
  return { value: String.fromCharCode(Number.parseInt(hex, 16)), end: index + 1 + width };
}

function readEscape(source: string, index: number): { value: string; end: number } | undefined {
  const char = source[index];
  if (char === undefined) return undefined;
  if (char === 'x' || char === 'u') return readHexEscape(source, index, char);
  const simple = SIMPLE_ESCAPES[char];
  return { value: simple ?? char, end: index + 1 };
}

function readQuotedString(source: string, quoteIndex: number): QuotedString | undefined {
  const quote = source[quoteIndex];
  if (quote !== "'" && quote !== '"' && quote !== '`') return undefined;
  let index = quoteIndex + 1;
  let decoded = '';
  while (index < source.length) {
    const char = source[index]!;
    if (quote === '`' && char === '$' && source[index + 1] === '{') return undefined;
    if (char === '\\') {
      const escaped = readEscape(source, index + 1);
      if (!escaped) return undefined;
      decoded += escaped.value;
      index = escaped.end;
      continue;
    }
    if (char === quote) {
      return { decoded, rawInner: source.slice(quoteIndex + 1, index), end: index + 1 };
    }
    decoded += char;
    index += 1;
  }
  return undefined;
}

function matchCalls(content: string, kind: 'absent' | 'present', pattern: RegExp): ContainCall[] {
  const calls: ContainCall[] = [];
  pattern.lastIndex = 0;
  let match = pattern.exec(content);
  while (match !== null) {
    const quoted = readQuotedString(content, match.index + match[0].length);
    if (quoted) {
      calls.push({ kind, start: match.index, end: quoted.end, quoted });
    }
    match = pattern.exec(content);
  }
  return calls;
}

function findContainCalls(content: string): ContainCall[] {
  return [
    ...matchCalls(content, 'absent', ABSENCE_MATCHER),
    ...matchCalls(content, 'present', PRESENT_MATCHER),
  ];
}

function blankAbsenceSpans(content: string, needle: string, calls: readonly ContainCall[]): string {
  const matching = calls
    .filter((call) => call.kind === 'absent' && call.quoted.decoded === needle)
    .sort((a, b) => b.start - a.start);
  let next = content;
  for (const call of matching) {
    next = `${next.slice(0, call.start)}${' '.repeat(call.end - call.start)}${next.slice(call.end)}`;
  }
  return next;
}

function mentionsNeedle(content: string, quoted: Pick<QuotedString, 'decoded' | 'rawInner'>): boolean {
  return content.includes(quoted.decoded) || content.includes(quoted.rawInner);
}

function otherFileMentionsNeedle(
  file: string,
  content: string,
  quoted: Pick<QuotedString, 'decoded' | 'rawInner'>,
  callsCache: Map<string, ContainCall[]>,
): boolean {
  if (!mentionsNeedle(content, quoted)) return false;
  let calls = callsCache.get(file);
  if (!calls) {
    calls = findContainCalls(content);
    callsCache.set(file, calls);
  }
  return mentionsNeedle(blankAbsenceSpans(content, quoted.decoded, calls), quoted);
}

function collectLocalCandidates(file: string, content: string, callsCache: Map<string, ContainCall[]>): LocalCandidate[] {
  if (!content.includes('.not.to')) return [];
  const calls = findContainCalls(content);
  callsCache.set(file, calls);
  const presentNeedles = calls
    .filter((call) => call.kind === 'present')
    .map((call) => call.quoted.decoded);
  const seen = new Set<string>();
  const local: LocalCandidate[] = [];

  for (const call of calls) {
    if (call.kind !== 'absent') continue;
    const { decoded, rawInner } = call.quoted;
    if (!isInstructionalCopyNeedle(decoded, rawInner) || seen.has(decoded)) continue;
    if (presentNeedles.some((present) => longestCommonPrefixLength(present, decoded) >= SIBLING_PREFIX_LENGTH)) continue;
    if (mentionsNeedle(blankAbsenceSpans(content, decoded, calls), call.quoted)) continue;
    seen.add(decoded);
    const loc = indexToLoc(content, call.start);
    local.push({ file, line: loc.line, column: loc.column, quoted: call.quoted });
  }
  return local;
}

/** Enumerate tracked and unignored JS/TS files via `git ls-files` (skips `.ai/` worktrees and ignored files). */
export function listTrackedCodeFiles(root = repoRoot): string[] {
  const listed = gitSync(
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
    { cwd: root, maxBuffer: 16 << 20 },
  ).split('\0').filter(Boolean);
  return [...new Set(listed)]
    .filter((file) => SCANNED_CODE_FILE.test(file) && existsSync(join(root, file)))
    .sort();
}

/** Single-pass scan over an in-memory map of relative path -> file contents. */
export function scanVanishedCopyAbsenceCorpus(corpus: ReadonlyMap<string, string>): VanishedCopyAbsenceCandidate[] {
  const callsCache = new Map<string, ContainCall[]>();
  const localCandidates: LocalCandidate[] = [];
  for (const [file, content] of corpus) {
    if (!isTestFilePath(file)) continue;
    localCandidates.push(...collectLocalCandidates(file, content, callsCache));
  }
  if (localCandidates.length === 0) return [];

  const candidates: VanishedCopyAbsenceCandidate[] = [];
  for (const candidate of localCandidates) {
    let foundElsewhere = false;
    for (const [otherFile, otherContent] of corpus) {
      if (otherFile === candidate.file) continue;
      if (otherFileMentionsNeedle(otherFile, otherContent, candidate.quoted, callsCache)) {
        foundElsewhere = true;
        break;
      }
    }
    if (!foundElsewhere) {
      candidates.push({
        file: candidate.file,
        line: candidate.line,
        column: candidate.column,
        needle: candidate.quoted.decoded,
      });
    }
  }
  return candidates.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
}

/** Scan tracked code files under `root` for vanished-copy absence assertions. */
export function scanVanishedCopyAbsence(root = repoRoot, files?: readonly string[]): VanishedCopyAbsenceCandidate[] {
  const paths = files ? [...new Set(files)].filter((file) => SCANNED_CODE_FILE.test(file) && existsSync(join(root, file))).sort() : listTrackedCodeFiles(root);
  const corpus = new Map<string, string>();
  for (const file of paths) {
    corpus.set(file, readFileSync(join(root, file), 'utf8'));
  }
  return scanVanishedCopyAbsenceCorpus(corpus);
}

/** Format candidates as a concise advisory note for `npm run lint` (empty when none). */
export function formatVanishedCopyAbsenceAdvisory(candidates: readonly VanishedCopyAbsenceCandidate[]): string[] {
  if (candidates.length === 0) return [];
  return [
    `note: vanished-copy-absence (advisory, ${candidates.length} candidate${candidates.length === 1 ? '' : 's'}):`,
    ...candidates.map((c) => `  ${c.file}:${c.line} ${JSON.stringify(c.needle)}`),
  ];
}
