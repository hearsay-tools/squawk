import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ruleCases } from './ast-rule.testkit.ts';
import { capabilityReadOutsideOwner } from './capability-read-outside-owner.ts';
import { childKilledRead } from './child-killed-read.ts';
import { checkContractShims, contractShimProblems } from './contract-shims.ts';
import { invalidKebabPaths, kebabFilenames } from './kebab-filenames.ts';
import { liveTransportOutsideOwner } from './live-transport-outside-owner.ts';
import { noJsonStringifyShell } from './no-json-stringify-shell.ts';
import { packageBoundaryImport } from './package-boundary-import.ts';
import { regexModuleSyntax } from './regex-module-syntax.ts';
import { runStoreTestkitImport } from './run-store-testkit-import.ts';

/** Each AST rule's cases, carried over from its former YAML rule-tests file (hearsay-tools/squawk#3774). */

ruleCases(childKilledRead, {
  file: 'packages/cezar/src/core/watchdog.ts',
  valid: [
    "const hasExited = trackChildExit(child); if (!hasExited()) child.kill('SIGKILL')",
    'if (error.killed) retry()',
    "const timedOut = commandError?.killed === true && commandError.signal === 'SIGTERM'",
    'const ordinary = error.code === 1 && !error.killed',
    'if (failure.err.killed) retry()',
    "if (failure.killed === true || typeof failure.signal === 'string') return late",
    'const killed = hasExited()',
    'const row = { killed: true }',
    "child.kill('SIGTERM')",
    'counts.killedWorkers += 1',
    '// child.killed',
    "const gone = child['killed']",
    'class Guard { #killed = false; stop() { return this.#killed } }',
  ],
  invalid: [
    "if (!child.killed) child.kill('SIGKILL')",
    'if (child?.killed) return',
    'const gone = this.child.killed',
    'const gone = state.server!.killed',
    "if (proc.killed === false) proc.kill('SIGKILL')",
    'const { killed } = child',
    'const { killed: gone } = child',
    'function done({ killed }: ChildProcess) { return killed }',
  ],
});

ruleCases(runStoreTestkitImport, {
  file: 'packages/cezar/src/runs/mover.ts',
  valid: [
    "import { RunStore } from './runs/store.ts'",
    "import { move } from './run-exits.ts'",
    "import { open } from './run-store-opener.ts'",
    "const kit = await import(`./run-store.testkit.ts`)",
    "const note = './run-store.testkit.ts'",
  ],
  invalid: [
    "import { setRunStatus } from './run-store.testkit.ts'",
    "import { setRunStatus as seed } from '../runs/run-store.testkit.js'",
    "export { setRunStatus } from './run-store.testkit.ts'",
    "const kit = await import('./run-store.testkit.ts')",
    "const kit = require('./run-store.testkit.ts')",
    "import { openTestRunStore } from './run-store-open.testkit.ts'",
    "const kit = await import('../runs/run-store-open.testkit.js')",
    "export * from './run-store.testkit'",
    "export default './run-store.testkit.ts'",
  ],
});

ruleCases(regexModuleSyntax, {
  file: 'packages/cezar/src/lint/import-scan.testkit.ts',
  valid: [
    'const prose = /264 test files import the changed files/',
    'const prose = /from CI run 3: 2 changed functions/',
    'const prose = /^(\\S+) (?:is exempt from )?(I\\d+)/',
    "const flag = /--import (?:\\.\\/)scripts\\/env\\.mjs/",
    "const css = /@import\\s+(['\"])([^'\"]+)\\1/",
    'const script = /require-e2e-passed\\.cjs/',
    'const time = /import-time activation/',
    "const made = new RegExp(prefix + 'import\\\\s+')",
    "const imports = runtimeImports(source, file)",
    'const merge = /^Merge pull request #(\\d+) from [^/\\s]+\\/(\\S+)/',
    'const word = /superbfrom\\s/',
    'const prose = /^from the start/',
    'const prose = /^Remove demo-project from the workspace/',
  ],
  invalid: [
    'const named = /^import\\s+\\{/',
    "const side = /^import ['\"]/",
    'const star = /^import \\* as\\b/',
    'const typed = /^\\s*import\\s+type\\b/',
    'const either = /^(?:import|export) type\\b/',
    'const word = /\\b(?:import|export)\\b/',
    "const source = /from ['\"]\\.\\/([^'\"]+)['\"]/",
    "const spaced = /from\\s+['\"]@open-mercato/",
    "const loaded = /require\\('([^']+)'\\)/",
    'const dynamic = /import\\(\\s*/',
    'const meta = /process\\.argv\\[1\\][^\\n]*import\\.meta/',
    'const declared = /^export const displayOrder = (\\d+);$/',
    'const fn = /^\\s*(?:export\\s+)?(?:async\\s+)?function\\s+seal/',
    "const built = new RegExp('from\\\\s+[\\'\"]')",
    'const called = RegExp(`^import\\\\s+${name}`)',
    'const raw = new RegExp(String.raw`^export\\s+\\*`)',
    'const either = /(?:\\bfrom|^import)[ \\t]+/',
    "const quoted = /\\bfrom\\s*$/",
    'const line = /^import /',
    'const line = /^export /m',
    'const line = /^\\s*import$/',
    'const line = /^import \\w+ from/',
    'const line = /^import \\S+/',
    'const line = /^export \\w+/m',
    'const line = /^\\s*import .+ from .+$/',
    'const line = /(?:^|\\n)import /',
    'const line = /\\nexport \\{/',
  ],
});

