import { z } from 'zod';
import { packageRequestSchema, packageTargetSchema, pluginsInstalledResponseSchema } from './plugin-management.ts';
import { MARKETPLACE_QUERY_MAX } from './plugin-marketplace.ts';
export { packageTargetSchema, parsePluginInstallSource, pluginIdSchema, pluginOperationSchema, pluginsInstalledResponseSchema } from './plugin-management.ts';
export { pluginMarketplaceResponseSchema } from './plugin-marketplace.ts';
import { projectSignalSchema } from './project-signal.ts';
import { projectListEntrySchema } from './projects.ts';
import {
  processUsageSchema,
  referenceStatusesByProjectSchema,
  runIndexEntrySchema,
  runSummarySchema,
} from './runs.ts';

/**
 * Multi-host cockpit contract (`packages/contract/src/hosts.ts`, spec
 * `.ai/specs/2026-11-30-multi-host-cockpit.md`, epic hearsay-tools/squawk#4536).
 *
 * Node-free by construction — `zod` only. S3 widens `HOST_STATES` and `hostStateSchema`; S4 and
 * S5 add project and index schemas alongside these exports without rewriting them.
 */

/** Host id grammar: 1–32 lowercase alphanumeric characters or hyphens, starting with `[a-z0-9]`. */
export const HOST_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** Reserved id for the local server; never allowed as a saved remote host id. */
export const LOCAL_HOST_ID = 'local';

/**
 * Host ids reserved for static sub-routes under `/api/v1/hosts/*`.
 * Enforced on `hsq host add` and `POST /api/v1/hosts` only (`createHostInputSchema`);
 * `hostIdSchema` and `hostEntrySchema` stay unchanged so saved `hosts.json` files stay readable.
 */
export const RESERVED_HOST_ROUTE_IDS = ['projects', 'runs-index', 'runs-search', 'signals'] as const;
const RESERVED_HOST_ROUTE_ID_SET: ReadonlySet<string> = new Set(RESERVED_HOST_ROUTE_IDS);

/** Control characters (C0 + DEL), refused in SSH aliases and labels. */
const CONTROL_CHARS_PATTERN = /[\u0000-\u001f\u007f]/;

/** Whitespace, wildcards, and negated pattern characters refused in SSH aliases. */
const INVALID_SSH_ALIAS_CHARS = /[\s*?![\]\\'"`]/;

export const hostIdSchema = z
  .string()
  .regex(HOST_ID_PATTERN, 'host id must match ^[a-z0-9][a-z0-9-]{0,31}$')
  .refine((value) => value !== LOCAL_HOST_ID, {
    message: `host id "${LOCAL_HOST_ID}" is reserved`,
  });
export type HostId = z.infer<typeof hostIdSchema>;

/** Host id schema for creating a new host (`hsq host add` and `POST /api/v1/hosts`). */
export const createHostIdSchema = hostIdSchema.superRefine((value, ctx) => {
  if (RESERVED_HOST_ROUTE_ID_SET.has(value)) {
    ctx.addIssue({
      code: 'custom',
      message: `host id "${value}" is reserved`,
    });
  }
});

export const hostLabelSchema = z
  .string()
  .trim()
  .min(1, 'label must not be empty')
  .max(255, 'label must be at most 255 characters')
  .refine((value) => !CONTROL_CHARS_PATTERN.test(value), {
    message: 'label must not contain control characters',
  });

export const hostSshAliasSchema = z
  .string()
  .min(1, 'sshAlias must not be empty')
  .max(255, 'sshAlias must be at most 255 characters')
  .refine((value) => !CONTROL_CHARS_PATTERN.test(value), {
    message: 'sshAlias must not contain control characters',
  })
  .refine((value) => !INVALID_SSH_ALIAS_CHARS.test(value), {
    message: 'sshAlias must not contain whitespace, quotes, or wildcard characters',
  })
  .refine((value) => !value.startsWith('-'), {
    message: 'sshAlias must not start with "-"',
  });

export const hostPortSchema = z
  .number()
  .int('port must be an integer')
  .min(1, 'port must be between 1 and 65535')
  .max(65_535, 'port must be between 1 and 65535');

/** Derive the default host id from an SSH alias (lowercased, non-alphanumeric runs to `-`, max 32). */
export function slugHostId(sshAlias: string): string {
  return sshAlias
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32)
    .replace(/-+$/g, '');
}

