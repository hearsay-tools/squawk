import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitSync } from '../git-command.ts';
import { child, children, nameOf, stringOf, type EsNode } from './ast-rule.ts';
import { literal, nodeLine, propertyName, unwrap } from './ast-syntax.ts';
import { scanSource } from './ast-tree.ts';
import { callee, findLexicalDeclarator, member } from './owner-rule.ts';
import { repoRoot } from './source-rule.ts';

const SCRIPT_ROOTS = ['scripts', '.github/scripts', '.ai/scripts'] as const;
const SCRIPT_SCOPE = /^(?:scripts|\.github\/scripts|\.ai\/scripts)\//;
const SCRIPT_EXT = /\.(?:[cm]?[jt]sx?|sh|ps1)$/;
const JS_EXT = /\.[cm]?[jt]sx?$/;
const SKIPPED_SCRIPT = /(?:\.(?:test|spec|testkit)\.|(?:^|\/)(?:fixtures|__fixtures__)\/)/;

const SHELL_EXEC = /^(?:exec|execSync)$/;
const CHILD_PROCESS_OBJ = /^(?:child_process|childProcess|cp)$/;
const ARG_EXEC = /^(?:execFile|execFileSync|spawn|spawnSync)$/;
const POSIX_SHELL = /^(?:\/bin\/|\/usr\/bin\/)?(?:sh|bash|zsh|dash)$/;
const SHELL_C_FLAG = /^-[a-zA-Z]*c[a-zA-Z]*$/;