describe('AST rule scopes', () => {
  it.each([
    ['packages/cezar/src/core/watchdog.ts', true],
    ['packages/cezar/src/core/watchdog.test.ts', false],
    ['packages/cezar/src/core/watchdog.testkit.ts', false],
    ['packages/web/src/watchdog.ts', false],
    ['packages/cezar/src/core/watchdog.tsx', false],
  ])('child-killed-read and run-store-testkit-import read %s: %s', (file, applies) => {
    expect(childKilledRead.applies(file)).toBe(applies);
    expect(runStoreTestkitImport.applies(file)).toBe(applies);
  });
});

ruleCases(packageBoundaryImport, {
  file: 'packages/cezar/src/server/routes.ts',
  valid: [
    "import { x } from '@open-mercato/cezar-contract/waits';",
    "import type { AppType } from '@open-mercato/cezar-api-client';",
    "import { y } from '../core/shell-env.ts';",
  ],
  invalid: [
    "import { x } from '../../../contract/src/waits.ts';",
    "export { x } from '../../../web/src/lib/a.ts';",
    "const m = await import('../../../contract/src/waits.ts');",
    "type T = import('../../../contract/src/waits.ts').X;",
    "import api = require('@open-mercato/cezar-api-client');",
    "import { createSquawkClient } from '@open-mercato/cezar-api-client';",
    "import { x } from '@open-mercato/cezar-api-client/contract/waits';",
  ],
});

ruleCases(liveTransportOutsideOwner, {
  file: 'packages/web/src/routes/feature.tsx',
  valid: [
    'const label = "WebSocket";',
    'type Ws = WebSocket;',
    'function a() { const { WebSocket: Socket } = globalThis; return Socket; } function b(Socket: new () => unknown) { return new Socket(); }',
    'const { WebSocket: Socket } = globalThis; function f() { class Socket {} return new Socket(); }',
  ],
  invalid: [
    "const ws = new WebSocket('ws://localhost');",
    "const es = new EventSource('/api/v1/events');",
    'const Ctor = globalThis.WebSocket;',
    'const Ctor = window.EventSource;',
    "const { WebSocket: Socket } = globalThis; new Socket('ws://localhost');",
    "const { WebSocket: Socket } = globalThis, ws = new Socket('ws://localhost');",
    "const { EventSource: ES } = window; new ES('/api/v1/events');",
  ],
});

ruleCases(capabilityReadOutsideOwner, {
  file: 'packages/web/src/routes/feature.tsx',
  valid: [
    "const ok = useReportsAvailability() === 'available';",
    'const ok = webhooksAvailable(health);',
    "const ok = useActivityAvailability() === 'absent';",
    'const x = other.reports;',
    'const x = run.activity;',
  ],
  invalid: [
    'const ok = health.capabilities.reports;',
    'const ok = health?.capabilities?.webhooks;',
    'const ok = capabilities.reports;',
    'const ok = health.data?.capabilities?.activity === true;',
  ],
});

ruleCases(noJsonStringifyShell, {
  file: 'packages/cezar/src/core/runner.ts',
  valid: [
    'execSync(`echo ${shellQuote(value)}`);',
    'execSync(`echo ${shellQuote(JSON.stringify(value))}`);',
    'const payload = JSON.stringify({ ok: true });',
    "execFileSync('git', ['commit', '-m', JSON.stringify(x)]);",
    'const match = /foo/.exec(JSON.stringify(value));',
    'db.exec(`INSERT INTO t VALUES (${JSON.stringify(value)})`);',
    'function encode(v: unknown) { const cmd = JSON.stringify(v); return cmd; } function run(cmd: string) { execSync(cmd); }',
  ],
  invalid: [
    'execSync(`echo ${JSON.stringify(value)}`);',
    'execSync(`echo ${shellQuote(a)} ${JSON.stringify(b)}`);',
    'const cmd = `echo ${JSON.stringify(value)}`; execSync(cmd);',
    'const cmd = `echo ${JSON.stringify(value)}`, out = execSync(cmd);',
    'exec("echo " + JSON.stringify(value));',
    'childProcess.execSync(`echo ${JSON.stringify(value)}`);',
    "spawnSync('sh', ['-c', `echo ${JSON.stringify(value)}`]);",
    "const SHELL = 'sh'; spawnSync(SHELL, ['-c', `echo ${JSON.stringify(value)}`]);",
    "spawnSync('bash', ['-lc', `echo ${JSON.stringify(value)}`]);",
  ],
});