/**
 * Host states (spec § 6, hearsay-tools/squawk#4539).
 */
export const HOST_STATES = [
  'connecting',
  'connected',
  'unreachable',
  'needs-node',
  'version-mismatch',
  'not-hosted',
  'identity-changed',
  'several-servers',
  'paused',
  'cannot-persist',
] as const;
export const hostStateSchema = z.enum(HOST_STATES);
export type HostState = z.infer<typeof hostStateSchema>;

/** Default unreachable reason before the supervisor has connected to a host. */
export const HOST_NOT_CONNECTED_REASON = 'not connected yet';

/** Saved host entry in `<config>/hosts.json` (spec § Architecture 1). */
export const hostEntrySchema = z.object({
  id: hostIdSchema,
  label: hostLabelSchema,
  kind: z.literal('ssh'),
  sshAlias: hostSshAliasSchema,
  installId: z.string().min(1).max(128).optional(),
  port: hostPortSchema.optional(),
  addedAt: z.iso.datetime(),
});
export type HostEntry = z.infer<typeof hostEntrySchema>;

/** On-disk `<config>/hosts.json` document. Rejects invalid entries and duplicate host ids. */
export const hostsRegistryFileSchema = z
  .object({
    hosts: z.array(hostEntrySchema),
  })
  .superRefine((data, ctx) => {
    const seen = new Set<string>();
    for (const [index, entry] of data.hosts.entries()) {
      if (seen.has(entry.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['hosts', index, 'id'],
          message: `duplicate host id "${entry.id}"`,
        });
      }
      seen.add(entry.id);
    }
  });
export type HostsRegistryFile = z.infer<typeof hostsRegistryFileSchema>;

/**
 * Host item returned by `GET /api/v1/hosts` and host mutation responses.
 * Non-`settingsAdmin` sessions receive `id`, `label` and `state` ONLY; `reason`, `kind`,
 * `sshAlias`, `installId`, `port` and `addedAt` appear only for `settingsAdmin` (because `reason`
 * can carry the first line of `ssh` stderr in S3+, which can name the machine behind the alias).
 */
export const hostSummarySchema = z.object({
  id: hostIdSchema,
  label: hostLabelSchema,
  state: hostStateSchema,
  /** Admin-only concurrency token for If-Match, and the current supervisor connection. */
  revision: z.string().optional(),
  remoteVersion: z.string().optional(),
  connectionId: z.uuid().optional(),
  connectedAt: z.string().optional(),
  reason: z.string().optional(),
  kind: z.literal('ssh').optional(),
  sshAlias: hostSshAliasSchema.optional(),
  installId: z.string().min(1).max(128).optional(),
  port: hostPortSchema.optional(),
  addedAt: z.iso.datetime().optional(),
});
export type HostSummary = z.infer<typeof hostSummarySchema>;

/**
 * `GET /api/v1/hosts`.
 * `sshSuggestions` (read-only aliases from `~/.ssh/config`) is present ONLY when the session has
 * `settingsAdmin`. `warning` is present when `<config>/hosts.json` cannot be parsed.
 */
export const hostsListResponseSchema = z.object({
  hosts: z.array(hostSummarySchema),
  warning: z.string().optional(),
  sshSuggestions: z.array(hostSshAliasSchema).optional(),
});
export type HostsListResponse = z.infer<typeof hostsListResponseSchema>;

/** Path parameter schema for `/api/v1/hosts/:id`. */
export const hostRouteParamsSchema = z.object({
  id: hostIdSchema,
});
export type HostRouteParams = z.infer<typeof hostRouteParamsSchema>;

/** `POST /api/v1/hosts` request body (`settingsAdmin` required). */
export const createHostInputSchema = z
  .object({
    sshAlias: hostSshAliasSchema,
    id: createHostIdSchema.optional(),
    label: hostLabelSchema.optional(),
    port: hostPortSchema.optional(),
  })
  .strict()
  .superRefine((data, ctx) => {
    if (data.id !== undefined) return;
    const derived = slugHostId(data.sshAlias);
    const parsed = createHostIdSchema.safeParse(derived);
    if (!parsed.success) {
      ctx.addIssue({
        code: 'custom',
        path: ['id'],
        message: parsed.error.issues[0]?.message ?? `cannot derive valid host id from "${data.sshAlias}"; provide id explicitly`,
      });
    }
  });
