import { child, children, nameOf, stringOf, type AstRule, type EsNode } from './ast-rule.ts';
import { callee, member, walk } from './owner-rule.ts';

/**
 * `JSON.stringify` is not POSIX shell quoting: `$()` and backticks still expand inside double
 * quotes. Build POSIX shell words with `shellQuote` from `packages/cezar/src/core/shell-env.ts`.
 */
const MESSAGE =
  'Build POSIX shell words with shellQuote from packages/cezar/src/core/shell-env.ts, never JSON.stringify: $() and backticks still expand inside double quotes (hearsay-tools/squawk#4917).';

const SHELL_EXEC = /^(?:exec|execSync)$/;
const CHILD_PROCESS_OBJ = /^(?:child_process|childProcess|cp)$/;
const ARG_EXEC = /^(?:execFile|execFileSync|spawn|spawnSync)$/;
const POSIX_SHELL = /^(?:\/bin\/|\/usr\/bin\/)?(?:sh|bash|zsh|dash)$/;
const SHELL_C_FLAG = /^-[a-zA-Z]*c[a-zA-Z]*$/;

function isJsonStringify(node: EsNode): boolean {
  if (node.type !== 'CallExpression') return false;
  const fn = child(node, 'callee');
  return fn?.type === 'MemberExpression' && nameOf(child(fn, 'object')) === 'JSON' && member(fn) === 'stringify';
}

function insideShellQuote(part: EsNode, root: EsNode): boolean {
  for (let at = part.parent; at; at = at.parent) {
    if (at.type === 'CallExpression' && callee(at) === 'shellQuote') return true;
    if (at === root) break;
  }
  return false;
}

function findJsonStringify(node: EsNode | undefined): EsNode | undefined {
  if (!node) return undefined;
  let found: EsNode | undefined;
  walk(node, (part) => {
    if (!found && isJsonStringify(part) && !insideShellQuote(part, node)) found = part;
  });
  return found;
}

function resolveBinding(node: EsNode | undefined, bindings: ReadonlyMap<string, EsNode>): EsNode | undefined {
  if (!node || node.type !== 'Identifier') return node;
  return bindings.get(nameOf(node) ?? '') ?? node;
}

function isShellExecCall(node: EsNode): boolean {
  const fnNode = child(node, 'callee');
  if (!fnNode) return false;
  if (fnNode.type === 'Identifier') return SHELL_EXEC.test(nameOf(fnNode) ?? '');
  if (fnNode.type === 'MemberExpression') {
    const obj = nameOf(child(fnNode, 'object')) ?? '';
    return CHILD_PROCESS_OBJ.test(obj) && SHELL_EXEC.test(member(fnNode) ?? '');
  }
  return false;
}

function shellCommandArg(node: EsNode, bindings: ReadonlyMap<string, EsNode>): EsNode | undefined {
  const args = children(node, 'arguments');
  if (isShellExecCall(node)) return resolveBinding(args[0], bindings);
  const fn = callee(node) ?? '';
  if (!ARG_EXEC.test(fn)) return undefined;
  const cmd = stringOf(resolveBinding(args[0], bindings));
  const argv = args[1];
  if (!cmd || !POSIX_SHELL.test(cmd) || argv?.type !== 'ArrayExpression') return undefined;
  const elements = children(argv, 'elements');
  const flagIndex = elements.findIndex((el) => SHELL_C_FLAG.test(stringOf(el) ?? ''));
  return flagIndex >= 0 ? resolveBinding(elements[flagIndex + 1], bindings) : undefined;
}

export const noJsonStringifyShell: AstRule = {
  name: 'no-json-stringify-shell',
  description: 'Forbid JSON.stringify inside shell command expressions; use shellQuote',
  applies: (file) =>
    file.startsWith('packages/') && /\.(?:ts|tsx|mjs|cjs)$/.test(file) && !/\.(?:test|testkit|e2e)\./.test(file),
  create: (report) => {
    const bindings = new Map<string, EsNode>();
    return {
      VariableDeclarator(node) {
        const id = nameOf(child(node, 'id'));
        const init = child(node, 'init');
        if (id && init) bindings.set(id, init);
      },
      CallExpression(node) {
        const target = findJsonStringify(shellCommandArg(node, bindings));
        if (target) report(target, MESSAGE);
      },
    };
  },
};