ruleCases(kebabFilenames, { file: 'packages/cezar/src/core/shell-env.ts', valid: ['export const x = 1'], invalid: [] });
ruleCases(kebabFilenames, { file: 'packages/web/src/Bad_Dir/ok.tsx', valid: [], invalid: ['export const x = 1'] });

describe('kebab-filenames', () => {
  it('reports in oxlint the paths oxlint reads, and leaves the other paths to the repository pass', () => {
    const paths = ['packages/cezar/src/BadFile.ts', 'packages/cezar/src/Bad.mts', 'packages/web/src/Bad.css', 'packages/web/src/Bad.json'];
    expect(paths.filter((path) => kebabFilenames.applies(path))).toEqual(['packages/cezar/src/BadFile.ts', 'packages/cezar/src/Bad.mts']);
    expect(invalidKebabPaths(paths, true)).toEqual([
      'packages/web/src/Bad.css:1 kebab-filenames: "Bad.css" must use kebab-case (lowercase letters, digits, hyphens and dots)',
      'packages/web/src/Bad.json:1 kebab-filenames: "Bad.json" must use kebab-case (lowercase letters, digits, hyphens and dots)',
    ]);
  });

  it('accepts kebab-case and allowed fixtures/readmes, and rejects CamelCase or snake_case', () => {
    expect(invalidKebabPaths([
      'packages/cezar/src/core/shell-env.ts',
      'packages/web/src/components/ui/button.tsx',
      'packages/cezar/src/runners/claude/__fixtures__/README.md',
      'packages/web/src/assets/fonts/inter-LICENSE.txt',
      'packages/cezar/src/BadFile.ts',
      'packages/web/src/bad_dir/ok.ts',
      'packages/cezar/src/bad\nname.ts',
    ])).toEqual([
      'packages/cezar/src/BadFile.ts:1 kebab-filenames: "BadFile.ts" must use kebab-case (lowercase letters, digits, hyphens and dots)',
      'packages/cezar/src/bad\nname.ts:1 kebab-filenames: "bad\nname.ts" must use kebab-case (lowercase letters, digits, hyphens and dots)',
      'packages/web/src/bad_dir/ok.ts:1 kebab-filenames: "bad_dir" must use kebab-case (lowercase letters, digits, hyphens and dots)',
    ]);
  });
});

describe('contract-shims', () => {
  it('detects missing, misformatted (semicolon), and orphan api-client shims', () => {
    expect(checkContractShims(['alpha', 'beta'], {
      alpha: "export * from '@open-mercato/cezar-contract/alpha';\n",
      orphan: "export * from '@open-mercato/cezar-contract/orphan'\n",
    })).toEqual([
      "packages/api-client/src/contract/alpha.ts:1 contract-shims: shim must contain exactly: export * from '@open-mercato/cezar-contract/alpha' (no semicolon, trailing newline)",
      "packages/api-client/src/contract/beta.ts:1 contract-shims: missing api-client shim for packages/contract/src/beta.ts; create it containing exactly: export * from '@open-mercato/cezar-contract/beta' (no semicolon)",
      'packages/api-client/src/contract/orphan.ts:1 contract-shims: orphan shim has no matching packages/contract/src/orphan.ts; delete it',
    ]);
  });

  it('reads both contract modules and api-client shims from the given root directory', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'contract-shims-'));
    try {
      mkdirSync(join(tmpRoot, 'packages/contract/src'), { recursive: true });
      mkdirSync(join(tmpRoot, 'packages/api-client/src/contract'), { recursive: true });
      writeFileSync(join(tmpRoot, 'packages/contract/src/widget.ts'), 'export const widget = 1;\n');
      writeFileSync(join(tmpRoot, 'packages/contract/src/gadget.ts'), 'export const gadget = 2;\n');
      writeFileSync(
        join(tmpRoot, 'packages/api-client/src/contract/widget.ts'),
        "export * from '@open-mercato/cezar-contract/widget'\n",
      );
      expect(contractShimProblems(tmpRoot)).toEqual([
        "packages/api-client/src/contract/gadget.ts:1 contract-shims: missing api-client shim for packages/contract/src/gadget.ts; create it containing exactly: export * from '@open-mercato/cezar-contract/gadget' (no semicolon)",
      ]);
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
