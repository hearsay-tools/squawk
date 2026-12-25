import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { parse } from '@babel/parser';
import { cockpitLibraries } from '../../scripts/build-plugin-screens.mjs';
import { validatePluginSetup } from '../../src/plugin/api.ts';
import { PLUGIN_AUTHOR_COMMANDS } from '../../src/plugin/author-cli.ts';
import { PACKAGE_RULES } from '../../src/plugin/check.ts';
import { PLUGIN_MANAGEMENT_COMMANDS } from '../../src/plugin/cli.ts';
import { PLUGIN_ERROR_CODES } from '../../src/plugin/command-error.ts';
import { ENTRY_STABILITY } from '../../src/plugin/public-entries.ts';
import { resolvePluginEntry, runningPluginEntryUrl } from '../../src/plugin/resolve-hook.ts';
import { satisfiesRange } from '../../src/plugin/semver.ts';

// A docs-only pull request runs this suite and no Vitest, so the checks of the plugin docs are here.
const ROOT = new URL('../../../../', import.meta.url);
const read = (file: string) => readFileSync(new URL(file, ROOT), 'utf8');
const SQUAWK = '@hearsay-tools/squawk';
const REFERENCE = 'docs/plugins.md';
const EXPORTS = 'docs/plugin-entries.md';
const GUIDE = 'docs/plugin-guide.md';

type Row = readonly string[];

