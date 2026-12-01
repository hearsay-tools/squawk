/**
 * Shared connected-host admission check and bounded response reader
 * (`packages/cezar/src/features/hosts/admission.ts`, hearsay-tools/squawk#4541).
 *
 * Used by the host gateway, the host task index reader, and host task search so all three enforce
 * the exact same rule: the host is saved in `<config>/hosts.json` with the expected fingerprint,
 * the supervisor tracks that same fingerprint, its state is `connected`, and a live loopback
 * tunnel port is present. An absent supervisor entry is never treated as connected.
 */
import type { HostEntry, HostState } from '@open-mercato/cezar-contract/hosts';
import type { Home } from '../../home/home.ts';
import { getHostById } from './registry.ts';
import { hostEntryFingerprint, type HostRuntimeSnapshot } from './supervisor.ts';

export interface HostAdmissionSupervisor {
  getState(hostId: string): HostRuntimeSnapshot | undefined;
  getTunnelPort?: ((hostId: string) => number | undefined) | undefined;
  getTrackedFingerprint?: ((hostId: string) => string | undefined) | undefined;
}

export type ConnectedHostTunnelResolution =
  | { ok: true; localPort: number }
  | { ok: false; state: HostState; reason: 'fingerprint-mismatch' | 'not-connected' };

export type SavedHostAdmissionResult =
  | { ok: true; entry: HostEntry; localPort: number }
  | {
      ok: false;
      state: HostState;
      reason: 'registry-warning' | 'missing' | 'fingerprint-mismatch' | 'not-connected';
    };

/**
 * Single admission check shared by the gateway, the host task index reader, and host task search:
 * the supervisor must track the same entry fingerprint, report `connected`, and hold a live
 * loopback tunnel port. An absent supervisor entry is never treated as connected.
 */
export function resolveConnectedHostTunnel(
  entry: HostEntry,
  supervisor: HostAdmissionSupervisor | undefined,
): ConnectedHostTunnelResolution {
  if (!supervisor) {
    return { ok: false, state: 'unreachable', reason: 'not-connected' };
  }
  if (supervisor.getTrackedFingerprint) {
    const trackedFingerprint = supervisor.getTrackedFingerprint(entry.id);
    if (trackedFingerprint !== hostEntryFingerprint(entry)) {
      return { ok: false, state: 'unreachable', reason: 'fingerprint-mismatch' };
    }
  }
  const snapshot = supervisor.getState(entry.id);
  const state: HostState = snapshot?.state ?? 'unreachable';
  const localPort = supervisor.getTunnelPort?.(entry.id);
  if (state !== 'connected' || localPort === undefined) {
    return { ok: false, state, reason: 'not-connected' };
  }
  return { ok: true, localPort };
}

/**
 * Verify before issuing any request to a host that it is still saved in `<config>/hosts.json`
 * with `expectedFingerprint`, and that its supervisor tracks the same fingerprint and holds a
 * connected tunnel port.
 */
export function verifySavedHostConnected(
  home: Home,
  hostId: string,
  expectedFingerprint: string,
  supervisor: HostAdmissionSupervisor | undefined,
): SavedHostAdmissionResult {
  const loaded = getHostById(home, hostId);
  if (loaded.httpWarning !== undefined) {
    return { ok: false, state: 'unreachable', reason: 'registry-warning' };
  }
  if (!loaded.host) {
    return { ok: false, state: 'unreachable', reason: 'missing' };
  }
  if (hostEntryFingerprint(loaded.host) !== expectedFingerprint) {
    return { ok: false, state: 'unreachable', reason: 'fingerprint-mismatch' };
  }
  const resolved = resolveConnectedHostTunnel(loaded.host, supervisor);
  if (!resolved.ok) return resolved;
  return { ok: true, entry: loaded.host, localPort: resolved.localPort };
}

/**
 * Read a response body as UTF-8 text up to `maxBytes`. Cancels the stream and returns `undefined`
 * if `Content-Length` or streamed bytes exceed `maxBytes`, or if the stream errors/aborts.
 */
export async function readResponseTextBounded(res: Response, maxBytes: number): Promise<string | undefined> {
  const declaredLength = res.headers.get('content-length')?.trim();
  if (declaredLength !== undefined && /^\d+$/.test(declaredLength) && Number(declaredLength) > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    return undefined;
  }
  if (!res.body) return undefined;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      totalBytes += next.value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(next.value);
    }
  } catch {
    await reader.cancel().catch(() => undefined);
    return undefined;
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}
