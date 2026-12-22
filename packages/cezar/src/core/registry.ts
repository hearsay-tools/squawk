/** Process-wide registries register first, seal at boot, then allow normal reads. */
import { collectSecretValues, redactSecrets } from './secret-redaction.ts';

interface RegistryOptions {
  name: string;
  bootHint: string;
}

/** One `withDetachedChecks` call: its own copy of each live table, holding only what the baseline registered. */
interface DetachedScope {
  readonly tables: Map<object, Map<unknown, unknown>>;
  baselineRuns: boolean;
}

let detached: DetachedScope | undefined;

/** Whether `withDetachedChecks` is running. A registry's side table then skips its comparison with live owners. */
export function detachedChecksActive(): boolean { return detached !== undefined; }

/**
 * The table a registry compares with and writes to: `live`, or the detached scope's own copy of
 * it while `withDetachedChecks` runs. A registry with a side table reads and writes it through here.
 */
export function registryTable<K, V>(live: Map<K, V>): Map<K, V> {
  if (!detached) return live;
  let table = detached.tables.get(live);
  if (!table) detached.tables.set(live, table = new Map());
  return table as Map<K, V>;
}

function runSynchronously<T>(fn: () => T): T {
  const result = fn();
  if (typeof (result as { then?: unknown } | null | undefined)?.then === 'function') {
    // Consume a rejection so the refused promise cannot end the process.
    void Promise.resolve(result).catch(() => undefined);
    throw new Error('Detached registry checks must be synchronous: the callback returned a promise.');
  }
  return result;
}

/**
 * Run `fn` with every registry check detached from this process's registrations: a check keeps its
 * shape and reserved-key rules, and skips the comparison with live entries and the sealed state.
 * `baseline` runs first; what it registers in keyed registries reaches no live table, and the
 * checks in `fn` compare with it. Any other registration in the scope throws. Both callbacks must be
 * synchronous (a returned promise throws), and a nested call throws and leaves the outer scope active.
 */
export function withDetachedChecks<T>(fn: () => T, { baseline }: { baseline?: (() => void) | undefined } = {}): T {
  if (detached) throw new Error('Detached registry checks do not nest.');
  const scope: DetachedScope = { tables: new Map(), baselineRuns: true };
  detached = scope;
  try {
    if (baseline) runSynchronously(baseline);
    scope.baselineRuns = false;
    return runSynchronously(fn);
  } finally {
    detached = undefined;
  }
}

function lifecycle({ name, bootHint }: RegistryOptions) {
  let sealed = false;
  return {
    seal() { sealed = true; },
    isSealed: () => sealed,
    assertReadable() {
      if (!sealed) throw new Error(`${name} is unsealed: ${bootHint}`);
    },
    /** A detached scope takes registrations from its baseline only, and only in a keyed registry. */
    assertAttached(keyed = false) {
      if (detached && !(keyed && detached.baselineRuns)) throw new Error(`${name}: nothing may register while detached registry checks run.`);
    },
    assertWritable() {
      if (sealed) throw new Error(`${name} is sealed: register every entry before sealing. ${bootHint}`);
    },
  };
}

/** A keyed registry with passive inspection for cold callers. Returned arrays are snapshots. */
export function createKeyedRegistry<K extends string, V>(options: RegistryOptions & { reservedKeys?: ReadonlySet<string> | readonly string[] }) {
  const state = lifecycle(options);
  const entries = new Map<K, V>();
  const reserved = new Set(options.reservedKeys);
  /** Throws what `register` would throw, without writing. True when the entry is new. */
  function check(key: K, value: V): boolean {
    if (reserved.has(key)) throw new Error(`${options.name}: reserved legacy key '${key}'.`);
    const table = registryTable(entries);
    if (table.has(key)) {
      if (table.get(key) === value) return false;
      throw new Error(`${options.name}: conflicting registration for '${key}'.`);
    }
    if (!detached) state.assertWritable();
    return true;
  }
  return {
    seal: state.seal,
    isSealed: state.isSealed,
    check(key: K, value: V): void { check(key, value); },
    register(key: K, value: V) {
      state.assertAttached(true);
      if (check(key, value)) registryTable(entries).set(key, value);
    },
    get(key: K) { state.assertReadable(); return entries.get(key); },
    has(key: K) { state.assertReadable(); return entries.has(key); },
    values() { state.assertReadable(); return [...entries.values()]; },
    keys() { state.assertReadable(); return [...entries.keys()]; },
    entries() { state.assertReadable(); return [...entries.entries()]; },
    peekKeys: () => [...entries.keys()],
    peekHas: (key: K) => entries.has(key),
  };
}

