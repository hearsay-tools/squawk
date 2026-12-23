import { child, children, type AstRule, type EsNode } from './ast-rule.ts';
import { literal, propertyName, unwrap } from './ast-syntax.ts';

/**
 * A `gh` command that names no repository lets `gh` select one. In a fork with an `upstream` remote
 * it selects the upstream, so the cockpit showed another project (hearsay-tools/squawk#5728).
 *
 * Static scope: production files under `features/github/`. The rule reads argument lists written as
 * an array: `[…, '<verb>', …]` after `pr`, `issue`, `repo` or a computed command word, and
 * `['search', …]`. Each must hold `--repo` or `-R`; the rule does not check that this word is an option
 * and not the value of another one. After `pr` or `issue`, a verb that acts on one item also takes, as
 * its first argument, a URL or a value whose name ends in `url`. `repo` takes the repository itself
 * there. The rule reports the `{owner}` and `{repo}` placeholders of `gh api` too.
 * It does not check the variables of a GraphQL query, or a list built in steps.
 */

const SCOPE = 'packages/cezar/src/features/github/';
const TEST_FILE = /\.(?:test|testkit)\.ts$/;
const COMMANDS = new Set(['pr', 'issue', 'repo', 'run', 'workflow', 'release', 'label']);
const VERBS = new Set(['view', 'list', 'create', 'ready', 'merge', 'checks', 'edit', 'close', 'reopen', 'comment', 'review', 'diff', 'status', 'update-branch', 'rerun', 'cancel', 'watch', 'run', 'delete', 'lock', 'unlock', 'pin', 'unpin', 'transfer', 'develop', 'revert', 'sync', 'set-default']);
/** Commands whose items a URL can name, with the repository. */
const ITEM_COMMANDS = new Set(['pr', 'issue']);
/** Verbs whose first argument is no pull request or issue. */
const VERBS_WITHOUT_ITEM = new Set(['create', 'list', 'status']);
/** One argument without a space: an endpoint or a field, not the text of a comment. */
const PLACEHOLDER = /^\S*\{(?:owner|repo)\}\S*$/;
const REPOSITORY_OPTION = /^(?:--repo(?:=|$)|-R)/;

export const GH_COMMAND_REPOSITORY_MESSAGE =
  'Name the repository: --repo ghRepository(ref), or repos/${owner}/${repo} for gh api. Without it, gh reads the upstream of a fork (hearsay-tools/squawk#5728).';

/** The index after `<command> <verb>` or `search`, or -1 when the list is no such command. */
function argumentStart(items: readonly EsNode[]): number {
  if (literal(items[0]) === 'search') return 1;
  const verb = items.findIndex((item, index) => {
    if (index === 0 || !VERBS.has(literal(item) ?? '')) return false;
    const command = items[index - 1]!;
    const word = literal(command);
    return word === undefined ? command.type !== 'SpreadElement' : COMMANDS.has(word);
  });
  return verb < 0 ? -1 : verb + 1;
}

/** The text of a string or template, with each computed part as `*`. */
function textOf(node: EsNode): string {
  if (node.type !== 'TemplateLiteral') return literal(node) ?? '';
  return children(node, 'quasis').map((part) => (part.value as { cooked?: string }).cooked ?? '').join('*');
}

function namesUrl(node: EsNode): boolean {
  if (literal(node)?.startsWith('https://')) return true;
  const value = unwrap(node);
  const named = value?.type === 'CallExpression' ? child(value, 'callee') : value;
  return named !== undefined && named.type !== 'Literal' && /url$/i.test(propertyName(named) ?? '');
}

function namesRepository(items: readonly EsNode[], start: number): boolean {
  const rest = items.slice(start);
  if (rest.some((item) => REPOSITORY_OPTION.test(textOf(item)))) return true;
  const target = rest[0];
  if (target === undefined || target.type === 'SpreadElement') return false;
  const command = literal(items[start - 2]);
  if (command === 'repo') return !literal(target)?.startsWith('-');
  const verb = literal(items[start - 1]) ?? '';
  return verb !== 'search' && ITEM_COMMANDS.has(command ?? '') && !VERBS_WITHOUT_ITEM.has(verb) && namesUrl(target);
}

export const ghCommandRepository: AstRule = {
  name: 'gh-command-repository',
  description: 'A gh command in features/github names its repository (hearsay-tools/squawk#5728).',
  applies: (file) => file.startsWith(SCOPE) && !TEST_FILE.test(file),
  create(report) {
    return {
      ArrayExpression(node) {
        const items = children(node, 'elements');
        const start = argumentStart(items);
        if (start > 0 && !namesRepository(items, start)) report(node, GH_COMMAND_REPOSITORY_MESSAGE);
      },
      Literal(node) {
        if (typeof node.value === 'string' && PLACEHOLDER.test(node.value)) report(node, GH_COMMAND_REPOSITORY_MESSAGE);
      },
      TemplateLiteral(node) {
        if (PLACEHOLDER.test(textOf(node))) report(node, GH_COMMAND_REPOSITORY_MESSAGE);
      },
    };
  },
};
