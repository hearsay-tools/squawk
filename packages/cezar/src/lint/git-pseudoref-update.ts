import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitSync } from '../git-command.ts';
import { child, children, nameOf, type EsNode } from './ast-rule.ts';
import { nodeLine, propertyName, unwrap } from './ast-syntax.ts';
import { scanSource, staticNodeText } from './ast-tree.ts';
import { findLexicalDeclarator } from './owner-rule.ts';
import { stripShellComment } from './script-gh-pr-view.ts';
import { repoRoot } from './source-rule.ts';

const SCAN_ROOTS = ['packages', 'plugins', 'scripts', '.github/scripts', '.ai/scripts'] as const;
const SCAN_SCOPE = /^(?:packages|plugins|scripts|\.github\/scripts|\.ai\/scripts)\//;
const JS_EXT = /\.[cm]?[jt]sx?$/;
const SH_EXT = /\.sh$/;
const SKIPPED_FILE = /(?:^packages\/cezar\/src\/lint\/git-pseudoref-update(?:\.test)?\.ts$|(?:^|\/)(?:fixtures|__fixtures__)\/)/;

const PSEUDOREFS = new Set(['FETCH_HEAD', 'MERGE_HEAD']);
const STDIN_PSEUDOREF_RE = /(?:^|[\r\n\0])\s*(?:update|create|delete|verify|symref-update|symref-create|symref-delete|symref-verify)\s+(?:FETCH_HEAD|MERGE_HEAD)(?=\s|\0|$)/;
const SHELL_STDIN_PSEUDOREF_RE = /\b(?:update|create|delete|verify|symref-update|symref-create|symref-delete|symref-verify)\s+['"]?(?:FETCH_HEAD|MERGE_HEAD)['"]?(?=\s|\\[rn0]|['"]|$)/;
const SHELL_PIPELINE_RE = /&&|\|\||[;\n`]|(?:\$\()/;
const SHELL_EXEC_RE = /^(?:exec|execSync)$/;
const CHILD_PROCESS_RE = /^(?:child_process|childProcess|cp)$/;
const ARG_EXEC_RE = /^(?:execFile|execFileSync|spawn|spawnSync)$/;
const SHELL_BIN_RE = /^(?:\/bin\/|\/usr\/bin\/)?(?:sh|bash|zsh|dash)$/;
const SHELL_C_FLAG_RE = /^-[a-zA-Z]*c[a-zA-Z]*$/;

export const GIT_PSEUDOREF_UPDATE_MESSAGE =
  'Do not pass pseudorefs (FETCH_HEAD, MERGE_HEAD) to `git update-ref`: Git 2.46+ (CI Git 2.56.1) refuses `update-ref` on pseudorefs even when host Git 2.43 accepts it. Use `git fetch --no-write-fetch-head` or read/write `.git/FETCH_HEAD` and `.git/MERGE_HEAD` as files (hearsay-tools/squawk#5714).';

export interface GitPseudorefUpdateFinding {
  line: number;
  message: string;
}

function resolveNode(node: EsNode | undefined, depth = 0): EsNode | undefined {
  const target = unwrap(node);
  if (!target || target.type !== 'Identifier' || depth > 3) return target;
  const name = nameOf(target);
  const decl = name ? findLexicalDeclarator(target, name) : undefined;
  if (!decl || nameOf(child(decl, 'id')) !== name) return target;
  return resolveNode(child(decl, 'init'), depth + 1) ?? target;
}

function resolveExactText(node: EsNode | undefined): string | undefined {
  return staticNodeText(resolveNode(node));
}

function collectTemplateText(node: EsNode, depth: number): string | undefined {
  const parts: string[] = [];
  const quasis = children(node, 'quasis');
  const expressions = children(node, 'expressions');
  for (let i = 0; i < quasis.length; i += 1) {
    const cooked = (quasis[i]?.value as { cooked?: unknown } | undefined)?.cooked;
    if (typeof cooked === 'string') parts.push(cooked);
    if (i < expressions.length) parts.push(extractLooseText(expressions[i], depth + 1) ?? ' ');
  }
  return parts.join('');
}

function extractLooseText(node: EsNode | undefined, depth = 0): string | undefined {
  if (depth > 4) return undefined;
  const target = resolveNode(node, depth);
  if (!target) return undefined;
  const exact = staticNodeText(target);
  if (exact !== undefined) return exact;
  if (target.type === 'TemplateLiteral') return collectTemplateText(target, depth);
  if (target.type === 'BinaryExpression' && target.operator === '+') {
    const left = extractLooseText(child(target, 'left'), depth + 1) ?? ' ';
    const right = extractLooseText(child(target, 'right'), depth + 1) ?? ' ';
    return `${left}${right}`;
  }
  return undefined;
}

function hasPseudorefInArgList(nodes: readonly EsNode[]): boolean {
  const idx = nodes.findIndex((node) => resolveExactText(node) === 'update-ref');
  if (idx < 0) return false;
  for (let i = idx + 1; i < nodes.length; i += 1) {
    const text = resolveExactText(nodes[i]);
    if (text !== undefined && PSEUDOREFS.has(text)) return true;
  }
  return false;
}

function hasUpdateRefStdinFlag(nodes: readonly EsNode[]): boolean {
  const idx = nodes.findIndex((node) => resolveExactText(node) === 'update-ref');
  if (idx < 0) return false;
  for (let i = idx + 1; i < nodes.length; i += 1) {
    if (resolveExactText(nodes[i]) === '--stdin') return true;
  }
  return false;
}

function callUsesUpdateRefStdin(args: readonly EsNode[]): boolean {
  if (hasUpdateRefStdinFlag(args)) return true;
  return args.some((arg) => {
    const resolved = resolveNode(arg);
    return resolved?.type === 'ArrayExpression' && hasUpdateRefStdinFlag(children(resolved, 'elements'));
  });
}

function argHasStdinPseudoref(arg: EsNode): boolean {
  const text = extractLooseText(arg);
  if (text && STDIN_PSEUDOREF_RE.test(text)) return true;
  const resolved = resolveNode(arg);
  if (resolved?.type !== 'ObjectExpression') return false;
  return children(resolved, 'properties').some((prop) => {
    if (prop.type !== 'Property' || propertyName(child(prop, 'key')) !== 'input') return false;
    const valueText = extractLooseText(child(prop, 'value'));
    return Boolean(valueText && STDIN_PSEUDOREF_RE.test(valueText));
  });
}

function shellCommandFromCall(node: EsNode): EsNode | undefined {
  const calleeNode = unwrap(child(node, 'callee'));
  const args = children(node, 'arguments');
  if (!calleeNode || args.length === 0) return undefined;
  const fnName = calleeNode.type === 'Identifier'
    ? nameOf(calleeNode)
    : calleeNode.type === 'MemberExpression' && CHILD_PROCESS_RE.test(nameOf(unwrap(child(calleeNode, 'object'))) ?? '')
      ? propertyName(calleeNode)
      : undefined;
  if (!fnName) return undefined;
  if (SHELL_EXEC_RE.test(fnName)) return args[0];
  if (!ARG_EXEC_RE.test(fnName)) return undefined;
  const bin = resolveExactText(args[0]);
  const argvNode = resolveNode(args[1]);
  if (!bin || !SHELL_BIN_RE.test(bin) || argvNode?.type !== 'ArrayExpression') return undefined;
  const elements = children(argvNode, 'elements');
  const cIdx = elements.findIndex((el) => SHELL_C_FLAG_RE.test(resolveExactText(el) ?? ''));
  return cIdx >= 0 ? elements[cIdx + 1] : undefined;
}

function unquoteToken(token: string): string {
  return token.replace(/^['"]+|['"]+$/g, '');
}

function segmentHasUpdateRef(words: readonly string[]): { idx: number; stdin: boolean } {
  const idx = words.indexOf('update-ref');
  if (idx < 0) return { idx: -1, stdin: false };
  return { idx, stdin: words.slice(idx + 1).includes('--stdin') };
}

function shellHasPseudorefUpdate(text: string): boolean {
  for (const pipeline of text.split(SHELL_PIPELINE_RE)) {
    let pipelineUsesStdin = false;
    for (const segment of pipeline.split('|')) {
      const words = segment.trim().split(/\s+/).filter(Boolean).map(unquoteToken);
      const { idx, stdin } = segmentHasUpdateRef(words);
      if (idx < 0) continue;
      if (words.slice(idx + 1).some((word) => PSEUDOREFS.has(word))) return true;
      if (stdin) pipelineUsesStdin = true;
    }
    if (pipelineUsesStdin && SHELL_STDIN_PSEUDOREF_RE.test(pipeline)) return true;
  }
  return false;
}

function maybeMentionsTarget(source: string): boolean {
  return source.includes('update-ref') && (source.includes('FETCH_HEAD') || source.includes('MERGE_HEAD'));
}

function scanJs(file: string, source: string): GitPseudorefUpdateFinding[] {
  if (!maybeMentionsTarget(source)) return [];
  const lines = new Set<number>();
  try {
    scanSource(file, source, () => ({
      ArrayExpression(node) {
        if (hasPseudorefInArgList(children(node, 'elements'))) lines.add(nodeLine(node));
      },
      CallExpression(node) {
        const args = children(node, 'arguments');
        if (hasPseudorefInArgList(args)) lines.add(nodeLine(node));
        if (callUsesUpdateRefStdin(args) && args.some(argHasStdinPseudoref)) lines.add(nodeLine(node));
        const shellArg = shellCommandFromCall(node);
        const shellText = shellArg ? extractLooseText(shellArg) : undefined;
        if (shellText && shellHasPseudorefUpdate(shellText)) lines.add(nodeLine(node));
      },
    }));
  } catch (error) {
    return [{ line: 1, message: `failed to parse file: ${error instanceof Error ? error.message : String(error)}` }];
  }
  return [...lines].sort((a, b) => a - b).map((line) => ({ line, message: GIT_PSEUDOREF_UPDATE_MESSAGE }));
}

function scanShell(source: string): GitPseudorefUpdateFinding[] {
  if (!maybeMentionsTarget(source)) return [];
  const findings: GitPseudorefUpdateFinding[] = [];
  const rawLines = source.split('\n');
  for (let i = 0; i < rawLines.length; i += 1) {
    const startLine = i + 1;
    let combined = stripShellComment(rawLines[i]!).replace(/\r$/, '');
    while (combined.endsWith('\\') && i + 1 < rawLines.length) {
      i += 1;
      combined = `${combined.slice(0, -1)} ${stripShellComment(rawLines[i]!).replace(/\r$/, '')}`;
    }
    if (combined.includes('update-ref') && shellHasPseudorefUpdate(combined)) {
      findings.push({ line: startLine, message: GIT_PSEUDOREF_UPDATE_MESSAGE });
    }
  }
  return findings;
}

/** Scan one JS/TS or shell file for `git update-ref` targeting pseudorefs (`FETCH_HEAD`, `MERGE_HEAD`). */
export function scanGitPseudorefUpdate(file: string, source: string): GitPseudorefUpdateFinding[] {
  if (JS_EXT.test(file)) return scanJs(file, source);
  if (SH_EXT.test(file)) return scanShell(source);
  return [];
}

/** Repository lint check forbidding `git update-ref` on pseudorefs (`FETCH_HEAD`, `MERGE_HEAD`). */
export function gitPseudorefUpdateProblems(root = repoRoot, files?: string[]): string[] {
  const listed = files ?? gitSync(
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...SCAN_ROOTS],
    { cwd: root, maxBuffer: 16 << 20 },
  ).split('\0').filter(Boolean);
  return [...new Set(listed)]
    .filter((file) => SCAN_SCOPE.test(file) && (JS_EXT.test(file) || SH_EXT.test(file)) && !SKIPPED_FILE.test(file) && existsSync(join(root, file)))
    .flatMap((file) => {
      const source = readFileSync(join(root, file), 'utf8');
      return scanGitPseudorefUpdate(file, source).map((finding) => `${file}:${finding.line}:0 git-pseudoref-update: ${finding.message}`);
    });
}