export type CreateHostInput = z.infer<typeof createHostInputSchema>;

/** `PATCH /api/v1/hosts/:id` request body (`settingsAdmin` required). `port: null` clears a pinned port. */
export const updateHostInputSchema = z
  .object({
    label: hostLabelSchema.optional(),
    sshAlias: hostSshAliasSchema.optional(),
    port: hostPortSchema.nullable().optional(),
  })
  .strict()
  .refine(
    (data) => data.label !== undefined || data.sshAlias !== undefined || data.port !== undefined,
    { message: 'at least one of label, sshAlias, or port must be provided' },
  );
export type UpdateHostInput = z.infer<typeof updateHostInputSchema>;

/** `POST /api/v1/hosts` (201) and `PATCH /api/v1/hosts/:id` (200) response. */
export const hostResponseSchema = z.object({
  host: hostSummarySchema,
});
export type HostResponse = z.infer<typeof hostResponseSchema>;

/** `DELETE /api/v1/hosts/:id` (200) response. */
export const removeHostResponseSchema = z.object({
  removed: z.literal(true),
  id: hostIdSchema,
});
export type RemoveHostResponse = z.infer<typeof removeHostResponseSchema>;

/** Starter install id (a main Squawk home's `installId`); excludes shell/systemd metacharacters. */
export const hostStarterInstallIdSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/,
    'starterInstallId must be 1–128 alphanumeric, dot, underscore, or hyphen characters',
  );
export type HostStarterInstallId = z.infer<typeof hostStarterInstallIdSchema>;

/** Persistence-checked start methods for remote `hsq serve` (spec § Architecture 2 step 3). */
export const hostServerStartMethodSchema = z.enum(['systemd-user', 'detached']);
export type HostServerStartMethod = z.infer<typeof hostServerStartMethodSchema>;

/** Phase of a start claim row in `<state>/host-server.db`. */
export const hostServerClaimPhaseSchema = z.enum(['starting', 'running']);
export type HostServerClaimPhase = z.infer<typeof hostServerClaimPhaseSchema>;

/** Public summary of a live start claim in `hsq host-server status --json`. */
export const hostServerClaimSummarySchema = z.object({
  pid: z.number().int().positive(),
  phase: hostServerClaimPhaseSchema,
  port: hostPortSchema.nullable(),
  version: z.string().min(1),
  starterInstallId: hostStarterInstallIdSchema,
  managedByStarter: z.boolean().optional(),
});
export type HostServerClaimSummary = z.infer<typeof hostServerClaimSummarySchema>;

/** Live cockpit lease summary reported by `hsq host-server status --json`. */
export const hostServerLeaseSummarySchema = z.object({
  pid: z.number().int().positive(),
  port: hostPortSchema,
  instance: z.string(),
  installId: z.string().min(1).max(128),
});
export type HostServerLeaseSummary = z.infer<typeof hostServerLeaseSummarySchema>;

const installIdFieldSchema = z.string().min(1).max(128);

/** Output contract of `hsq host-server ensure --json` (parsed by S3b over SSH). */
export const hostServerEnsureResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('ready'),
    ownership: z.enum(['managed', 'unmanaged']),
    port: hostPortSchema,
    pid: z.number().int().positive().optional(),
    version: z.string().min(1).optional(),
    starterInstallId: hostStarterInstallIdSchema.optional(),
    managedByStarter: z.boolean().optional(),
    startMethod: hostServerStartMethodSchema.optional(),
    installId: installIdFieldSchema.optional(),
  }),
  z.object({
    status: z.literal('paused'),
    starterInstallId: hostStarterInstallIdSchema,
    installId: installIdFieldSchema.optional(),
  }),
  z.object({
    status: z.literal('unreachable'),
    port: hostPortSchema,
    reason: z.string().min(1),
    installId: installIdFieldSchema.optional(),
  }),
  z.object({
    status: z.literal('several-servers'),
    ports: z.array(hostPortSchema).min(2),
    reason: z.string().min(1),
    installId: installIdFieldSchema.optional(),
  }),
  z.object({
    status: z.literal('cannot-persist'),
    operatorCommand: z.string().min(1),
    reason: z.string().min(1),
    installId: installIdFieldSchema.optional(),
  }),
  z.object({
    status: z.literal('error'),
    code: z.enum(['unreadable-store', 'unreadable-leases', 'timeout', 'start-failed', 'invalid-input']),
    error: z.string().min(1),
    dbPath: z.string().min(1).optional(),
  }),
]);
export type HostServerEnsureResult = z.infer<typeof hostServerEnsureResultSchema>;