/** The rows of the tables between the heading `title` and the next heading. */
function tableRows(file: string, title: string): Row[] {
  const lines = read(file).split('\n');
  const start = lines.findIndex(line => /^#+ /.test(line) && line.replace(/^#+ /, '') === title);
  assert.notEqual(start, -1, `${file} has no heading "${title}"`);
  const length = lines.slice(start + 1).findIndex(line => /^#+ /.test(line));
  const section = lines.slice(start + 1, length === -1 ? undefined : start + 1 + length);
  const rows = section.filter((line, index) => line.startsWith('| ') && section[index - 1]?.startsWith('|') && !line.startsWith('| ---'))
    .map(line => line.split(/(?<!\\)\|/).slice(1, -1).map(cell => cell.trim()));
  assert.notEqual(rows.length, 0, `${file} has no table under "${title}"`);
  for (const row of rows) assert.ok(row.every(cell => cell !== ''), `${file} § ${title}: an empty cell in the row ${row[0]}`);
  return rows;
}

const codeSpans = (text = '') => Array.from(text.matchAll(/`([^`]+)`/g), match => match[1]!);
const namesOf = (rows: readonly Row[]) => rows.flatMap(([first]) => codeSpans(first));

/** Fail when the table does not name exactly the `parts` of the code. */
function assertNames(what: string, place: string, documented: readonly string[], parts: readonly string[]): void {
  const missing = parts.filter(name => !documented.includes(name));
  const unknown = documented.filter(name => !parts.includes(name));
  const repeated = documented.filter((name, index) => documented.indexOf(name) !== index);
  assert.deepEqual({ missing, unknown, repeated }, { missing: [], unknown: [], repeated: [] },
    `The table in ${place} must name each ${what} once. Missing: ${missing.join(', ') || 'none'}. Not in the code: ${unknown.join(', ') || 'none'}. `
    + `Repeated: ${repeated.join(', ') || 'none'}. If most plugins need a new part, also show it in the plugin template (docs/sdlc/ci.md § Plugin check).`);
}

test('the reference names each part of the plugin API', async () => {
  let parts: string[] = [];
  await validatePluginSetup(api => { parts = Object.keys(api); });
  const title = 'What a plugin can add';
  assertNames('function of the API object (SquawkPluginApi)', `${REFERENCE} § ${title}`, namesOf(tableRows(REFERENCE, title)), parts);
});

const pluginEntries = [...ENTRY_STABILITY].filter(([, stability]) => stability !== 'not a plugin entry')
  .map(([key, stability]) => ({ specifier: key.replace('.', SQUAWK), stability }));
const stableEntries = pluginEntries.filter(({ stability }) => stability === 'stable').map(({ specifier }) => specifier);
const OTHER_CONTRACTS = `${SQUAWK}/plugin/contract/*`;

test('the reference names each plugin entry with its stability', () => {
  const title = 'Stable and unstable entries';
  const rows = tableRows(REFERENCE, title).map(([entry, status]) => `${codeSpans(entry).join(', ')}: ${status}`);
  const expected = pluginEntries.filter(({ specifier, stability }) => stability === 'stable' || !specifier.startsWith(`${SQUAWK}/plugin/contract/`))
    .map(({ specifier, stability }) => `${specifier}: ${stability === 'stable' ? 'Stable' : 'Unstable'}`);
  assertNames('entry with its stability', `${REFERENCE} § ${title}`, rows, [...expected, `${OTHER_CONTRACTS}: Unstable`]);
});

/** The names of the values that a published declaration file exports. The cockpit kit does not load in Node. */
function declaredValues(file: string): string[] {
  const { body } = parse(read(file), { sourceType: 'module', plugins: [['typescript', { dts: true }]] }).program;
  const names = body.filter(node => node.type.startsWith('Export')).flatMap(node => {
    const declaration = node.type === 'ExportNamedDeclaration' ? node.declaration : undefined;
    switch (declaration?.type) {
      case 'VariableDeclaration':
        return declaration.declarations.map(({ id }) => (id.type === 'Identifier' ? id.name : assert.fail(`${file} exports a pattern`)));
      case 'TSDeclareFunction':
      case 'ClassDeclaration':
        return [declaration.id!.name];
      case 'TSInterfaceDeclaration':
      case 'TSTypeAliasDeclaration':
        return [];
      default:
        return assert.fail(`${file}:${node.loc?.start.line}: this check cannot read the export ${node.type}`);
    }
  });
  return [...new Set(names)]; // An overloaded function has one declaration for each form.
}

/** `build-cockpit-kit-types.mjs` publishes these files as the declarations of the kit entries. */
const KIT_DECLARATIONS: Readonly<Record<string, string>> = {
  [`${SQUAWK}/cockpit-kit`]: 'packages/web/src/plugin-kit/public.d.ts',
  [`${SQUAWK}/cockpit-kit/test`]: 'packages/web/src/plugin-kit/test-public.d.ts',
};

async function exportedValues(specifier: string): Promise<string[]> {
  const declarations = KIT_DECLARATIONS[specifier];
  if (declarations) return declaredValues(declarations);
  return Object.keys(await import(resolvePluginEntry(specifier, runningPluginEntryUrl(import.meta.resolve('../../src/plugin/index.ts')))!) as object);
}

for (const specifier of stableEntries) {
  test(`the docs name each value that ${specifier} exports`, async () => {
    const title = `\`${specifier}\``;
    assertNames('exported function, component, hook, constant and class', `${EXPORTS} § ${specifier}`, namesOf(tableRows(EXPORTS, title)), await exportedValues(specifier));
  });
}

test('the list of exports has a section for each stable entry and no other', () => {
  const sections = Array.from(read(EXPORTS).matchAll(/^## (.+)$/gm), match => codeSpans(match[1])[0] ?? match[1]!);
  assertNames('stable entry', `${EXPORTS} (its headings)`, sections, stableEntries);
});

const VERB = /^hsq plugins ([a-z]+)/;
const verbsOf = (commands: readonly string[]) => commands.flatMap(command => VERB.exec(command)?.[1] ?? []);

test('the reference names each command, check rule and error code', () => {
  const cases = [
    ['command that manages plugins', 'Install, update and remove a plugin', PLUGIN_MANAGEMENT_COMMANDS, (names: string[]) => verbsOf(names)],
    ['command for plugin authors', 'Build, check and test a plugin package', PLUGIN_AUTHOR_COMMANDS, (names: string[]) => verbsOf(names)],
    ['rule of `hsq plugins check`', 'Build, check and test a plugin package', PACKAGE_RULES, (names: string[]) => names.filter(name => /^[a-z]+(-[a-z]+)*$/.test(name))],
    ['error code', 'Errors for scripts', PLUGIN_ERROR_CODES, (names: string[]) => names],
  ] as const;
  for (const [what, title, parts, pick] of cases) assertNames(what, `${REFERENCE} § ${title}`, pick(namesOf(tableRows(REFERENCE, title))), parts);
});

test('the reference installs libraries that the package check accepts', () => {
  const command = /^npm install --save-dev (react@.+)$/m.exec(read(REFERENCE))?.[1];
  assert.ok(command, `${REFERENCE} has no command that installs the cockpit's libraries`);
  const ranges = new Map(command.split(' ').map(spec => [spec.slice(0, spec.lastIndexOf('@')), spec.slice(spec.lastIndexOf('@') + 1)]));
  for (const [name, version] of Object.entries(cockpitLibraries())) {
    const minor = /^~(\d+\.\d+)$/.exec(ranges.get(name) ?? '')?.[1];
    assert.ok(minor && satisfiesRange(version, `^${minor}.0`), `${REFERENCE} installs ${name}@${ranges.get(name)}, but the cockpit has ${version}`);
  }
});

test('the guide uses existing commands and stable entries', () => {
  const guide = read(GUIDE);
  const verbs = new Set(Array.from(guide.matchAll(/hsq plugins ([a-z]+)/g), match => match[1]!));
  const commands: readonly string[] = [...PLUGIN_MANAGEMENT_COMMANDS, ...PLUGIN_AUTHOR_COMMANDS];
  assert.deepEqual([...verbs].filter(verb => !commands.includes(verb)), [], `${GUIDE} names a command that does not exist`);
  const entries = new Set(Array.from(guide.matchAll(/@hearsay-tools\/squawk\/[a-z/-]+/g), match => match[0]));
  assert.deepEqual([...entries].filter(entry => !stableEntries.includes(entry)), [], `${GUIDE} names an entry that is not stable`);
});

test('the reference and the README link to the guide', () => {
  assert.match(read(REFERENCE), /\(plugin-guide\.md\)/);
  assert.match(read('README.md'), /\(docs\/plugin-guide\.md\)/);
});
