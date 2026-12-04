import { child, children, nameOf, stringOf, type AstRule, type EsNode } from './ast-rule.ts';
import { callee, member, walk } from './owner-rule.ts';

/**
 * `JSON.stringify` is not POSIX shell quoting: `$()` and backticks still expand inside double
 * quotes. Build POSIX shell words with `shellQuote` from `packages/cezar/src/core/shell-env.ts`
 * (`AGENTS.md`).
 */
const MESSAGE =
  'Build POSIX shell words with shellQuote from packages/cezar/src/core/shell-env.ts, never JSON.stringify: $() and backticks still expand inside double quotes (AGENTS.md).';

const SHELL_EXEC = /^(?:exec|execSync)$/;
const ARG_EXEC = /^(?:execFile|execFileSync|spawn|spawnSync)$/;
const POSIX_SHELL = /^(?:\/bin\/|\/usr\/bin\/)?(?:sh|bash|zsh|dash)$/;

function isJsonStringify(node: EsNode): boolean {
  if (node.type !== 'CallExpression') return false;
  const fn = child(node, 'callee');
  return fn?.type === 'MemberExpression' && nameOf(child(fn, 'object')) === 'JSON' && member(fn) === 'stringify';
}

function findJsonStringify(node: EsNode | undefined): EsNode | undefined {
  if (!node) return undefined;
  let found: EsNode | undefined;
  walk(node, (part) => {
    if (!found && isJsonStringify(part)) found = part;
  });
  return found;
}

function shellCommandArg(node: EsNode): EsNode | undefined {
  const fn = callee(node) ?? '';
  const args = children(node, 'arguments');
  if (SHELL_EXEC.test(fn)) return args[0];
  if (!ARG_EXEC.test(fn)) return undefined;
  const cmd = stringOf(args[0]);
  const argv = args[1];
  if (!cmd || !POSIX_SHELL.test(cmd) || argv?.type !== 'ArrayExpression') return undefined;
  const elements = children(argv, 'elements');
  const flagIndex = elements.findIndex((el) => stringOf(el) === '-c');
  return flagIndex >= 0 ? elements[flagIndex + 1] : undefined;
}

export const noJsonStringifyShell: AstRule = {
  name: 'no-json-stringify-shell',
  description: 'Forbid JSON.stringify inside shell command expressions; use shellQuote (AGENTS.md)',
  applies: (file) =>
    file.startsWith('packages/') && /\.(?:ts|tsx|mjs|cjs)$/.test(file) && !/\.(?:test|testkit|e2e)\./.test(file),
  create: (report) => ({
    CallExpression(node) {
      const target = findJsonStringify(shellCommandArg(node));
      if (target) report(target, MESSAGE);
    },
  }),
};