/** Output contract of `hsq host-server status --json`. */
export const hostServerStatusResultSchema = z.object({
  ok: z.literal(true),
  version: z.string().min(1),
  installId: z.string().min(1).max(128).nullable(),
  dbPath: z.string().min(1),
  paused: z.boolean(),
  claim: hostServerClaimSummarySchema.nullable(),
  leases: z.array(hostServerLeaseSummarySchema),
  state: z.enum(['ready', 'starting', 'paused', 'stopped', 'several-servers', 'unreachable']),
});
export type HostServerStatusResult = z.infer<typeof hostServerStatusResultSchema>;

/** Output contract of `hsq host-server stop --json`. */
export const hostServerStopResultSchema = z.object({
  ok: z.literal(true),
  action: z.literal('stop'),
  starterInstallId: hostStarterInstallIdSchema,
  paused: z.literal(true),
  stopped: z.boolean(),
  pid: z.number().int().positive().optional(),
  phase: hostServerClaimPhaseSchema.optional(),
  port: hostPortSchema.nullable().optional(),
  reason: z.enum([
    'stopped',
    'already-exited',
    'signal-failed',
    'no-managed-server',
    'owned-by-other-home',
    'unverifiable-process',
  ]).optional(),
  /** Identity of the pause record this stop wrote. Absent when `--for-update` kept an earlier one. */
  pausedAt: z.string().min(1).optional(),
});
export type HostServerStopResult = z.infer<typeof hostServerStopResultSchema>;

/** Output contract of `hsq host-server resume --json`. */
export const hostServerResumeResultSchema = z.object({
  ok: z.literal(true),
  action: z.literal('resume'),
  starterInstallId: hostStarterInstallIdSchema,
  /** True when `--paused-at` named another record than the current one, which stays. */
  paused: z.boolean(),
  wasPaused: z.boolean(),
});
export type HostServerResumeResult = z.infer<typeof hostServerResumeResultSchema>;

/** Output contract of `hsq host-server install-runtime --json`. */
export const hostServerInstallRuntimeResultSchema = z.object({
  ok: z.literal(true),
  action: z.literal('install-runtime'),
  version: z.string().min(1),
  runtimeDir: z.string().min(1),
  alreadyInstalled: z.boolean(),
  prunedVersions: z.array(z.string()),
});
export type HostServerInstallRuntimeResult = z.infer<typeof hostServerInstallRuntimeResultSchema>;

/** Output contract of `hsq host-server active-tasks --port <n> --json`. */
export const hostServerActiveTasksResultSchema = z.object({
  ok: z.literal(true),
  action: z.literal('active-tasks'),
  port: hostPortSchema,
  activeCount: z.number().int().min(0),
});
export type HostServerActiveTasksResult = z.infer<typeof hostServerActiveTasksResultSchema>;

/**
 * Machine-readable error codes returned by the main server's host gateway
 * (`ALL /api/v1/hosts/:hostId/api/v1/*`, spec § Architecture 3 & § 6, hearsay-tools/squawk#4540).
 */
export const HOST_GATEWAY_ERROR_CODES = [
  'host-unreachable',
  'host-version-mismatch',
  'host-not-hosted',
  'host-identity-changed',
  'host-several-servers',
  'host-paused',
  'host-upgrade-unsupported',
  'host-unexpected-redirect',
  'host-nested-gateway-unsupported',
] as const;
export const hostGatewayErrorCodeSchema = z.enum(HOST_GATEWAY_ERROR_CODES);
export type HostGatewayErrorCode = z.infer<typeof hostGatewayErrorCodeSchema>;

