import { CONTRACT_ENTRIES } from './plugin/contract-modules.ts';
import { declarationFile, ENTRY_STABILITY, exportedFiles, readStabilityMark, type PackageExports } from './plugin/public-entries.ts';

/** Tarball bundle check — the pure half of `scripts/check-pack.mjs`.
 *
 *  Phase R1 of the cockpit redesign shipped an npm tarball with no UI in it
 *  (`files` listed the sources, not the Vite build). This module pins that bug
 *  class: given the file list `npm pack --dry-run --json` reports, decide
 *  whether the package would ship a working cockpit. Kept dependency-free and
 *  side-effect-free so the decision is unit-testable; the script owns the
 *  `npm pack` invocation and the exit code.
 */

/** One chunk holds every module that a screen and its test share: two copies would split their React contexts. */
const KIT_CHUNK = 'cockpit-kit-shared.js';
const KIT_ENTRIES = ['dist/cockpit-kit.js', 'dist/cockpit-kit-test.js'];

/** The theme that `build-plugin-screens.mjs` cuts from the cockpit's styles. */
const COCKPIT_THEME = 'dist/plugin/cockpit-theme.css';
/** The versions that `build-plugin-screens.mjs` reads from the cockpit's libraries. */
const COCKPIT_LIBRARY_VERSIONS = 'dist/plugin/cockpit-libraries.json';

/** A plugin that `<repo>/plugins/<id>/` builds on its own, and the files of its `dist/`. */
export interface StandalonePlugin {
  readonly id: string;
  readonly distFiles: readonly string[];
}

export interface PackInput {
  /** The file list `npm pack --dry-run --json` reports. */
  readonly packedFiles: readonly string[];
  /** The `exports` of package.json. */
  readonly exports: PackageExports;
  /** The text of each built declaration file an export names, by its path in the package. */
  readonly declarations: ReadonlyMap<string, string>;
  /** The specifiers each cockpit-kit entry imports, by the entry's path in the package. */
  readonly kitImports: ReadonlyMap<string, readonly string[]>;
  readonly bundledRunnerIds: readonly string[];
  readonly runnerAssetFiles?: readonly string[];
  readonly bundledFeatureIds?: readonly string[];
  readonly screenFiles?: readonly string[];
  readonly standalonePlugins?: readonly StandalonePlugin[];
}

type IsPacked = (file: string) => boolean;

function shellGaps(packedFiles: readonly string[], isPacked: IsPacked): string[] {
  const gaps = ['dist/hsq.js', 'dist/index.js'].filter(entry => !isPacked(entry))
    .map(entry => `${entry} is missing — hsq would not start (run \`npm run build\`)`);
  if (!isPacked('web/dist/index.html')) {
    gaps.push('web/dist/index.html is missing — the tarball would ship no UI shell (run `npm run build:web`)');
  }
  if (!packedFiles.some((f) => f.startsWith('web/dist/assets/') && f.length > 'web/dist/assets/'.length)) {
    gaps.push('no web/dist/assets/* bundle in the tarball — the shell would load with no JS/CSS');
  }
  return gaps;
}

/** Many contract exports share one module, so each file is named once, with its first export. */
function entryFileGaps(exports: PackageExports, isPacked: IsPacked): string[] {
  const readers = new Map<string, string>();
  for (const [key, target] of Object.entries(exports)) {
    for (const file of exportedFiles(target)) if (!readers.has(file)) readers.set(file, `package.json exports it as "${key}"`);
  }
  // Emitted declarations import every contract module here, also the ones with an export of their own in pure/.
  for (const module of CONTRACT_ENTRIES.values()) {
    const file = `dist/contract/${module}.d.ts`;
    if (!readers.has(file)) readers.set(file, 'other declarations import it');
  }
  readers.delete('dist/index.js');
  return [...readers].filter(([file]) => !isPacked(file)).map(([file, reader]) => `${file} is missing — ${reader} (run \`npm run build\`)`);
}

function stabilityGaps({ exports, declarations }: PackInput, isPacked: IsPacked): string[] {
  const gaps = [...ENTRY_STABILITY.keys()].filter(key => !(key in exports))
    .map(key => `"${key}" has a stability in src/plugin/public-entries.ts, but package.json does not export it`);
  for (const [key, target] of Object.entries(exports)) {
    const stability = ENTRY_STABILITY.get(key);
    if (!stability) {
      gaps.push(`package.json exports "${key}" with no stability — add it to src/plugin/public-entries.ts`);
      continue;
    }
    const file = declarationFile(target);
    if (stability === 'not a plugin entry' || !file || !isPacked(file)) continue;
    const mark = readStabilityMark(declarations.get(file) ?? '');
    if (mark !== stability) gaps.push(`${file} is marked ${mark ?? 'with no stability'}, but "${key}" is ${stability} (run \`npm run build\`)`);
  }
  return gaps;
}

