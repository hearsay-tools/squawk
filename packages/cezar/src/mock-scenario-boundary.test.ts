import { BUILT_IN_RUNNER_IDS } from './core/built-in-runner-ids.testkit.ts';
import { checkRule } from './lint/ast-rule.testkit.ts';
import { describe, expect, it } from 'vitest';
import { RUNNER_MOCKS, mockScript, mockScenarioBoundary as rule } from './lint/mock-scenario-boundary.ts';
import { bundledRunnerDefinitions } from './core/bundled-runners.testkit.ts';

const file = 'packages/cezar/scripts/mock-pi-rpc.mjs';
const adopted = "import { play, scenarioFor } from './mock-scenario.mjs';\n";

describe('shared scenario boundary', () => {
  it('requires an encoder entry for every runner', () => {
    expect([...RUNNER_MOCKS.keys()].sort()).toEqual([...BUILT_IN_RUNNER_IDS].sort());
  });

  it('reads each runner\'s mock script from source as its definition declares it', async () => {
    expect(Object.fromEntries(RUNNER_MOCKS)).toEqual(Object.fromEntries((await bundledRunnerDefinitions()).map(definition => [definition.id, definition.mock.script])));
  });

  it.each([
    ["export const X_MOCK = { script: 'mock-x.mjs' } satisfies RunnerMock;", 'mock-x.mjs'],
    ['const s = 1;\nexport const X_MOCK = { binEnv: `X`, script: `mock-x.mjs` };', 'mock-x.mjs'],
    ["export const X_MOCK = { 'script': 'mock-x.mjs' };", 'mock-x.mjs'],
  ])('reads the literal script of the exported mock: %s', (source, script) => {
    expect(mockScript('x', source)).toBe(script);
  });

  it('throws when the mock exports no literal script', () => {
    expect(() => mockScript('x', "const name = 'a.mjs';\nexport const X_MOCK = { script: name };")).toThrow('runners/x/mock.ts');
  });

  it.each([
    "prompt.includes('mock:hold');", 'prompt.includes("mock:hold-cezar-done");',
    'const value = `mock:cezar-done`;', '/mock:no-progress/.test(prompt);',
    '/mock:(no-progress|busy-progress)/.test(prompt);',
    '/mock:(?:hold|cezar-ask)/.test(prompt);',
    '/prefix[/]mock:hold/.test(prompt);',
    "const x = 'prefix mock:silent-tail-late-reply suffix';",
    'const x = `prefix ${name} mock:agent-echo`;',
    'const x = `${"mock:hold"}`;',
    'const x = `${`mock:hold`}`;',
    "const x = 'mock:turn-messages:';", "const x = 'mock:gate-prompt-ack';",
  ])('refuses an adopted encoder literal: %s', sample => {
    expect(checkRule(rule, file, adopted + sample)).toEqual([{ line: 2, message: expect.stringContaining('mock-scenario.mjs') }]);
  });

  it.each([
    "// 'mock:hold'\nconst x = 'ordinary';",
    '/* /mock:no-progress/ */',
    'const x = `${/* mock:hold */ name}`;',
    'const x = `${// mock:hold\nname}`;',
    'const x = `${{ name: /* mock:hold */ value }.name}`;',
    "const x = 'mock:backend-resume';",
    "const x = 'mock:holden';",
    "const x = 'mock:cezar-tools';",
    "scenarioFor(prompt, context);",
    "// 'mock:hold'\nconst x = 'mock:backend-resume';",
  ])('allows comments and runner-only literals: %s', sample => {
    expect(checkRule(rule, file, adopted + sample)).toEqual([]);
  });

  it.each(['provider-error-early', 'crash-stderr-pre-ack', 'no-progress-ack-only'])(
    'allows the native token %s', token => {
      expect(checkRule(rule, file, adopted + `prompt.includes('mock:${token}');`)).toEqual([]);
      expect(checkRule(rule, file, adopted + `/mock:${token}/.test(prompt);`)).toEqual([]);
    });

  it.each(['silent-tail-late-reply', 'no-progress-input-closed', 'crash-stderr-clean',
    'autonomous-cap', 'multi-pr-refs-extra', 'hold-cezar-ask', 'cezar-ask-reply-late',
    'deferred-turn-start-extra', 'turn-messages-extra'])(
    'still reports shared family member %s', token => {
      expect(checkRule(rule, file, adopted + `prompt.includes('mock:${token}');`)).toHaveLength(1);
    });

  it.each(['mock-opencode-serve.mjs', 'mock-codex-app-server.mjs'])(
    'allows the native resume flag in %s and refuses it without an exception', mock => {
      const source = adopted + "prompt.includes('mock:resume-cezar-done');";
      expect(checkRule(rule, `packages/cezar/scripts/${mock}`, source)).toEqual([]);
      expect(checkRule(rule, file, source)).toHaveLength(1);
    });

  it.each(['provider-error-early', 'crash-stderr-pre-ack', 'no-progress-ack-only'])(
    'applies native exemptions within grouped regex alternatives: %s', token => {
      expect(checkRule(rule, file, adopted + `/mock:(${token})/.test(prompt);`)).toEqual([]);
      expect(checkRule(rule, file, adopted + `/mock:(?:${token}|hold)/.test(prompt);`)).toHaveLength(1);
    });

  it.each(['mock-opencode-serve.mjs', 'mock-codex-app-server.mjs'])(
    'scopes grouped resume exemptions to %s', mock => {
      const source = adopted + '/mock:(?:resume-cezar-done)/.test(prompt);';
      const nativeFile = `packages/cezar/scripts/${mock}`;
      expect(checkRule(rule, nativeFile, source)).toEqual([]);
      expect(checkRule(rule, file, source)).toHaveLength(1);
      expect(checkRule(rule, nativeFile, adopted + '/mock:(resume-cezar-done|hold)/.test(prompt);')).toHaveLength(1);
    });

  it.each([
    '/mock:(?:(?:provider-error-early)|hold)/.test(prompt);',
    '/mock:(?:(?:(?:provider-error-early))|hold)/.test(prompt);',
    '/mock:(?:provider-error-early\\)|hold)/.test(prompt);',
    '/mock:(?:provider-error-early[)]|hold)/.test(prompt);',
  ])('finds shared alternatives after nested or literal parentheses: %s', sample => {
    expect(checkRule(rule, file, adopted + sample)).toHaveLength(1);
  });

  it.each([
    '/mock:(?:(?:(?:provider-error-early)))/.test(prompt);',
    '/mock:(?:provider-error-early\\))/.test(prompt);',
    '/mock:(?:provider-error-early[)])/.test(prompt);',
  ])('keeps nested native alternatives exempt: %s', sample => {
    expect(checkRule(rule, file, adopted + sample)).toEqual([]);
  });

  it('leaves optional mock helpers without the module alone', () => {
    const file = 'packages/cezar/scripts/mock-helper.mjs';
    expect(checkRule(rule, file, "prompt.includes('mock:hold');")).toEqual([]);
    expect(checkRule(rule, file, "// import './mock-scenario.mjs'\nprompt.includes('mock:hold');")).toEqual([]);
    expect(checkRule(rule, file, 'const sample = "from \'./mock-scenario.mjs\'";\nprompt.includes(\'mock:hold\');')).toEqual([]);
  });

  it.each([
    'mock-claude.mjs', 'mock-codex-app-server.mjs', 'mock-opencode-serve.mjs',
    'mock-pi-rpc.mjs', 'mock-omp-rpc.mjs',
  ])('requires the scenario import in %s', mock => {
    const required = `packages/cezar/scripts/${mock}`;
    expect(checkRule(rule, required, "console.log('ordinary');")).toEqual([
      { line: 1, message: expect.stringContaining('must import mock-scenario.mjs') },
    ]);
    expect(checkRule(rule, required, adopted)).toEqual([]);
  });

  it('accepts the shared ACP agent in place of the scenario import, with the same literal rule', () => {
    const acp = "import { acpMock } from './mock-acp-agent.mjs';\n";
    expect(checkRule(rule, file, acp)).toEqual([]);
    expect(checkRule(rule, file, acp + "prompt.includes('mock:hold');")).toEqual([{ line: 2, message: expect.stringContaining('mock-scenario.mjs') }]);
  });

  it.each([
    "// write('./watchdog.pid');\nwrite('ordinary.pid');",
    "// ignored\nwrite('watchdog.pid');",
    "/* leading comment */\nconsole.log('ordinary');",
    "\n// leading comment\nconsole.log('ordinary');",
  ])('keeps a missing import at line one after leading comments: %s', source => {
    expect(checkRule(rule, file, source)).toEqual([
      { line: 1, message: expect.stringContaining('must import mock-scenario.mjs') },
    ]);
  });

  it.each([
    "// import './mock-scenario.mjs';",
    "/* import './mock-scenario.mjs'; */",
    'const sample = "from \'./mock-scenario.mjs\'";',
  ])('does not count a sample or commented import: %s', source => {
    expect(checkRule(rule, file, source)).toEqual([
      { line: 1, message: expect.stringContaining('must import mock-scenario.mjs') },
    ]);
  });

  it('recognizes dynamic imports and ignores a sample before a real literal', () => {
    expect(checkRule(rule, file, "await import('./mock-scenario.mjs');\n// 'mock:hold'\nconst x = 'mock:hold';")[0]?.line).toBe(3);
  });

  it('scopes the guard to mock scripts outside the shared module', () => {
    expect(rule.applies(file)).toBe(true);
    expect(rule.applies('packages/cezar/scripts/mock-scenario.mjs')).toBe(false);
    expect(rule.applies('packages/cezar/src/example.ts')).toBe(false);
    expect(rule.applies('packages/cezar/scripts/example.mjs')).toBe(false);
  });
});
