import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { declarations, resolvePlugins } from '../.ai/scripts/browser-plugins.mjs';

const prefix = 'packages/web/e2e/';
const shared = `${prefix}*.e2e.ts`;
const features = 'packages/cezar/src/features';
const config = 'squeal.config.json';

/** The build inputs of one feature, or of every feature for `*`. A plugin package's tests are not among them. */
const plugin = id => `plugins/${id}/{build.mjs,src/**}`;
const inputsOf = id => {
  if (id === '*') return [`${features}/**`, plugin(id)];
  return [existsSync(`plugins/${id}`) ? plugin(id) : `${features}/${id}/**`];
};

// Squeal unions matching rules. Only the shared rule subtracts feature code;
// each installation adds its own folders back. Unclassified files stay broad.
export function browserInputs() {
  const groups = new Map();
  for (const spec of readdirSync(prefix).filter(name => name.endsWith('.e2e.ts')).sort()) {
    const plugins = resolvePlugins(spec);
    const key = plugins?.join(',') ?? '*';
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(spec.slice(0, -7));
  }
  const rules = {};
  for (const [ids, names] of groups) {
    const pattern = names.length === 1 ? names[0] : `{${names.join(',')}}`;
    rules[`${prefix}${pattern}.e2e.ts`] = ids.split(',').flatMap(inputsOf);
  }
  return rules;
}

export function currentRules(inputs) {
  return Object.fromEntries(Object.entries(inputs).filter(([key]) => key.startsWith(prefix) && key !== shared));
}

if (import.meta.main) {
  const text = readFileSync(config, 'utf8');
  const { inputs } = JSON.parse(text);
  const lines = Object.entries(browserInputs()).map(([key, paths]) => `    "${key}": ${JSON.stringify(paths)},\n`);
  const start = text.indexOf('    ],\n', text.indexOf(`"${shared}":`)) + 7;
  let remaining = text.slice(start);
  for (const key of Object.keys(currentRules(inputs))) {
    if (!remaining.startsWith(`    "${key}": [`)) throw new Error(`Unexpected browser input layout at ${key}`);
    remaining = remaining.slice(remaining.indexOf('\n') + 1);
  }
  writeFileSync(config, text.slice(0, start) + lines.join('') + remaining);
  for (const spec of readdirSync(prefix)) {
    if (spec.endsWith('.e2e.ts') && !(spec in declarations)) console.warn(`Using default installation for ${spec}`);
  }
}