function kitGaps(kitImports: PackInput['kitImports'], isPacked: IsPacked): string[] {
  return [
    ...(isPacked(`dist/${KIT_CHUNK}`) ? [] : [`dist/${KIT_CHUNK} is missing — the cockpit kit and its test kit could not load (run \`npm run build\`)`]),
    ...KIT_ENTRIES.filter(entry => isPacked(entry) && !kitImports.get(entry)?.includes(`./${KIT_CHUNK}`))
      .map(entry => `${entry} does not import ${KIT_CHUNK} — a plugin screen and its test would not share one runtime`),
  ];
}

function standaloneGaps(plugins: readonly StandalonePlugin[], isPacked: IsPacked): string[] {
  return plugins.flatMap(({ id, distFiles }) => {
    if (distFiles.length === 0) return [`plugins/${id}/dist is missing or empty — build the ${id} plugin`];
    return [...new Set(['index.js', ...distFiles])].map(file => `dist/features/${id}/${file}`).filter(file => !isPacked(file))
      .map(file => `${file} is missing — the bundled copy of plugins/${id} would be incomplete (run \`npm run build\`)`);
  });
}

/** Human-readable problems with a would-be tarball; empty array = publishable.
 *
 *  Requirements (spec `.ai/specs/2026-07-14-cockpit-ui-redesign.md`, Serving):
 *  - `web/dist/index.html` — the built shell every GET serves.
 *  - at least one `web/dist/assets/*` file — the hashed JS/CSS bundles; an
 *    index.html alone renders a blank page.
 *  And (spec 2026-11-24-plugin-loader-and-runner-kit § 5):
 *  - `dist/runners/<id>/index.js` for each id of `bundledRunnerIds`: boot loads each bundled
 *    runner from that entry, so a runner without one is missing from the cockpit.
 *  And (spec 2026-11-25-self-contained-runner-folders, Decision 3):
 *  - every copied runner `.mjs` asset in `runnerAssetFiles` (`dist/runners/<id>/...`).
 *  And (spec 2026-11-26-launch-slot-and-bundled-jobs § 4):
 *  - `dist/features/<id>/index.js` for each id of `bundledFeatureIds`: boot loads each bundled
 *    feature from that entry, so a feature without one is missing from the product.
 *  And (spec 2026-12-21-installable-plugins § 4, § 6 and § 7):
 *  - the module and the declarations of every package.json export;
 *  - one stability for every export, stated in the declarations of each plugin entry;
 *  - one runtime chunk for the cockpit kit and its test kit;
 *  - the built files of each standalone plugin, copied under `dist/features/<id>/`.
 *  And (ADR 0091): the cockpit theme that `hsq plugins build` compiles plugin styles with, and the
 *  library versions that `hsq plugins check` compares.
 */
export function findPackGaps(input: PackInput): string[] {
  const packed = new Set(input.packedFiles);
  const isPacked: IsPacked = file => packed.has(file);
  const missing = (files: readonly string[] = [], why: (file: string) => string) =>
    files.filter(file => !isPacked(file)).map(file => `${file} is missing — ${why(file)}`);
  const entries = (folder: string, ids: readonly string[] = [], kind: string) =>
    ids.filter(id => !isPacked(`dist/${folder}/${id}/index.js`))
      .map(id => `dist/${folder}/${id}/index.js is missing — boot would not load the ${id} ${kind} (run \`npm run build\`)`);
  return [
    ...shellGaps(input.packedFiles, isPacked),
    ...entryFileGaps(input.exports, isPacked),
    ...stabilityGaps(input, isPacked),
    ...kitGaps(input.kitImports, isPacked),
    ...missing([COCKPIT_THEME], () => '`hsq plugins build` could not compile the styles of a plugin (run `npm run build`)'),
    ...missing([COCKPIT_LIBRARY_VERSIONS], () => '`hsq plugins check` could not check a plugin with a screen (run `npm run build`)'),
    ...(input.bundledRunnerIds.length === 0 ? ['no bundled runner was found — the cockpit would have no runner'] : []),
    ...entries('runners', input.bundledRunnerIds, 'runner'),
    ...missing(input.runnerAssetFiles, () => 'runner asset was not copied into dist/ (run `npm run build`)'),
    ...entries('features', input.bundledFeatureIds, 'feature'),
    ...missing(input.screenFiles, () => 'a bundled cockpit screen would not load'),
    ...standaloneGaps(input.standalonePlugins ?? [], isPacked),
  ];
}