/** Error body returned by the host gateway on 400 / 409 / 502 refusals and the 404 nested-gateway refusal (`host-nested-gateway-unsupported`). */
export const hostGatewayErrorResponseSchema = z.object({
  code: hostGatewayErrorCodeSchema,
  error: z.string().min(1),
});
export type HostGatewayErrorResponse = z.infer<typeof hostGatewayErrorResponseSchema>;

/**
 * Per-host project listing in `GET /api/v1/hosts/projects` (spec § Architecture 4,
 * hearsay-tools/squawk#4540). Every session may read it, so it carries ONLY `id`, `label`,
 * `state`, and `projects` (never `reason`, `sshAlias`, or other admin-only host fields).
 *
 * `projects` is:
 * - `[...]` when the host is connected and its project list was read (`[]` = no projects),
 * - the last list read from the host when it is not connected (`[]` when none is saved),
 * - when the host was connected but reading its projects failed (timeout, non-2xx, malformed
 *   JSON, or response > 1 MiB): the last list read from it, with `projectsSaved`, or `null` when
 *   none is saved, so the rail can distinguish "no projects" from "could not read".
 */
export const hostProjectsEntrySchema = z.object({
  id: hostIdSchema,
  label: hostLabelSchema,
  state: hostStateSchema,
  /** State before the current connection attempt, when this is a retry. */
  previousState: hostStateSchema.optional(),
  projects: z.array(projectListEntrySchema).nullable(),
  /** The host is connected and did not answer this read: `projects` can be out of date. */
  projectsSaved: z.literal(true).optional(),
});
export type HostProjectsEntry = z.infer<typeof hostProjectsEntrySchema>;

/** `<state>/host-projects.json`: the last project list read from each saved host, by host id.
 *  `addedAt` is the host's own, so a host removed and added again does not take the old list. */
export const hostProjectsFileSchema = z.object({
  hosts: z.record(hostIdSchema, z.object({ addedAt: z.string(), projects: z.array(projectListEntrySchema) })),
});
export type HostProjectsFile = z.infer<typeof hostProjectsFileSchema>;

/** `GET /api/v1/hosts/projects` response: local projects plus every saved host's state and projects. */
export const hostsProjectsResponseSchema = z.object({
  local: z.object({
    projects: z.array(projectListEntrySchema),
    bootProject: z.string().nullable(),
  }),
  hosts: z.array(hostProjectsEntrySchema),
  warning: z.string().optional(),
});
export type HostsProjectsResponse = z.infer<typeof hostsProjectsResponseSchema>;

/** Per-project non-zero signals keyed by project id (omitted projects are idle when `known` is true). */
export const projectSignalsRecordSchema = z.record(z.string(), projectSignalSchema);
export type ProjectSignalsRecord = z.infer<typeof projectSignalsRecordSchema>;

/** The main server counts roots with their open workers. Other connected hosts index only roots,
 * so a finished parent with only an open worker is absent from both their count and their list.
 * Older servers omit the count. */
const inFlightCount = z.number().int().nonnegative().optional();

/**
 * Per-host project signal summary in `GET /api/v1/hosts/signals`.
 * Safe for every session (no `reason`, `sshAlias`, `port`, or other admin-only fields).
 */
export const hostSignalsEntrySchema = z.object({
  id: hostIdSchema,
  state: hostStateSchema,
  /** True when the host is connected, loaded, and not stale so omitted projects are idle. */
  known: z.boolean(),
  /** Non-zero per-project counts when `known` is true; empty when `known` is false. */
  signals: projectSignalsRecordSchema,
  inFlight: inFlightCount,
});
export type HostSignalsEntry = z.infer<typeof hostSignalsEntrySchema>;

/**
 * `GET /api/v1/hosts/signals`: lightweight per-project signal counts across the main server
 * (`local`) and every saved remote host (`hosts`), read from local stores and the main server's
 * in-memory host index without fanning out over SSH.
 */
export const hostsSignalsResponseSchema = z.object({
  local: z.object({
    known: z.boolean(),
    signals: projectSignalsRecordSchema,
    inFlight: inFlightCount,
  }),
  hosts: z.array(hostSignalsEntrySchema),
  warning: z.string().optional(),
});
export type HostsSignalsResponse = z.infer<typeof hostsSignalsResponseSchema>;