const VALUE_FLAGS = new Set(['-R', '--repo', '--json', '-q', '--jq', '-t', '--template']);
const PR_NUMBER = /^\d+$/;
const PR_URL = /^https?:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+(?:[/?#].*)?$/;
const BRANCH_NAME = /(?:^|[_-])(?:branch|head|ref|local)(?:s|name|ref|refname|target)?$|branch|headref|push(?:ed)?(?:branch|ref)|localbranch|remotebranch|currentbranch|branchname|gitref/i;

export const SCRIPT_GH_PR_VIEW_MESSAGE =
  'Do not run bare `gh pr view` or `gh pr view <branch>` in repository scripts; use readOpenPullRequest from scripts/branch-pr.mjs or pass an explicit PR number/URL (hearsay-tools/squawk#5235).';

export interface ScriptGhPrViewFinding {
  line: number;
  message: string;
}

const isSafePrLiteral = (text: string): boolean => PR_NUMBER.test(text) || PR_URL.test(text);
const isBranchName = (name: string): boolean => BRANCH_NAME.test(name);

function resolveLexical(node: EsNode | undefined): EsNode | undefined {
  const target = unwrap(node);
  if (!target || target.type !== 'Identifier') return target;
  const name = nameOf(target);
  const decl = name ? findLexicalDeclarator(target, name) : undefined;
  if (!decl || nameOf(child(decl, 'id')) !== name) return target;
  return unwrap(child(decl, 'init')) ?? target;
}

function unwrapCallWrapper(node: EsNode): EsNode | undefined {
  if (node.type !== 'CallExpression') return undefined;
  const fn = unwrap(child(node, 'callee'));
  const args = children(node, 'arguments');
  if (args.length === 1 && (nameOf(fn) === 'String' || nameOf(fn) === 'Number')) return unwrap(args[0]);
  if (args.length === 0 && fn?.type === 'MemberExpression' && propertyName(fn) === 'toString') {
    return unwrap(child(fn, 'object'));
  }
  return undefined;
}

function unwrapSingleTemplate(node: EsNode): EsNode | undefined {
  if (node.type !== 'TemplateLiteral') return undefined;
  const expressions = children(node, 'expressions');
  if (expressions.length !== 1) return undefined;
  const quasis = children(node, 'quasis');
  const cooked = (part: EsNode | undefined): string => (part?.value as { cooked?: string } | undefined)?.cooked ?? '';
  const prefix = cooked(quasis[0]);
  return (prefix === '' || prefix === '#') && cooked(quasis[1]) === '' ? unwrap(expressions[0]) : undefined;
}

function unwrapStringWrapper(node: EsNode | undefined): EsNode | undefined {
  let current = unwrap(node);
  while (current) {
    const next = unwrapCallWrapper(current) ?? unwrapSingleTemplate(current);
    if (!next) return current;
    current = next;
  }
  return undefined;
}

function isBranchExpression(node: EsNode | undefined, depth = 0): boolean {
  if (depth > 4) return false;
  const current = unwrapStringWrapper(node);
  if (!current) return false;
  if (current.type === 'Identifier') {
    const name = nameOf(current) ?? '';
    if (isBranchName(name)) return true;
    const resolved = resolveLexical(current);
    return resolved !== undefined && resolved !== current && isBranchExpression(resolved, depth + 1);
  }
  if (current.type === 'MemberExpression') return isBranchName(propertyName(current) ?? '');
  if (current.type === 'CallExpression') return isBranchName(propertyName(child(current, 'callee')) ?? '');
  if (current.type === 'TemplateLiteral') return children(current, 'expressions').some((expr) => isBranchExpression(expr, depth + 1));
  if (current.type === 'BinaryExpression') {
    return isBranchExpression(child(current, 'left'), depth + 1) || isBranchExpression(child(current, 'right'), depth + 1);
  }
  return false;
}

function isForbiddenArgNode(node: EsNode | undefined, depth = 0): boolean {
  if (depth > 4) return false;
  const current = unwrapStringWrapper(node);
  if (!current) return true;
  if (current.type === 'Literal') {
    if (typeof current.value === 'number') return false;
    return typeof current.value === 'string' ? !isSafePrLiteral(current.value) : true;
  }
  const text = stringOf(current);
  if (text !== undefined) return !isSafePrLiteral(text);
  if (current.type === 'Identifier') {
    if (isBranchName(nameOf(current) ?? '')) return true;
    const resolved = resolveLexical(current);
    return resolved !== undefined && resolved !== current && isForbiddenArgNode(resolved, depth + 1);
  }
  return isBranchExpression(current, depth + 1);
}

function prViewArgStart(nodes: readonly EsNode[]): number {
  if (literal(nodes[0]) === 'pr' && literal(nodes[1]) === 'view') return 2;
  if (literal(nodes[0]) === 'gh' && literal(nodes[1]) === 'pr' && literal(nodes[2]) === 'view') return 3;
  return -1;
}

function hasForbiddenArgv(nodes: readonly EsNode[], start: number): boolean {
  let hasSpread = false;
  for (let i = start; i < nodes.length; i += 1) {
    const item = nodes[i]!;
    if (item.type === 'SpreadElement') {
      hasSpread = true;
      continue;
    }
    const text = literal(item);
    if (text === '--') return isForbiddenArgNode(nodes[i + 1]);
    if (text?.startsWith('-')) {
      if (VALUE_FLAGS.has(text)) i += 1;
      continue;
    }
    return isForbiddenArgNode(item);
  }
  return !hasSpread;
}

function isShellExecCall(node: EsNode): boolean {
  const fnNode = unwrap(child(node, 'callee'));
  if (!fnNode) return false;
  if (fnNode.type === 'Identifier') return SHELL_EXEC.test(nameOf(fnNode) ?? '');
  if (fnNode.type === 'MemberExpression') {
    const obj = nameOf(unwrap(child(fnNode, 'object'))) ?? '';
    return CHILD_PROCESS_OBJ.test(obj) && SHELL_EXEC.test(member(fnNode) ?? '');
  }
  return false;
}

function hasShellTrueOption(node: EsNode | undefined): boolean {
  const options = unwrap(node);
  if (options?.type !== 'ObjectExpression') return false;
  return children(options, 'properties').some((prop) => {
    if (prop.type !== 'Property') return false;
    const key = propertyName(child(prop, 'key'));
    const value = unwrap(child(prop, 'value'));
    return key === 'shell' && value?.type === 'Literal' && value.value === true;
  });
}

function shellCommandArg(node: EsNode): EsNode | undefined {
  const args = children(node, 'arguments');
  if (isShellExecCall(node)) return resolveLexical(args[0]);
  const fn = callee(node) ?? '';
  if (!ARG_EXEC.test(fn)) return undefined;
  const cmd = stringOf(resolveLexical(args[0]));
  const argv = resolveLexical(args[1]);
  if (cmd && POSIX_SHELL.test(cmd) && argv?.type === 'ArrayExpression') {
    const elements = children(argv, 'elements');
    const flagIndex = elements.findIndex((el) => SHELL_C_FLAG.test(stringOf(el) ?? ''));
    if (flagIndex >= 0) return resolveLexical(elements[flagIndex + 1]);
  }
  if (hasShellTrueOption(args[1]) || hasShellTrueOption(args[2])) return resolveLexical(args[0]);
  return undefined;
}

function exprToShellText(node: EsNode | undefined, depth = 0): string | undefined {
  if (!node || depth > 6) return undefined;
  const current = unwrap(node);
  if (!current) return undefined;
  const staticText = stringOf(current);
  if (staticText !== undefined) return staticText;
  if (current.type === 'TemplateLiteral') {
    const quasis = children(current, 'quasis');
    const expressions = children(current, 'expressions');
    let out = '';
    for (let i = 0; i < quasis.length; i += 1) {
      out += (quasis[i]?.value as { cooked?: string; raw?: string } | undefined)?.cooked ?? '';
      if (i < expressions.length) out += isBranchExpression(expressions[i]) ? '$branch' : '$pr';
    }
    return out;
  }
  if (current.type === 'BinaryExpression' && current.operator === '+') {
    const left = exprToShellText(child(current, 'left'), depth + 1) ?? (isBranchExpression(child(current, 'left')) ? '$branch' : '$pr');
    const right = exprToShellText(child(current, 'right'), depth + 1) ?? (isBranchExpression(child(current, 'right')) ? '$branch' : '$pr');
    return `${left}${right}`;
  }
  return undefined;
}

export function stripShellComment(line: string): string {
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (escaped) { escaped = false; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]!))) return line.slice(0, i);
  }
  return line;
}

