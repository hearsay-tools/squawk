/**
 * Saved remote host registry (`<config>/hosts.json`, mode `0600` via `HomeStore`).
 *
 * Every read parses the file fresh so multiple cockpits sharing one home stay in sync without
 * restart. Every write parses the file inside the `HomeStore` write lock first and refuses to
 * overwrite a file that cannot be parsed (spec § Architecture 1, Lock and ownership cases).
 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  createHostInputSchema,
  hostEntrySchema,
  hostIdSchema,
  hostsRegistryFileSchema,
  slugHostId,
  updateHostInputSchema,
  type HostEntry,
} from '@hearsay-tools/squawk/plugin/contract/hosts';
import type { Home } from '../../home/home.ts';
import { HomeOutsideWriteError, HomeStore, readHomeFile, replaceRebuiltState } from '../../home/store.ts';
import { SAVED_HOST_PROJECTS_FILE, nextSavedHostProjects, readSavedHostProjects, withSavedDetails, type HostProjectsRead } from './saved-projects.ts';

export type HostsRegistryErrorCode =
  | 'corrupt'
  | 'changed'
  | 'duplicate'
  | 'not_found'
  | 'outside_write'
  | 'invalid_input';

export class HostsRegistryError extends Error {
  readonly code: HostsRegistryErrorCode;

  constructor(code: HostsRegistryErrorCode, message: string) {
    super(message);
    this.name = 'HostsRegistryError';
    this.code = code;
  }
}

export interface HostsRegistryReadResult {
  hosts: HostEntry[];
  path: string;
  /** Operator-facing warning (includes path details for CLI output). */
  warning?: string;
  /** Path-free warning safe for HTTP responses across local and hosted sessions. */
  httpWarning?: string;
}

export interface AddHostInput {
  sshAlias: string;
  id?: string | undefined;
  label?: string | undefined;
  port?: number | undefined;
  now?: Date | undefined;
}

export interface UpdateHostPatch {
  label?: string | undefined;
  sshAlias?: string | undefined;
  port?: number | null | undefined;
}

function parseRawHostsContent(
  content: string,
  path: string,
): { ok: true; hosts: HostEntry[] } | { ok: false; warning: string; httpWarning: string } {
  let decoded: unknown;
  try {
    decoded = JSON.parse(content);
  } catch {
    return {
      ok: false,
      warning: `Could not parse ${path}: invalid JSON; no hosts were loaded.`,
      httpWarning: 'hosts.json could not be parsed; no hosts were loaded.',
    };
  }
  const parsed = hostsRegistryFileSchema.safeParse(decoded);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => (issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message))
      .join('; ');
    return {
      ok: false,
      warning: `Could not parse ${path}: ${detail}; no hosts were loaded.`,
      httpWarning: 'hosts.json contains invalid host entries; no hosts were loaded.',
    };
  }
  return { ok: true, hosts: parsed.data.hosts };
}

/**
 * Read `<config>/hosts.json` fresh from disk.
 * - Missing file: returns empty host list with no warning and writes nothing.
 * - Unreadable or unparseable file: returns empty host list with a warning; never modifies disk.
 */
export function readHostsRegistry(home: Home): HostsRegistryReadResult {
  const path = home.hosts;
  let content: string;
  try {
    content = readHomeFile(path, home);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { hosts: [], path };
    }
    const detail = error instanceof Error ? error.message : String(error);
    return {
      hosts: [],
      path,
      warning: `Could not read ${path}: ${detail}; no hosts were loaded.`,
      httpWarning: 'hosts.json could not be read; no hosts were loaded.',
    };
  }
  const parsed = parseRawHostsContent(content, path);
  if (!parsed.ok) {
    return { hosts: [], path, warning: parsed.warning, httpWarning: parsed.httpWarning };
  }
  return { hosts: parsed.hosts, path };
}

/** Read one host entry fresh from disk before acting on it. */
export function getHostById(home: Home, id: string): {
  host?: HostEntry;
  warning?: string;
  httpWarning?: string;
} {
  const loaded = readHostsRegistry(home);
  const host = loaded.hosts.find((entry) => entry.id === id);
  return {
    ...(host !== undefined ? { host } : {}),
    ...(loaded.warning !== undefined ? { warning: loaded.warning } : {}),
    ...(loaded.httpWarning !== undefined ? { httpWarning: loaded.httpWarning } : {}),
  };
}

