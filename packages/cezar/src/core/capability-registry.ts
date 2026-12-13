/**
 * Capability registry for bundled features and plugins (hearsay-tools/squawk#4443).
 * Follows the register → seal → read lifecycle of `core/registry.ts`. Registered capabilities are
 * evaluated per request in `server/capabilities.ts` and exposed under `/api/v1/health`.
 */
import type { Home } from '../home/home.ts';
import { productEnvEntries } from './product-env.ts';
import { createKeyedRegistry } from './registry.ts';

/** Core capability keys owned by `server/capabilities.ts`; plugins may not shadow them. */
export const CORE_CAPABILITY_NAMES: ReadonlySet<string> = new Set([
  'localHandoff',
  'settingsAdmin',
  'remoteSettingsAdmin',
  'tokenMetrics',
  'tokenUsageMetrics',
  'costMetrics',
]);

/**
 * Capabilities a bundled feature owns, by capability name → feature folder id. Only that bundled
 * folder may register the name, so an unrelated plugin cannot turn the feature's UI on. While the
 * feature is absent health answers `preview: false` and omits `activity`.
 */
export const FEATURE_CAPABILITY_OWNERS: ReadonlyMap<string, string> = new Map([['preview', 'preview'], ['activity', 'activity']]);

/**
 * The env suffix that carries a reserved feature capability to every agent child, as the effective
 * `1` or `0` under both prefixes. An absent feature is `0`: an omitted bit would turn the feature
 * back on in a default-on child.
 */
export const FEATURE_CAPABILITY_ENV: ReadonlyMap<string, string> = new Map([['preview', 'PREVIEW']]);

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface CapabilityContext {
  readonly env: NodeJS.ProcessEnv;
  readonly bindHost?: string | undefined;
  readonly port?: number | undefined;
  readonly home?: Home | undefined;
}

export interface CapabilityDefinition {
  readonly name: string;
  evaluate(context: CapabilityContext): boolean;
}

const capabilities = createKeyedRegistry<string, CapabilityDefinition>({
  name: 'Capabilities',
  bootHint: 'register every capability, then call sealCapabilities() at the runtime boot boundary (boot.ts), or import a testkit that seals it.',
});
const bundled = new Set<string>();

/** Record that a capability was contributed by a bundled plugin so evaluation fails closed. */
export function markBundledCapability(name: string): void { bundled.add(name); }

/** Whether `name` was contributed by a bundled plugin. */
export function isBundledCapability(name: string): boolean { return bundled.has(name); }

function checkShape(capability: CapabilityDefinition): void {
  if (typeof capability !== 'object' || capability === null) {
    throw new Error('Capabilities: a capability definition must be an object.');
  }
  if (typeof capability.name !== 'string' || capability.name.length === 0 || FORBIDDEN_KEYS.has(capability.name)) {
    throw new Error(`Capabilities: invalid name ${JSON.stringify(capability.name)}.`);
  }
  if (CORE_CAPABILITY_NAMES.has(capability.name)) {
    throw new Error(`Capabilities: '${capability.name}' is reserved for core.`);
  }
  if (typeof capability.evaluate !== 'function') {
    throw new Error(`Capabilities: '${capability.name}' evaluate must be a function.`);
  }
  if (capability.evaluate.constructor?.name === 'AsyncFunction') {
    throw new Error(`Capabilities: '${capability.name}' evaluate must be synchronous.`);
  }
}

function checkOwner(capability: CapabilityDefinition, bundledFeature: string | undefined): void {
  const owner = FEATURE_CAPABILITY_OWNERS.get(capability.name);
  if (owner !== undefined && owner !== bundledFeature) {
    throw new Error(`Capabilities: '${capability.name}' is reserved for the bundled ${owner} feature.`);
  }
}

/** Throws what `registerCapability` would throw, without writing. `bundledFeature` names the
 *  bundled feature folder that registers it, if any. */
export function checkCapabilityRegistration(capability: CapabilityDefinition, bundledFeature?: string): void {
  checkShape(capability);
  checkOwner(capability, bundledFeature);
  capabilities.check(capability.name, capability);
}

export function registerCapability(capability: CapabilityDefinition, bundledFeature?: string): void {
  checkCapabilityRegistration(capability, bundledFeature);
  capabilities.register(capability.name, capability);
}

export function sealCapabilities(): void { capabilities.seal(); }

/** Whether the registry is sealed. Never throws. */
export function capabilitiesSealed(): boolean { return capabilities.isSealed(); }

/**
 * Each reserved feature capability's effective bit for a child env (`FEATURE_CAPABILITY_ENV`).
 * A capability that is absent or fails to evaluate is `0`. Empty until the registry is sealed:
 * before boot nothing knows which features are present.
 */
export function featureCapabilityEnv(context: CapabilityContext): Record<string, string> {
  if (!capabilities.isSealed()) return {};
  const env: Record<string, string> = {};
  for (const [name, suffix] of FEATURE_CAPABILITY_ENV) {
    let on = false;
    try { on = capabilities.get(name)?.evaluate(context) === true; } catch { on = false; }
    Object.assign(env, productEnvEntries(suffix, on ? '1' : '0'));
  }
  return env;
}

/** Registered capabilities in registration order. Throws until sealed. */
export function registeredCapabilities(): CapabilityDefinition[] {
  return capabilities.values();
}
