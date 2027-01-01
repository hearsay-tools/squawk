#!/usr/bin/env node
// The plugins that CI tests with Squawk: .github/plugin-checks.json. Pull requests test the pinned commit of
// each one (scripts/plugin-checks.mjs). Nightlies and releases test the newest release of each one that has
// `package` or `branch` (scripts/release-plugin-compat.mjs).
//
//   node scripts/plugin-list.mjs                           print the name of each plugin, as a job matrix
//   node scripts/plugin-list.mjs --released [--rollback]   only the plugins that a release or a rollback tests
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const LIST = resolve(fileURLToPath(import.meta.url), '../../.github/plugin-checks.json');

const text = pattern => value => typeof value === 'string' && pattern.test(value);
const FIELDS = {
  name: [text(/^[a-z][a-z0-9-]*$/), 'a lowercase name'],
  // The jobs run this code in our CI.
  repository: [text(/^hearsay-tools\/[A-Za-z0-9][\w.-]*$/), 'a repository of hearsay-tools'],
  commit: [text(/^[0-9a-f]{40}$/), 'a full commit SHA'],
};
const OPTIONAL = {
  // Where users get the plugin: npm `latest`, or a branch for a plugin that installs from Git.
  package: [text(/^@hearsay-tools\/[a-z0-9][a-z0-9.-]*$/), 'an npm package of @hearsay-tools'],
  branch: [text(/^[A-Za-z0-9][\w.-]*$/), 'a branch name'],
  // The plugin uses unstable entries, which can change in each version. A rollback does not wait for it.
  unstable: [value => value === true, 'true'],
  // The time limit of one download of the repository, for a plugin that has large files in Git.
  fetchMinutes: [value => Number.isInteger(value) && value >= 1 && value <= 5, 'a whole number from 1 to 5'],
};

/** The plugins of the list, or an error that names the wrong value. */
export function readPlugins(json) {
  const plugins = JSON.parse(json);
  if (!Array.isArray(plugins) || plugins.length === 0) throw new Error('.github/plugin-checks.json names no plugin');
  for (const [index, plugin] of plugins.entries()) {
    const entry = `.github/plugin-checks.json: entry ${index + 1}`;
    const present = Object.entries(OPTIONAL).filter(([field]) => plugin?.[field] !== undefined);
    for (const [field, [valid, what]] of [...Object.entries(FIELDS), ...present]) {
      const value = plugin?.[field];
      if (!valid(value)) throw new Error(`.github/plugin-checks.json: ${field} of entry ${index + 1} must be ${what}, not ${JSON.stringify(value)}`);
    }
    const unknown = Object.keys(plugin).find(field => !(field in FIELDS) && !(field in OPTIONAL));
    if (unknown) throw new Error(`${entry} has the unknown field ${JSON.stringify(unknown)}`);
    if (plugin.package && plugin.branch) throw new Error(`${entry} must have package or branch, not both`);
    if (plugins.findIndex(({ name }) => name === plugin.name) !== index) throw new Error(`${entry} uses the name ${plugin.name} again`);
  }
  return plugins;
}

export const listedPlugins = () => readPlugins(readFileSync(LIST, 'utf8'));

/** The plugins that users have. A rollback tests only those that use stable entries. */
export function releasedPlugins(plugins, { rollback = false } = {}) {
  return plugins.filter(plugin => (plugin.package || plugin.branch) && !(rollback && plugin.unstable));
}

/** The plugin of that name, or an error. */
export function namedPlugin(plugins, name) {
  const plugin = plugins.find(entry => entry.name === name);
  if (!plugin) throw new Error(`.github/plugin-checks.json has no plugin ${JSON.stringify(name)}`);
  return plugin;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { released: { type: 'boolean' }, rollback: { type: 'boolean' } } });
  const plugins = listedPlugins();
  console.log(JSON.stringify((values.released ? releasedPlugins(plugins, values) : plugins).map(({ name }) => name)));
}
