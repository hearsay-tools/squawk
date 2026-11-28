/**
 * Capability registry for bundled features and plugins (hearsay-tools/squawk#4443).
 * Follows the register → seal → read lifecycle of `core/registry.ts`. Registered capabilities are
 * evaluated per request in `server/capabilities.ts` and exposed under `/api/v1/health`.
 */
import type { Home } from '../home/home.ts';
import { createKeyedRegistry } from './registry.ts';

/** Core capability keys owned by `server/capabilities.ts`; plugins may not shadow them. */
export const CORE_CAPABILITY_NAMES: ReadonlySet<string> = new Set([
  'localHandoff',
  'settingsAdmin',
  'remoteSettingsAdmin',
  'preview',
  'tokenMetrics',
  'tokenUsageMetrics',
  'costMetrics',
]);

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

/** Throws what `registerCapability` would throw, without writing. */
export function checkCapabilityRegistration(capability: CapabilityDefinition): void {
  checkShape(capability);
  capabilities.check(capability.name, capability);
}

export function registerCapability(capability: CapabilityDefinition): void {
  checkCapabilityRegistration(capability);
  capabilities.register(capability.name, capability);
}

export function sealCapabilities(): void { capabilities.seal(); }

/** Whether the registry is sealed. Never throws. */
export function capabilitiesSealed(): boolean { return capabilities.isSealed(); }

/** Registered capabilities in registration order. Throws until sealed. */
export function registeredCapabilities(): CapabilityDefinition[] {
  return capabilities.values();
}