/** Parse `<config>/hosts.json` inside a write lock, throwing `corrupt` instead of overwriting. */
function readHostsForWrite(home: Home): HostEntry[] {
  const path = home.hosts;
  let content: string;
  try {
    content = readHomeFile(path, home);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    const detail = error instanceof Error ? error.message : String(error);
    throw new HostsRegistryError('corrupt', `Refusing to overwrite unreadable ${path}: ${detail}`);
  }
  const parsed = parseRawHostsContent(content, path);
  if (!parsed.ok) {
    throw new HostsRegistryError('corrupt', `Refusing to overwrite ${path}: ${parsed.warning}`);
  }
  return parsed.hosts;
}

function writeHostsTransaction<T>(
  home: Home,
  mutate: (hosts: HostEntry[]) => { next?: HostEntry[] | undefined; result: T },
  afterWrite?: (hosts: HostEntry[]) => void,
): T {
  const store = new HomeStore(home);
  try {
    return store.transaction(() => {
      const current = readHostsForWrite(home);
      const { next, result } = mutate(current);
      if (next !== undefined) {
        store.writeJson(home.hosts, { hosts: next });
        afterWrite?.(next);
      }
      return result;
    }, [home.hosts]);
  } catch (error) {
    if (error instanceof HostsRegistryError) throw error;
    if (error instanceof HomeOutsideWriteError) {
      throw new HostsRegistryError('outside_write', error.message);
    }
    throw error;
  }
}

/** Call it with the `hosts.json` lock held. A home that cannot be written keeps no list. */
function writeSavedHostProjects(home: Home, hosts: readonly HostEntry[], reads: readonly HostProjectsRead[]): void {
  const next = nextSavedHostProjects(home, hosts, reads);
  if (next === undefined) return;
  try {
    replaceRebuiltState(home, SAVED_HOST_PROJECTS_FILE, next);
  } catch {
    // The host's state still shows without it.
  }
}

/** Add a new SSH host entry to `<config>/hosts.json` via `HomeStore` (mode `0600`). */
export function addHost(home: Home, input: AddHostInput): HostEntry {
  const validated = createHostInputSchema.safeParse({
    sshAlias: input.sshAlias,
    ...(input.id !== undefined ? { id: input.id } : {}),
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(input.port !== undefined ? { port: input.port } : {}),
  });
  if (!validated.success) {
    const detail = validated.error.issues.map((issue) => issue.message).join('; ');
    throw new HostsRegistryError('invalid_input', detail);
  }
  const id = validated.data.id ?? slugHostId(validated.data.sshAlias);
  const label = validated.data.label ?? validated.data.sshAlias;
  const entry = hostEntrySchema.parse({
    id,
    label,
    kind: 'ssh',
    sshAlias: validated.data.sshAlias,
    ...(validated.data.port !== undefined ? { port: validated.data.port } : {}),
    addedAt: (input.now ?? new Date()).toISOString(),
  });

  return writeHostsTransaction(home, (hosts) => {
    if (hosts.some((existing) => existing.id === entry.id)) {
      throw new HostsRegistryError('duplicate', `Host "${entry.id}" already exists.`);
    }
    return { next: [...hosts, entry], result: entry };
  });
}

/** Stable across supervisor transitions, not across edits or replacement. */
export function hostRevision(entry: HostEntry): string {
  const { id, addedAt, sshAlias, port, label, installId } = entry;
  return `"${createHash('sha256').update(JSON.stringify([id, addedAt, sshAlias, port, label, installId])).digest('hex')}"`;
}

export function checkHostRevision(entry: HostEntry, expected: string | undefined): void {
  if (expected !== undefined && expected !== hostRevision(entry)) {
    throw new HostsRegistryError('changed', 'This connection changed. Check its details and try again.');
  }
}

/** Update an existing host entry's label, SSH alias, or pinned port (`port: null` clears it). */
export function updateHost(home: Home, id: string, patch: UpdateHostPatch, revision?: string): HostEntry {
  const validId = hostIdSchema.safeParse(id);
  if (!validId.success) {
    throw new HostsRegistryError('invalid_input', validId.error.issues[0]?.message ?? `invalid host id "${id}"`);
  }
  const validPatch = updateHostInputSchema.safeParse(patch);
  if (!validPatch.success) {
    const detail = validPatch.error.issues.map((issue) => issue.message).join('; ');
    throw new HostsRegistryError('invalid_input', detail);
  }

  return writeHostsTransaction(home, (hosts) => {
    const index = hosts.findIndex((existing) => existing.id === validId.data);
    if (index === -1) {
      throw new HostsRegistryError('not_found', `Host "${validId.data}" was not found.`);
    }
    const existing = hosts[index]!;
    checkHostRevision(existing, revision);
    const nextPort = validPatch.data.port === null
      ? undefined
      : (validPatch.data.port ?? existing.port);
    const updated = hostEntrySchema.parse({
      id: existing.id,
      label: validPatch.data.label ?? existing.label,
      kind: existing.kind,
      sshAlias: validPatch.data.sshAlias ?? existing.sshAlias,
      ...(existing.installId !== undefined ? { installId: existing.installId } : {}),
      ...(nextPort !== undefined ? { port: nextPort } : {}),
      addedAt: existing.addedAt,
    });
    const next = [...hosts];
    next[index] = updated;
    return { next, result: updated };
  });
}

