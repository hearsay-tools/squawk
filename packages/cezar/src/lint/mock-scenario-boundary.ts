import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import type { Node } from '@babel/types';
import { bundledRunnerIds } from '../plugin/bundled-runners.ts';
import { child, stringOf, type AstRule, type EsNode } from './ast-rule.ts';
import { literalText, unwrapped } from './runner-id-branch.ts';
import { repoRoot } from './source-rule.ts';

/** The `script` of the object that `runners/<id>/mock.ts` exports: the runner's mock script. */
export function mockScript(id: string, source: string): string {
  for (const statement of parse(source, { sourceType: 'module', plugins: ['typescript'] }).program.body) {
    if (statement.type !== 'ExportNamedDeclaration' || statement.declaration?.type !== 'VariableDeclaration') continue;
    for (const { init } of statement.declaration.declarations) {
      const object: Node | undefined = init ? unwrapped(init) : undefined;
      if (object?.type !== 'ObjectExpression') continue;
      for (const property of object.properties) {
        if (property.type !== 'ObjectProperty' || property.computed) continue;
        const key = property.key.type === 'Identifier' ? property.key.name : literalText(property.key);
        if (key !== 'script') continue;
        const script = literalText(property.value);
        if (script !== undefined) return script;
      }
    }
  }
  throw new Error(`runners/${id}/mock.ts exports no object with a literal script.`);
}

/**
 * The mock script of every built-in runner, read from the source of its `runners/<id>/mock.ts`,
 * so a new built-in runner cannot bypass the import guard. The rule parses the files instead of
 * importing them: an import of a definition or a plugin entry puts every runner into the
 * lint plugin's import closure, and an edit to any runner file then relints the whole project.
 */
export const RUNNER_MOCKS: ReadonlyMap<string, string> = new Map(bundledRunnerIds().map(id =>
  [id, mockScript(id, readFileSync(join(repoRoot, 'packages/cezar/src/runners', id, 'mock.ts'), 'utf8'))]));
const REQUIRED_MOCKS = new Set([...RUNNER_MOCKS.values()].map(name => `packages/cezar/scripts/${name}`));

/** The shared scenarios, or the shared ACP agent, which plays them for a runner's mock. */
const SCENARIO_MODULE = /mock-(?:scenario|acp-agent)\.mjs$/;
const SHARED = ['agent-echo', 'autonomous', 'cezar-ask', 'cezar-done', 'cezar-tool', 'ci-wait',
  'crash-stderr', 'deferred-turn-start', 'hold', 'multi-pr-refs', 'no-progress', 'gate-prompt-ack',
  'silent-tail', 'turn-messages', 'ack-only', 'busy-progress', 'provider-error',
  'resume-cezar-done', 'steer-tool', 'steer-late', 'subagent-after-park', 'cezar-wait'];
const TOKEN = /mock:([a-z0-9-]+)/g;
const NATIVE_TOKENS = new Set([
  'provider-error-early', // OpenCode rejects before creating an assistant message.
  'crash-stderr-pre-ack', // Codex and OpenCode crash before native acknowledgement.
  'no-progress-ack-only', // Codex holds its native acknowledgement without a turn.
]);
const FILE_NATIVE_TOKENS: Readonly<Record<string, readonly string[]>> = {
  // Antigravity's interaction permission response carries the native answer.
  'packages/cezar/scripts/mock-acp.mjs': ['resume-cezar-done'],
  // Codex's native requestUserInput reply consumes this flag, outside shared scenarios.
  'packages/cezar/scripts/mock-codex-app-server.mjs': ['resume-cezar-done'],
  // OpenCode's native question reply consumes this flag, outside shared scenarios.
  'packages/cezar/scripts/mock-opencode-serve.mjs': ['resume-cezar-done'],
};
function sharedToken(file: string, token: string): boolean {
  if (NATIVE_TOKENS.has(token) || FILE_NATIVE_TOKENS[file]?.includes(token)) return false;
  return SHARED.some(name => token === name || token.startsWith(`${name}-`));
}

/** Scan one balanced group; escaped characters and classes cannot close it. */
function groupEnd(value: string, start: number): number {
  let depth = 1;
  let inClass = false;
  for (let i = start; i < value.length; i++) {
    const char = value[i];
    if (char === '\\') { i++; continue; }
    if (char === '[') inClass = true;
    else if (char === ']') inClass = false;
    else if (!inClass) {
      if (char === '(') depth++;
      else if (char === ')' && --depth === 0) return i;
    }
  }
  return value.length;
}

function groupedShared(file: string, value: string): boolean {
  let start = value.indexOf('mock:(');
  while (start >= 0) {
    const content = start + 'mock:('.length;
    const end = groupEnd(value, content);
    for (const word of value.slice(content, end).match(/[a-z0-9-]+/g) ?? []) {
      if (sharedToken(file, word)) return true;
    }
    start = value.indexOf('mock:(', end + 1);
  }
  return false;
}

function namesShared(file: string, value: string, regex: boolean): boolean {
  for (const match of value.matchAll(TOKEN)) {
    if (sharedToken(file, match[1]!)) return true;
  }
  return regex && groupedShared(file, value);
}

export const mockScenarioBoundary: AstRule = {
  name: 'mock-scenario-boundary',
  description: 'Shared mock scripts belong to mock-scenario.mjs (hearsay-tools/cezarion#2769).',
  applies: file => /^packages\/cezar\/scripts\/mock-[^/]+\.mjs$/.test(file)
    && file !== 'packages/cezar/scripts/mock-scenario.mjs',
  create(report, { file, sourceCode }) {
    let imported = false;
    const sites: EsNode[] = [];
    const scenario = (node: EsNode) => {
      const value = stringOf(child(node, 'source'));
      if (value !== undefined && SCENARIO_MODULE.test(value)) imported = true;
    };
    return {
      ImportDeclaration: scenario,
      ExportNamedDeclaration: scenario,
      ExportAllDeclaration: scenario,
      ImportExpression: scenario,
      Literal(node) {
        const regex = node.regex as { pattern: string } | undefined;
        const value = regex?.pattern ?? (typeof node.value === 'string' ? sourceCode.getText(node).slice(1, -1) : undefined);
        if (value !== undefined && namesShared(file, value, regex !== undefined)) sites.push(node);
      },
      TemplateElement(node) {
        const value = node.value as { raw: string };
        if (namesShared(file, value.raw, false)) sites.push(node);
      },
      'Program:exit'(node) {
        if (!imported) {
          if (REQUIRED_MOCKS.has(file)) report(node, 'Runner mocks must import mock-scenario.mjs, or mock-acp-agent.mjs for an ACP CLI, so every runner plays the same scenarios and a parity test compares like with like (hearsay-tools/cezarion#2774).', { line: 1, column: 0 });
          return;
        }
        for (const site of sites) report(site, 'Use mock-scenario.mjs for shared scenario selection and scripts. A scenario one mock copies drifts from the others, and parity tests then compare different scenarios (hearsay-tools/cezarion#2769).');
      },
    };
  },
};
