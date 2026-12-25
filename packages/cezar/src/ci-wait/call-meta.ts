import type { AgentToolCallMeta } from '../core/agent-runner.ts';

/**
 * How a tool call's runner metadata reaches the owning session (hearsay-tools/squawk#5865): the
 * adapter in the agent's process sends it as a request header, apart from the model's arguments.
 */
export const CALL_META_HEADER = 'x-squawk-call-meta';
/** Below Node's 16 KiB limit for all request headers together. */
const HEADER_LIMIT = 8_192;
const STRING_LIMIT = 256;

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const isScalar = (value: unknown): boolean => typeof value === 'number' || typeof value === 'boolean' || (typeof value === 'string' && value.length <= STRING_LIMIT);
const scalars = (value: Record<string, unknown>) => Object.entries(value).filter(([, entry]) => isScalar(entry));

/** The scalars of the metadata and of the objects directly in it; undefined when none fits. */
export function encodeCallMeta(meta: unknown): string | undefined {
  if (!isObject(meta)) return undefined;
  const kept = Object.entries(meta).flatMap(([key, value]): [string, unknown][] => {
    if (!isObject(value)) return isScalar(value) ? [[key, value]] : [];
    const inner = scalars(value);
    return inner.length ? [[key, Object.fromEntries(inner)]] : [];
  });
  if (!kept.length) return undefined;
  const header = encodeURIComponent(JSON.stringify(Object.fromEntries(kept)));
  return header.length <= HEADER_LIMIT ? header : undefined;
}

export function decodeCallMeta(header: string | undefined): AgentToolCallMeta | undefined {
  if (!header) return undefined;
  try {
    const meta: unknown = JSON.parse(decodeURIComponent(header));
    return isObject(meta) ? meta : undefined;
  } catch { return undefined; }
}
