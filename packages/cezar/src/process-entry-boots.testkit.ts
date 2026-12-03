import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  bindsFrom, entryClosures, helperScripts, processEntries, startupCalls, type ProcessEntry,
} from './core/module-imports.testkit.ts';
import { repoRoot } from './lint/source-rule.ts';

/** The shared helper whose `prepareBenchmarkRuntime()` boots a benchmark's process registries. */
export const BENCHMARK_RUNTIME = 'packages/cezar/scripts/benchmark-runtime.ts';

export interface BootedEntry {
  entry: ProcessEntry;
  /** Every repo-relative module the entry reaches, built-module loads included. */
  closure: ReadonlySet<string>;
  /** What the entry calls when it starts (`startupCalls`). */
  calls: string[];
}

/** Every process entry with its closure and its startup calls, the shared helpers left out
 *  (`helperScripts`): a guard reads the entries that start a helper. */
export async function bootedEntries(): Promise<BootedEntry[]> {
  const entries = processEntries(repoRoot);
  const closures = await entryClosures(repoRoot, entries);
  const helpers = helperScripts(entries, closures);
  return entries.filter(entry => !helpers.has(entry.path)).map(entry => ({
    entry, closure: closures.get(entry.path)!, calls: startupCalls(readFileSync(join(repoRoot, entry.path), 'utf8')),
  }));
}

/** Whether `first` is called at startup, and `then` after it. */
export function callsInOrder(calls: readonly string[], first: string, then: string): boolean {
  const at = calls.indexOf(first);
  return at > -1 && calls.indexOf(then, at + 1) > at;
}

/** The boot that seals every process registry at once, if the entry takes one: `cli`, a bin or
 *  main-guard module that starts the CLI, whose dispatch boots (`cli-dispatch.ts`); `boot`, a startup call of `bootRuntime()` or `bootColdCli()`;
 *  `benchmark`, a startup call of `prepareBenchmarkRuntime()` from `benchmark-runtime.ts`. */
export function sharedBoot({ entry, closure, calls }: BootedEntry): 'cli' | 'boot' | 'benchmark' | undefined {
  if (entry.kind !== 'script' && closure.has('packages/cezar/src/cli-dispatch.ts')) return 'cli';
  if (['bootRuntime', 'bootColdCli'].some(name => bindsFrom(entry, name, /(?:^|\/)boot\.[jt]s$/) && calls.includes(name))) return 'boot';
  if (bindsFrom(entry, 'prepareBenchmarkRuntime', /^\.\/benchmark-runtime\.ts$/) && calls.includes('prepareBenchmarkRuntime')) return 'benchmark';
  return undefined;
}

/** The entry loads the bundled runners through the plugin loader with `import()`, then seals them, at startup. */
export function loadsThenSeals({ entry, calls }: Pick<BootedEntry, 'entry' | 'calls'>): boolean {
  return bindsFrom(entry, 'loadBundledRunners', /(?:^|\/)plugin\/loader\.[jt]s$/, true)
    && bindsFrom(entry, 'sealRunners', /(?:^|\/)core\/runner-registry\.[jt]s$/, true)
    && callsInOrder(calls, 'loadBundledRunners', 'sealRunners');
}

const SLOT_MODULE = /(?:^|\/)built-in-run-slots\.[jt]s$/;

/** The entry binds both slot functions from built-in-run-slots and registers, then seals, at startup. */
export function sealsSlots({ entry, calls }: Pick<BootedEntry, 'entry' | 'calls'>): boolean {
  return bindsFrom(entry, 'registerBuiltInRunSlots', SLOT_MODULE) && bindsFrom(entry, 'sealBuiltInRunSlots', SLOT_MODULE)
    && callsInOrder(calls, 'registerBuiltInRunSlots', 'sealBuiltInRunSlots');
}
