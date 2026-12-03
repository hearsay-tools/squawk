import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  bindsFrom, entryClosures, helperScripts, processEntries, startupCalls, type ProcessEntry, type StartupCall,
} from './core/module-imports.testkit.ts';
import { repoRoot } from './lint/source-rule.ts';

/** The shared helper whose `prepareBenchmarkRuntime()` boots a benchmark's process registries. */
export const BENCHMARK_RUNTIME = 'packages/cezar/scripts/benchmark-runtime.ts';

export interface BootedEntry {
  entry: ProcessEntry;
  /** Every repo-relative module the entry reaches, built-module loads included. */
  closure: ReadonlySet<string>;
  /** What the entry calls when it starts (`startupCalls`). */
  calls: StartupCall[];
}

/** Every process entry with its closure and its startup calls, the shared helpers left out
 *  (`helperScripts`): a guard reads the entries that start a helper. */
export async function bootedEntries(root = repoRoot): Promise<BootedEntry[]> {
  const entries = processEntries(root);
  const closures = await entryClosures(root, entries);
  const helpers = helperScripts(entries, closures);
  return entries.filter(entry => !helpers.has(entry.path)).map(entry => ({
    entry, closure: closures.get(entry.path)!, calls: startupCalls(readFileSync(join(root, entry.path), 'utf8')),
  }));
}

/** Whether `first` is called at startup, awaited when `awaitFirst` is set, and `then` after it. */
export function callsInOrder(calls: readonly StartupCall[], first: string, then: string, awaitFirst = false): boolean {
  const at = calls.findIndex(({ name, awaited }) => name === first && (awaited || !awaitFirst));
  return at > -1 && calls.slice(at + 1).some(({ name }) => name === then);
}

/** The boot that seals every process registry at once, if the entry takes one: `cli`, a bin or
 *  main-guard module that starts the CLI, whose dispatch boots (`cli-dispatch.ts`); `boot`, an awaited
 *  startup call of `bootRuntime()` (`bootColdCli()` seals only the command table, so it is no boot here);
 *  `benchmark`, a startup call of `prepareBenchmarkRuntime()` from `benchmark-runtime.ts`. */
export function sharedBoot({ entry, closure, calls }: BootedEntry): 'cli' | 'boot' | 'benchmark' | undefined {
  if (entry.kind !== 'script' && closure.has('packages/cezar/src/cli-dispatch.ts')) return 'cli';
  if (bindsFrom(entry, 'bootRuntime', /(?:^|\/)boot\.[jt]s$/) && calls.some(({ name, awaited }) => name === 'bootRuntime' && awaited)) return 'boot';
  if (bindsFrom(entry, 'prepareBenchmarkRuntime', /^\.\/benchmark-runtime\.ts$/) && calls.some(({ name }) => name === 'prepareBenchmarkRuntime')) return 'benchmark';
  return undefined;
}

/** The entry loads the bundled runners through the plugin loader with `import()`, awaits the load, then
 *  seals them, at startup. An unawaited load races the plugin registration the seal closes. */
export function loadsThenSeals({ entry, calls }: Pick<BootedEntry, 'entry' | 'calls'>): boolean {
  return bindsFrom(entry, 'loadBundledRunners', /(?:^|\/)plugin\/loader\.[jt]s$/, true)
    && bindsFrom(entry, 'sealRunners', /(?:^|\/)core\/runner-registry\.[jt]s$/, true)
    && callsInOrder(calls, 'loadBundledRunners', 'sealRunners', true);
}

const SLOT_MODULE = /(?:^|\/)built-in-run-slots\.[jt]s$/;

/** The entry binds both slot functions from built-in-run-slots and registers, then seals, at startup. */
export function sealsSlots({ entry, calls }: Pick<BootedEntry, 'entry' | 'calls'>): boolean {
  return bindsFrom(entry, 'registerBuiltInRunSlots', SLOT_MODULE) && bindsFrom(entry, 'sealBuiltInRunSlots', SLOT_MODULE)
    && callsInOrder(calls, 'registerBuiltInRunSlots', 'sealBuiltInRunSlots');
}