function tokenizeShell(segment: string): string[] {
  const words: string[] = [];
  let current = '';
  let inWord = false;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]!;
    if (escaped) { current += ch; inWord = true; escaped = false; continue; }
    if (ch === '\\' && quote !== "'") { escaped = true; inWord = true; continue; }
    if (quote) { if (ch === quote) quote = null; else current += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; inWord = true; continue; }
    if (/\s/.test(ch)) {
      if (inWord) { words.push(current); current = ''; inWord = false; }
      continue;
    }
    current += ch;
    inWord = true;
  }
  if (inWord) words.push(current);
  return words;
}

function isForbiddenShellTarget(token: string | undefined): boolean {
  if (!token) return true;
  if (isSafePrLiteral(token)) return false;
  if (/^https?:\/\/\S+\/pull\/\S+$/.test(token)) return false;
  const variable = /^\$(?:\{([^}]+)\}|([A-Za-z_]\w*|\d+))$/.exec(token);
  if (variable) {
    const raw = variable[1] ?? variable[2] ?? '';
    if (/^\d+$/.test(raw)) return false;
    const base = /^([A-Za-z_]\w*)/.exec(raw)?.[1] ?? raw;
    return isBranchName(base);
  }
  return true;
}

function hasForbiddenShellCommand(text: string): boolean {
  for (const segment of text.split(/&&|\|\||[;|\n`]|(?:\$\()/)) {
    const words = tokenizeShell(segment);
    for (let i = 0; i + 2 < words.length; i += 1) {
      if (!/(?:^|\/)gh$/.test(words[i]!) || words[i + 1] !== 'pr' || words[i + 2] !== 'view') continue;
      let target: string | undefined;
      for (let j = i + 3; j < words.length; j += 1) {
        const word = words[j]!;
        if (word === '--') { target = words[j + 1]; break; }
        if (word.startsWith('-')) {
          if (VALUE_FLAGS.has(word)) j += 1;
          continue;
        }
        target = word;
        break;
      }
      if (isForbiddenShellTarget(target)) return true;
    }
  }
  return false;
}

function scanJsScript(file: string, source: string): ScriptGhPrViewFinding[] {
  const lines = new Set<number>();
  try {
    scanSource(file, source, () => ({
      ArrayExpression(node) {
        const elements = children(node, 'elements');
        const start = prViewArgStart(elements);
        if (start >= 0 && hasForbiddenArgv(elements, start)) lines.add(nodeLine(node));
      },
      CallExpression(node) {
        const args = children(node, 'arguments');
        const start = prViewArgStart(args);
        if (start >= 0 && hasForbiddenArgv(args, start)) lines.add(nodeLine(node));
        const shellArg = shellCommandArg(node);
        const shellText = shellArg ? exprToShellText(shellArg) : undefined;
        if (shellText && hasForbiddenShellCommand(shellText)) lines.add(nodeLine(node));
      },
    }));
  } catch (error) {
    return [{ line: 1, message: `failed to parse script: ${error instanceof Error ? error.message : String(error)}` }];
  }
  return [...lines].sort((a, b) => a - b).map((line) => ({ line, message: SCRIPT_GH_PR_VIEW_MESSAGE }));
}

function scanShellScript(source: string): ScriptGhPrViewFinding[] {
  const findings: ScriptGhPrViewFinding[] = [];
  const rawLines = source.split('\n');
  for (let i = 0; i < rawLines.length; i += 1) {
    const startLine = i + 1;
    let clean = stripShellComment(rawLines[i]!).replace(/\r$/, '');
    while (clean.endsWith('\\') && i + 1 < rawLines.length) {
      i += 1;
      clean = `${clean.slice(0, -1)} ${stripShellComment(rawLines[i]!).replace(/\r$/, '')}`;
    }
    if (clean.includes('gh') && hasForbiddenShellCommand(clean)) {
      findings.push({ line: startLine, message: SCRIPT_GH_PR_VIEW_MESSAGE });
    }
  }
  return findings;
}

/** Scan one repository script file for bare `gh pr view` or `gh pr view <branch>` lookups. */
export function scanScriptGhPrView(file: string, source: string): ScriptGhPrViewFinding[] {
  if (!SCRIPT_EXT.test(file)) return [];
  return JS_EXT.test(file) ? scanJsScript(file, source) : scanShellScript(source);
}

/** Repository lint check forbidding bare or branch-named `gh pr view` in scripts/, .github/scripts/, and .ai/scripts/. */
export function scriptGhPrViewProblems(root = repoRoot, files?: string[]): string[] {
  const listed = files ?? gitSync(
    ['ls-files', '--cached', '--others', '--exclude-standard', '-z', '--', ...SCRIPT_ROOTS],
    { cwd: root, maxBuffer: 16 << 20 },
  ).split('\0').filter(Boolean);
  return [...new Set(listed)]
    .filter((file) => SCRIPT_SCOPE.test(file) && SCRIPT_EXT.test(file) && !SKIPPED_SCRIPT.test(file) && existsSync(join(root, file)))
    .flatMap((file) => {
      const source = readFileSync(join(root, file), 'utf8');
      return scanScriptGhPrView(file, source).map((finding) => `${file}:${finding.line}:0 script-gh-pr-view: ${finding.message}`);
    });
}