/**
 * Remote task index row carried by `GET /api/v1/hosts/runs-index` and
 * `GET /api/v1/hosts/runs-search` (spec § Architecture 5, hearsay-tools/squawk#4541).
 * Extends `RunIndexEntry` with `hostId` so rows from multiple hosts with identical
 * `(projectId, id)` stay distinct and work directly with `deriveAttention`.
 */
export const hostRunIndexEntrySchema = runIndexEntrySchema.extend({
  hostId: hostIdSchema,
});
export type HostRunIndexEntry = z.infer<typeof hostRunIndexEntrySchema>;

/**
 * Per-host task index state in `GET /api/v1/hosts/runs-index`.
 * Safe for every session (no `reason`, `sshAlias`, `port`, or other admin-only fields).
 */
export const hostRunsIndexStateSchema = z.object({
  id: hostIdSchema,
  label: hostLabelSchema,
  state: hostStateSchema,
  /** True while the host is not connected and live-synced; cached rows may be behind the host. */
  stale: z.boolean(),
  /** True once the main server has read the host's task index at least once since starting. */
  loaded: z.boolean(),
  /** Project ids on this host that hit `perProjectLimit` for archived root runs. */
  truncated: z.array(z.string()),
  /** Cached PR/issue reference statuses per project id from the host's latest snapshot. */
  referenceStatuses: referenceStatusesByProjectSchema,
  /** Per-project archived window reported by the host's latest snapshot, when loaded. */
  perProjectLimit: z.number().int().nonnegative().optional(),
});
export type HostRunsIndexState = z.infer<typeof hostRunsIndexStateSchema>;

/** Optional query parameters for `GET /api/v1/hosts/runs-index`. */
export const hostsRunsIndexQuerySchema = z.object({
  /** When set, returns rows and state for that single saved host only. */
  hostId: hostIdSchema.optional(),
});
export type HostsRunsIndexQuery = z.infer<typeof hostsRunsIndexQuerySchema>;

/**
 * `GET /api/v1/hosts/runs-index`: in-memory task rows and per-host freshness across saved remote
 * hosts (or one host when `?hostId=` is supplied). Contains remote hosts only (local rows come
 * from `GET /api/v1/workspace/runs-index`).
 *
 * `generation` matches `ready.generation` on `GET /api/v1/workspace/events?runs=summary`.
 * `eventSeq` is the last host delta sequence number (`host-run-summary` / `host-run-deleted`)
 * applied before this snapshot was read. After a restart of the main server, `generation` changes
 * and `eventSeq` restarts from `0`; clients must read the host index again on a changed generation.
 */
export const hostsRunsIndexResponseSchema = z.object({
  runs: z.array(hostRunIndexEntrySchema),
  hosts: z.array(hostRunsIndexStateSchema),
  generation: z.string().min(1),
  eventSeq: z.number().int().nonnegative(),
  warning: z.string().optional(),
});
export type HostsRunsIndexResponse = z.infer<typeof hostsRunsIndexResponseSchema>;

/** Reason class for a saved host that did not answer `GET /api/v1/hosts/runs-search`. */
export const HOST_SEARCH_UNANSWERED_REASONS = ['not-connected', 'deadline', 'error'] as const;
export const hostSearchUnansweredReasonSchema = z.enum(HOST_SEARCH_UNANSWERED_REASONS);
export type HostSearchUnansweredReason = z.infer<typeof hostSearchUnansweredReasonSchema>;

/** One saved host that did not contribute results to `GET /api/v1/hosts/runs-search`. */
export const hostSearchUnansweredSchema = z.object({
  hostId: hostIdSchema,
  label: hostLabelSchema,
  state: hostStateSchema,
  reason: hostSearchUnansweredReasonSchema,
});
export type HostSearchUnanswered = z.infer<typeof hostSearchUnansweredSchema>;

/** Project on a remote host that had more matches than `limit` during search. */
export const hostTruncatedProjectSchema = z.object({
  hostId: hostIdSchema,
  projectId: z.string(),
});
export type HostTruncatedProject = z.infer<typeof hostTruncatedProjectSchema>;

/**
 * `GET /api/v1/hosts/runs-search`: merged search hits across connected remote hosts plus every
 * saved host that did not answer and its reason class. Contains remote hosts only.
 */