/** Remove a saved host entry by id. Refuses to overwrite a corrupt `hosts.json`. */
export function removeHost(home: Home, id: string, revision?: string): HostEntry {
  const validId = hostIdSchema.safeParse(id);
  if (!validId.success) {
    throw new HostsRegistryError('invalid_input', validId.error.issues[0]?.message ?? `invalid host id "${id}"`);
  }

  return writeHostsTransaction(home, (hosts) => {
    const existing = hosts.find((entry) => entry.id === validId.data);
    if (!existing) {
      throw new HostsRegistryError('not_found', `Host "${validId.data}" was not found.`);
    }
    checkHostRevision(existing, revision);
    const next = hosts.filter((entry) => entry.id !== validId.data);
    return { next, result: existing };
  }, (next) => writeSavedHostProjects(home, next, []));
}

/**
 * Save the project lists just read from connected hosts, for when they are offline. A host removed
 * or edited since its read is skipped. Never throws: a home that cannot be written keeps no list.
 */
export function saveHostProjects(home: Home, reads: readonly HostProjectsRead[]): void {
  const saved = readSavedHostProjects(home, reads.map((read) => read.entry));
  if (reads.every(({ entry, projects }) => {
    const last = saved.get(entry.id);
    return isDeepStrictEqual(last, withSavedDetails(projects, last));
  })) return;
  try {
    writeHostsTransaction(home, (hosts) => {
      const current = reads.filter(({ entry }) => hosts.some((host) => host.id === entry.id && entryMatchesExpected(host, entry)));
      writeSavedHostProjects(home, hosts, current);
      return { result: undefined };
    });
  } catch {
    // An unreadable registry, a busy lock or a read-only home: the next read saves it.
  }
}

export interface ExpectedHostEntryIdentity {
  readonly sshAlias: string;
  readonly port?: number | undefined;
  readonly addedAt: string;
}

export type RecordHostInstallIdResult =
  | { status: 'recorded'; entry: HostEntry }
  | { status: 'matched'; entry: HostEntry }
  | { status: 'mismatch'; existingInstallId: string; entry: HostEntry }
  | { status: 'stale'; entry: HostEntry }
  | { status: 'not_found' };

function entryMatchesExpected(entry: HostEntry, expected: ExpectedHostEntryIdentity): boolean {
  return entry.sshAlias === expected.sshAlias
    && entry.port === expected.port
    && entry.addedAt === expected.addedAt;
}

/**
 * Atomically record the remote home's `installId` at the first verified connect.
 * Never overwrites an existing different `installId`; reports `mismatch` instead so the caller
 * refuses the host with `identity-changed` (spec § Architecture 1). When `expected` is provided,
 * rejects concurrent edits to `sshAlias`, `port`, or `addedAt` with `stale` without writing.
 */
export function recordHostInstallId(
  home: Home,
  id: string,
  installId: string,
  expected?: ExpectedHostEntryIdentity,
): RecordHostInstallIdResult {
  const validId = hostIdSchema.safeParse(id);
  if (!validId.success) {
    throw new HostsRegistryError('invalid_input', validId.error.issues[0]?.message ?? `invalid host id "${id}"`);
  }
  const trimmed = installId.trim();
  if (trimmed.length === 0 || trimmed.length > 128) {
    throw new HostsRegistryError('invalid_input', 'installId must be 1–128 characters');
  }

  return writeHostsTransaction(home, (hosts): { next?: HostEntry[] | undefined; result: RecordHostInstallIdResult } => {
    const index = hosts.findIndex((entry) => entry.id === validId.data);
    if (index === -1) return { result: { status: 'not_found' } };
    const existing = hosts[index]!;
    if (expected && !entryMatchesExpected(existing, expected)) {
      return { result: { status: 'stale', entry: existing } };
    }
    if (existing.installId !== undefined) {
      if (existing.installId === trimmed) {
        return { result: { status: 'matched', entry: existing } };
      }
      return { result: { status: 'mismatch', existingInstallId: existing.installId, entry: existing } };
    }
    const updated = hostEntrySchema.parse({ ...existing, installId: trimmed });
    const next = [...hosts];
    next[index] = updated;
    return { next, result: { status: 'recorded', entry: updated } };
  });
}