/** An ordered list that ignores repeated registration of the same reference. */
export function createListRegistry<V>(options: RegistryOptions) {
  const state = lifecycle(options);
  const items: V[] = [];
  return {
    seal: state.seal,
    isSealed: state.isSealed,
    /** Throws what `register` would throw, without writing. */
    check(item: V): void {
      if (detached) return;
      if (!items.some(value => value === item)) state.assertWritable();
    },
    register(item: V) {
      state.assertAttached();
      if (items.some(value => value === item)) return;
      state.assertWritable();
      items.push(item);
    },
    values() { state.assertReadable(); return [...items]; },
  };
}

/** A single registration. Even a sealed slot fails closed when it is empty. */
export function createSingleRegistry<V>(options: RegistryOptions) {
  const state = lifecycle(options);
  let entry: { value: V } | undefined;
  return {
    seal: state.seal,
    isSealed: state.isSealed,
    register(value: V) {
      state.assertAttached();
      if (entry) {
        if (entry.value === value) return;
        throw new Error(`${options.name}: a different value is already registered.`);
      }
      state.assertWritable();
      entry = { value };
    },
    has() { state.assertReadable(); return entry !== undefined; },
    get(): V {
      state.assertReadable();
      if (!entry) throw new Error(`${options.name}: missing registration. ${options.bootHint}`);
      return entry.value;
    },
  };
}

const MAX_PLUGIN_WARNINGS = 256;
const warnedPluginKeys = new Set<string>();

function rememberWarningKey(key: string): boolean {
  if (warnedPluginKeys.has(key)) return false;
  if (warnedPluginKeys.size >= MAX_PLUGIN_WARNINGS) {
    const oldest = warnedPluginKeys.values().next().value;
    if (oldest !== undefined) warnedPluginKeys.delete(oldest);
  }
  warnedPluginKeys.add(key);
  return true;
}

/**
 * Emit one warning per `(place, plugin, id, reason)` for invalid plugin data without leaking
 * raw values. Bounded so long-running hosts never grow unbounded warning sets.
 */
export function warnPluginOnce(
  place: string,
  id: string,
  pluginName: string | undefined,
  reason: string,
): void {
  const owner = pluginName ?? id;
  if (!rememberWarningKey(`invalid\0${place}\0${owner}\0${id}\0${reason}`)) return;
  console.warn(`${place} '${id}' from plugin '${owner}' returned invalid data: ${reason}`);
}

function formatSeamError(error: unknown): string {
  try {
    return error instanceof Error ? error.message : String(error);
  } catch {
    return '[unprintable error]';
  }
}

function warnPluginSeamError(seam: string, id: string, error: unknown, pluginName?: string): void {
  const owner = pluginName ?? id;
  if (!rememberWarningKey(`throw\0${seam}\0${owner}\0${id}`)) return;
  const from = pluginName ? ` (plugin '${pluginName}')` : '';
  try {
    const raw = formatSeamError(error);
    const safe = redactSecrets(raw, collectSecretValues())
      .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
      .trim()
      .slice(0, 240);
    console.warn(`${seam} '${id}' failed${safe ? `: ${safe}` : ''}${from}`);
  } catch {
    console.warn(`${seam} '${id}' failed${from}`);
  }
}

/**
 * Invoke one plugin-registered seam callback through a single error boundary.
 * Logs one redacted warning per throwing provider without exposing secrets and returns `fallback`.
 */
export function runPluginSeam<T>(seam: string, id: string, fn: () => T, fallback: T, pluginName?: string): T {
  try {
    return fn();
  } catch (error) {
    warnPluginSeamError(seam, id, error, pluginName);
    return fallback;
  }
}

/**
 * Invoke one async plugin-registered seam callback through the same redacted error boundary.
 * Catches synchronous throws and rejected promises, logs one redacted warning per throwing provider, and returns `fallback`.
 */
export async function runPluginSeamAsync<T>(
  seam: string,
  id: string,
  fn: () => Promise<T>,
  fallback: T,
  pluginName?: string,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    warnPluginSeamError(seam, id, error, pluginName);
    return fallback;
  }
}

/** Reject `promise` after `timeoutMs` with an unref'd timer so bounded plugin seams never stall requests. */
export function withPluginTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}