export const hostsRunsSearchResponseSchema = z.object({
  runs: z.array(hostRunIndexEntrySchema),
  truncated: z.array(hostTruncatedProjectSchema),
  unanswered: z.array(hostSearchUnansweredSchema),
  warning: z.string().optional(),
});
export type HostsRunsSearchResponse = z.infer<typeof hostsRunsSearchResponseSchema>;

/**
 * Workspace SSE event emitted on the main server's `/api/v1/workspace/events` stream when a saved
 * host's state, `stale`/`loaded` status, registry entry, project list, or full host row set changes (snapshot
 * replacement or remote project removal; never single-row or usage deltas, which stream through
 * `host-run-summary`, `host-run-deleted`, and `host-usage` on `?runs=summary`).
 * Safe for every session: carries only host ids and invalidation booleans.
 */
export const HOSTS_CHANGED_EVENT = 'hosts-changed' as const;

export const hostsChangedEventSchema = z.object({
  hostIds: z.array(hostIdSchema).min(1),
  stateChanged: z.boolean(),
  indexChanged: z.boolean(),
  projectsChanged: z.boolean().optional(),
});
export type HostsChangedEvent = z.infer<typeof hostsChangedEventSchema>;

/**
 * Summary-mode workspace SSE delta events emitted ONLY to `/api/v1/workspace/events?runs=summary`
 * subscribers when a connected host's cached task index applies a single row update, row deletion,
 * or usage tick (hearsay-tools/squawk#4541).
 *
 * `host-run-summary` and `host-run-deleted` carry a dedicated monotonic `seq` owned by the main
 * server's host index manager (independent of the local run feed's `seq` so local clients never
 * see false gaps). Within one main-server `generation`, `seq` is contiguous across all saved hosts
 * (`1, 2, 3, ...`) and matches `eventSeq` in `GET /api/v1/hosts/runs-index`. After a main-server
 * restart, `generation` changes and `seq` starts again from `1`; clients must read the host index
 * again on a changed generation. `host-usage` carries no `seq`, matching the local `usage` event.
 */
export const HOST_RUN_SUMMARY_EVENT = 'host-run-summary' as const;
export const hostRunSummaryEventSchema = z.object({
  hostId: hostIdSchema,
  project: z.string().min(1),
  seq: z.number().int().positive(),
  run: runSummarySchema,
});
export type HostRunSummaryEvent = z.infer<typeof hostRunSummaryEventSchema>;

export const HOST_RUN_DELETED_EVENT = 'host-run-deleted' as const;
export const hostRunDeletedEventSchema = z.object({
  hostId: hostIdSchema,
  project: z.string().min(1),
  seq: z.number().int().positive(),
  id: z.string().min(1),
});
export type HostRunDeletedEvent = z.infer<typeof hostRunDeletedEventSchema>;

export const HOST_USAGE_EVENT = 'host-usage' as const;
export const hostUsageEventSchema = z.object({
  hostId: hostIdSchema,
  project: z.string().min(1),
  usage: z.record(z.string(), processUsageSchema),
});
export type HostUsageEvent = z.infer<typeof hostUsageEventSchema>;

/** The first read pins the process. Every subsequent request names it. */
export const hostPackagesQuerySchema = z.strictObject({
  revision: z.string().regex(/^"[0-9a-f]{64}"$/), connectionId: z.uuid(), generation: z.uuid().optional(),
});
export const hostPackageBindingSchema = hostPackagesQuerySchema.required();
export const hostMarketplaceQuerySchema = hostPackageBindingSchema.extend({
  q: z.string().max(MARKETPLACE_QUERY_MAX).optional(), refresh: z.literal('1').optional(),
});
export const hostPackageStartSchema = hostPackageBindingSchema.extend({ request: packageRequestSchema });
export const hostPackagesResponseSchema = pluginsInstalledResponseSchema.extend({ target: packageTargetSchema });
export type HostPackagesQuery = z.infer<typeof hostPackagesQuerySchema>;
export type HostPackageBinding = z.infer<typeof hostPackageBindingSchema>;
export type HostMarketplaceQuery = z.infer<typeof hostMarketplaceQuerySchema>;
export type HostPackageStart = z.infer<typeof hostPackageStartSchema>;
export type HostPackagesResponse = z.infer<typeof hostPackagesResponseSchema>;
