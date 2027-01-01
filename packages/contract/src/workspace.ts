import { z } from 'zod';
import { configuredSpawnGrantSchema } from './spawn-grant.ts';
import { perRunnerOptionalStrings } from './per-runner-optional-strings.ts';
import { runnerModelOptionSchema } from './model-choices.ts';
import { type Runner, runnerSchema } from './runner.ts';
import { wakeLimitSchema } from './task-options.ts';
import { MAX_PARALLEL_MAX, MAX_PARALLEL_MIN } from './resource-limits.ts';

const loadReason = z.enum(['host-cpu', 'host-memory']);
const freshForMs = z.number().positive().max(6000);
const readings = { cpuPct: z.number().min(0).max(100), memoryPct: z.number().min(0).max(100), freshForMs };
export const queueStatusSchema = z.union([
  z.object({ reason: z.enum(['count-cap', 'project-cap', 'account-hold', 'root-lease']).nullable() }),
  z.object({ reason: loadReason, freshForMs }),
]);
export type QueueStatus = z.infer<typeof queueStatusSchema>;
export type QueueReason = NonNullable<QueueStatus['reason']>;

export const workspaceResourceStatusSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('disabled') }),
  z.object({ state: z.literal('unavailable') }),
  z.object({ state: z.literal('memory-only'), reason: z.literal('host-memory'), memoryPct: z.number().min(95).max(100), freshForMs }),
  z.object({ state: z.literal('normal'), ...readings }),
  z.object({ state: z.literal('held'), reason: loadReason, ...readings }),
]);
export type WorkspaceResourceStatus = z.infer<typeof workspaceResourceStatusSchema>;

/**
 * The workspace + settings families: `~/.cezar/config.json`'s settings slice, both GUI-pref bags
 * (per-repo and workspace), the per-repo agent knobs, provider auth status, the host model
 * catalog, and the "Open in…" targets.
 *
 * Node-free by construction (see README rule 1) — `zod` and the sibling contract modules only.
 */

/** Replace each pair atomically so even partial resource patches preserve low < high. */
export const watermarksSchema = z.object({
  low: z.number().min(0).max(1),
  high: z.number().min(0).max(1),
}).refine(({ low, high }) => low < high, 'low must be below high');

const admissionSettings = {
  loadAware: z.boolean().optional(),
  cpuWatermarks: watermarksSchema.optional(),
  memoryWatermarks: watermarksSchema.optional(),
};

// ---- workspace settings (`GET/PUT /api/v1/workspace/config`) --------------------------------

/**
 * `GET/PUT /api/v1/workspace/config` — the settings slice of `~/.cezar/config.json` (step 2.7).
 *
 * Global knobs only: the registry itself is `GET /api/v1/projects`, and `schemaVersion` (a
 * migration cursor, not a setting) is deliberately absent. `resources` is the workspace's
 * host-protection budget — the ONLY effective `maxParallel`/`memoryLimitMb` since Phase 2;
 * `worktreeRetentionDefault` seeds projects that set none.
 *
 * `composerDefaults` and every `resources` key are REQUIRED: `workspaceConfigBody`
 * (src/server/server.ts:1888) materializes all of them from schema defaults on every answer,
 * including the degraded path. The hand-written DTO declared `composerDefaults`,
 * `resources.maxMonitoringSessions` and `resources.monitoringWakeIntervalMinutes` optional, which
 * was wider than the server has ever been.
 */
export const workspaceConfigResponseSchema = z.object({
  /** The server user's home folder, so the cockpit can show paths under it as `~/…`. */
  homeDir: z.string(),
  /** Root exposed by the Add-project directory browser — stored as written (`~` kept). */
  browseRoot: z.string(),
  /** Checkout root for GUI-cloned projects — stored as written (`~` kept). */
  projectsDir: z.string(),
  archiveOnMerge: z.boolean().nullable(),
  effectiveArchiveOnMerge: z.boolean(),
  archiveOnMergeSource: z.enum(['global', 'environment', 'default']),
  composerDefaults: z.object({
    autonomous: z.boolean().nullable(),
    worktree: z.boolean().nullable(),
    /** `'source-dependent'` when no `HSQ_AUTONOMOUS_DEFAULT` pins it either way. */
    inheritedAutonomous: z.union([z.boolean(), z.literal('source-dependent')]),
    inheritedWorktree: z.boolean(),
  }),
  resources: z.object({
    ...admissionSettings,
    maxParallel: z.number().int().min(MAX_PARALLEL_MIN).max(MAX_PARALLEL_MAX),
    maxMonitoringSessions: z.number(),
    monitoringWakeIntervalMinutes: z.number().nullable(),
    /** Resume a run a provider usage limit stopped, once the limit resets. Default `true`. */
    autoResumeOnUsageLimit: z.boolean(),
    memoryLimitMb: z.number().nullable(),
    worktreeRetentionDefault: z.number(),
  }),
  /**
   * What a repo that has set none of its own runs (spec 2026-07-29-agent-profiles).
   *
   * Both keys are OPTIONAL on the wire, and that is load-bearing rather than lax: absent means
   * "this machine has no opinion, the built-in default applies", and it has to stay distinguishable
   * from a value someone chose or the fallback collapses into "always claude". Consulted only where
   * the repo's own `.ai/squawk/config.json` is silent — a repo that chose is never overruled.
   */
  agentDefaults: z.object({
    runner: runnerSchema.optional(),
    models: perRunnerOptionalStrings().optional(),
  }),
});
export type WorkspaceConfigResponse = z.infer<typeof workspaceConfigResponseSchema>;

/**
 * `PUT /api/v1/workspace/config` body — partial: absent keys stay untouched. A rejected workspace
 * root (not writable) 400s with the reason and persists NOTHING, resources included, so callers
 * may send both in one request only if they want that atomicity. Bounds mirror
 * `src/workspace/config.ts` exactly, so a value this schema accepts can never be degraded away by
 * the next load's `.catch`.
 */
export const setWorkspaceConfigInputSchema = z.object({
  browseRoot: z.string().trim().min(1).max(4096).optional(),
  projectsDir: z.string().trim().min(1).max(4096).optional(),
  archiveOnMerge: z.boolean().nullable().optional(),
  composerDefaults: z
    .object({
      autonomous: z.boolean().nullable().optional(),
      worktree: z.boolean().nullable().optional(),
    })
    .optional(),
  /** Machine-wide agent defaults. `null` on a key CLEARS it back to "no opinion", which a bare
   *  absent key cannot say in a partial patch. */
  agentDefaults: z
    .object({
      runner: runnerSchema.nullable().optional(),
      /** Keyed by runner id; the server keeps only the keys of registered runners. */
      models: z.record(z.string(), z.string().trim().min(1).max(200).nullable().optional()).optional(),
    })
    .optional(),
  resources: z
    .object({
      ...admissionSettings,
      maxParallel: z.number().int().min(MAX_PARALLEL_MIN).max(MAX_PARALLEL_MAX).optional(),
      maxMonitoringSessions: z.number().int().min(0).max(16).optional(),
      monitoringWakeIntervalMinutes: z.number().int().min(1).max(60).nullable().optional(),
      autoResumeOnUsageLimit: z.boolean().optional(),
      memoryLimitMb: z.number().int().min(0).max(1_048_576).nullable().optional(),
      worktreeRetentionDefault: z.number().int().min(0).max(1000).optional(),
    })
    .optional(),
});
export type SetWorkspaceConfigInput = z.infer<typeof setWorkspaceConfigInputSchema>;

// ---- GUI prefs — the two open bags ----------------------------------------------------------

/** Settings → Appearance: accent + density + reading width. ONE shape for both ui-state files. */
const appearanceSchema = z.object({
  accent: z.enum(['cezarion', 'lime', 'violet']).optional(),
  density: z.enum(['comfortable', 'compact', 'ultra']).optional(),
  width: z.enum(['narrow', 'wide']).optional(),
});

const taskTableUiStateSchema = z.looseObject({
  /** Explicit user choices only. Missing ids keep the registry-owned default. */
  expandedColumns: z.record(z.string(), z.boolean()).optional(),
});

/** Per-project sidebar row budgets. Missing fields preserve the shipped defaults;
 * null disables only that particular constraint. */
export const sidebarLimitsSchema = z.object({
  overall: z.number().int().positive().nullable().optional(),
  needsYou: z.number().int().positive().nullable().optional(),
  finished: z.number().int().positive().nullable().optional(),
  working: z.number().int().positive().nullable().optional(),
});
export type SidebarLimits = z.infer<typeof sidebarLimitsSchema>;

/** Stored preferences may predate validation or be edited by hand. Salvage each valid
 * field independently, without relaxing the request schema or parsing the open UI-state bag. */
export function normalizeSidebarLimits(value: unknown): Required<SidebarLimits> {
  const defaults: Required<SidebarLimits> = { overall: 10, needsYou: null, finished: null, working: null };
  const input = value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  for (const key of Object.keys(defaults) as (keyof SidebarLimits)[]) {
    const parsed = sidebarLimitsSchema.shape[key].safeParse(input[key]);
    if (parsed.success && parsed.data !== undefined) defaults[key] = parsed.data;
  }
  return defaults;
}

/**
 * `GET/PUT /api/v1/ui-state` — the per-repo GUI prefs in `.ai/squawk/ui-state.json`.
 *
 * An OPEN bag on purpose: unknown keys round-trip untouched, so a
 * newer cockpit's prefs survive an older server and a future pref needs no server change. Hence
 * `z.looseObject`, not a closed object — the keys below are the ones the server's schema *names*,
 * never the ones it *permits*. The write side caps the TOP-LEVEL key count at 200 (#429); that cap
 * is a request-body refinement in `src/server/server.ts` (`capUiStateKeys`, :756) and is not part
 * of the response shape.
 *
 * `notifications` is deliberately NOT here: it moved to `WorkspaceUiState` at step 3.5 and the
 * per-repo schema (src/server/server.ts:550) has not named it since. The hand-written DTO still
 * listed it, which made it wider than the route.
 */
export const uiStateSchema = z.looseObject({
  sidebarLimits: sidebarLimitsSchema.optional(),
  /** What the last started run used. `null` is a VALUE, not an absence: it records a run that
   *  chose neither a skill nor a workflow (the plain built-in `quick-task`), which the composer
   *  can now express since the source picker grew an empty state. Absent still means "no
   *  run has been recorded here" — a cockpit reading either one selects nothing. */
  lastTask: z
    .object({ source: z.enum(['workflow', 'skill']), ref: z.string() })
    .nullable()
    .optional(),
  /** Most-recently-run sources, newest first (deduped, capped). Feeds the composer picker's
   *  recency sort. */
  recentSources: z
    .array(z.object({ source: z.enum(['workflow', 'skill']), ref: z.string() }))
    .optional(),
  /** The last worktree choice for a single-skill run. Absent → the default (isolated worktree). */
  lastWorktree: z.boolean().optional(),
  /** The last autonomous choice — remembered like `lastWorktree`. Absent → off. */
  lastAutonomous: z.boolean().optional(),
  /** Skill selection frequency (#408): name → times chosen, across BOTH composers. */
  skillUsage: z.record(z.string(), z.number()).optional(),
  runsView: z.enum(['list', 'table']).optional(),
  /** Settings → Appearance. The theme itself stays in localStorage (`cez-theme`) — it must
   *  pre-paint, and it is per-browser by design. */
  appearance: appearanceSchema.optional(),
  /** Follow-up prompt templates (#413). Absent → the built-in defaults; present (even `[]`) is
   *  the user's own edited list. `skills` are the skill names the template auto-applies for. */
  promptTemplates: z
    .array(
      z.object({
        id: z.string(),
        label: z.string(),
        text: z.string(),
        skills: z.array(z.string()).optional(),
      }),
    )
    .optional(),
});
export type UiState = z.infer<typeof uiStateSchema>;

/**
 * `GET/PUT /api/v1/workspace/ui-state` — cross-project GUI prefs in `~/.cezar/ui-state.json`
 * (multi-project spec, step 2.7).
 *
 * The same open bag as its per-repo twin above, and open for the same reason. The PUT merges
 * SHALLOWLY at the top level server-side, so a writer must send the whole `sidebar` object, never a
 * leaf.
 */
export const workspaceLastLocationSchema = z.strictObject({
  projectId: z.string().min(1).max(64),
  pathname: z.string().min(1).max(2048).startsWith('/p/'),
  search: z.string().max(4096).startsWith('?').optional(),
  hash: z.string().max(2048).startsWith('#').optional(),
});
export type WorkspaceLastLocation = z.infer<typeof workspaceLastLocationSchema>;

export const workspaceUiStateSchema = z.looseObject({
  sidebar: z
    .looseObject({
      /** LEGACY — the sidebar's per-project collapse map (step 3.3). Still accepted and still
       *  round-tripped so an older cockpit sharing this home keeps working, but the current
       *  cockpit neither reads nor writes it, and has no such sidebar. */
      collapsed: z.record(z.string(), z.boolean()).optional(),
      /** The user's hand-picked project order (hearsay-tools/cezarion#438, port of
       *  open-mercato/cezar#952), most-wanted first — WORKSPACE state on purpose, unlike
       *  `collapsed` above. Which order your repos sit in is a considered choice made once, so
       *  redoing it on the phone is the annoyance; which groups are shut changes many times an
       *  hour and belongs to the window.
       *
       *  Absent (or `[]`) means "never reordered" and the project rail keeps registry order.
       *  Ids that are no longer registered are ignored on read; registered projects missing from
       *  the list are not dropped — they keep registry order ahead of the picked ones
       *  (`packages/web/src/lib/project-order.ts`). */
      projectOrder: z.array(z.string()).optional(),
    })
    .optional(),
  /** Dismissed runtime-auth incident IDs, keyed by provider. An ID is only dismissed until the
   *  provider reports a different incident, so this stays workspace-global with the browser
   *  rather than one project checkout. */
  dismissedProviderAuthFailures: perRunnerOptionalStrings().optional(),
  /** Settings → Appearance, GLOBAL since step 3.5: accent + density describe the person at the
   *  keyboard, not a repo. */
  appearance: appearanceSchema.optional(),
  /** Settings → Notifications, GLOBAL since step 3.5 — one answer for the whole workspace, since
   *  the delivering browser is one browser whichever project you are looking at. */
  notifications: z.looseObject({ enabled: z.boolean().optional() }).optional(),
  /** Desktop Tasks-table density, shared across every project in this workspace. */
  taskTable: taskTableUiStateSchema.optional(),
  /** LEGACY, exactly like `sidebar` above — the last settled project-scoped page, restored when
   *  entering at the exact bare root. The shape is unchanged and still accepted, but the current
   *  cockpit keeps it in localStorage (`packages/web/src/lib/last-location.ts`): stored here, the
   *  last client to navigate decided where every OTHER client's next launch landed. */
  lastLocation: workspaceLastLocationSchema.optional(),
});
export type WorkspaceUiState = z.infer<typeof workspaceUiStateSchema>;

const WORKSPACE_UI_STATE_MAX_KEYS = 200;
const TASK_TABLE_MAX_COLUMNS = 50;

/**
 * `PUT /api/v1/workspace/ui-state` body. The response remains an open, tolerant bag so data from
 * a newer cockpit survives an older server; this write-side schema adds bounded known fields so
 * the current cockpit cannot grow the user-owned file without limit.
 */
export const setWorkspaceUiStateInputSchema = z
  .looseObject({
    ...workspaceUiStateSchema.shape,
    sidebar: z
      .looseObject({
        collapsed: z
          .record(z.string().min(1).max(64), z.boolean())
          .refine((map) => Object.keys(map).length <= WORKSPACE_UI_STATE_MAX_KEYS, {
            message: `sidebar.collapsed must have at most ${WORKSPACE_UI_STATE_MAX_KEYS} entries`,
          })
          .optional(),
        // Project ids, so the same 64-char bound the registry's slug rule and `collapsed`'s keys
        // already use. Duplicates are not rejected — the cockpit dedupes on read, and a 400 on a
        // sidebar drag would be a worse answer than a self-healing one.
        projectOrder: z
          .array(z.string().min(1).max(64))
          .max(WORKSPACE_UI_STATE_MAX_KEYS)
          .optional(),
      })
      .optional(),
    /** Keyed by runner id; the server refuses a key that names no registered or removed runner. */
    dismissedProviderAuthFailures: z.record(z.string(), z.string().min(1).max(128).optional()).optional(),
    taskTable: taskTableUiStateSchema
      .extend({
        expandedColumns: z
          .record(z.string().min(1).max(64), z.boolean())
          .refine((map) => Object.keys(map).length <= TASK_TABLE_MAX_COLUMNS, {
            message: `taskTable.expandedColumns must have at most ${TASK_TABLE_MAX_COLUMNS} entries`,
          })
          .optional(),
      })
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (Object.keys(data).length > WORKSPACE_UI_STATE_MAX_KEYS) {
      ctx.addIssue({
        code: 'custom',
        message: `ui-state has too many keys (max ${WORKSPACE_UI_STATE_MAX_KEYS})`,
      });
    }
  });
export type SetWorkspaceUiStateInput = z.infer<typeof setWorkspaceUiStateInputSchema>;

// ---- per-repo agent knobs (`GET/PUT /api/v1/config`) ----------------------------------------

/** Per-runner default model preset (Settings → Agent defaults): the composer preselects this model id for
 *  the runner. Absent = auto (the runner decides). Keyed by runner id, each independently optional. */
export const runnerModelsSchema = perRunnerOptionalStrings();
export type RunnerModels = z.infer<typeof runnerModelsSchema>;

/**
 * `.ai/squawk/config.json` → `worktreeSetup` (#917, spec `.ai/specs/2026-10-07-worktree-setup.md`):
 * the commands that prepare a new task or worker worktree before the agent's first turn. Strict, so
 * a typo such as `command` is reported instead of silently running nothing. The service parses it
 * apart from the rest of `config.json`, so an invalid value never resets the other keys.
 */
export const WORKTREE_SETUP_MAX_COMMANDS = 20;
export const WORKTREE_SETUP_MAX_COMMAND_LENGTH = 4_000;
export const WORKTREE_SETUP_DEFAULT_TIMEOUT_SECONDS = 900;
export const WORKTREE_SETUP_MAX_TIMEOUT_SECONDS = 7_200;
export const worktreeSetupConfigSchema = z
  .object({
    commands: z
      .array(z.string().trim().min(1).max(WORKTREE_SETUP_MAX_COMMAND_LENGTH))
      .max(WORKTREE_SETUP_MAX_COMMANDS),
    /** Per command. Absent = `WORKTREE_SETUP_DEFAULT_TIMEOUT_SECONDS`. */
    timeoutSeconds: z.number().int().min(1).max(WORKTREE_SETUP_MAX_TIMEOUT_SECONDS).optional(),
  })
  .strict();
export type WorktreeSetupConfig = z.infer<typeof worktreeSetupConfigSchema>;

/** `GET /api/v1/config` — every Settings → Agent defaults knob in one read. */
export const configResponseSchema = z.object({
  /** The absolute path of the `config.json` this project reads: `.ai/squawk/config.json`. */
  configPath: z.string(),
  archiveOnMerge: z.boolean().nullable(),
  effectiveArchiveOnMerge: z.boolean(),
  archiveOnMergeSource: z.enum(['project', 'global', 'environment', 'default']),
  baseBranch: z.string().nullable(),
  defaultRunner: runnerSchema,
  systemPrompt: z.string().nullable(),
  defaultModels: runnerModelsSchema,
  /** True when native coding-agent settings are authoritative and model picks are read-only. */
  modelsLocked: z.boolean(),
  /** How many tasks run at once (1–1024). */
  maxParallel: z.number().int().min(MAX_PARALLEL_MIN).max(MAX_PARALLEL_MAX),
  /** Per-task memory ceiling in MiB (whole process tree); null = no limit. */
  memoryLimitMb: z.number().nullable(),
  /** Keep the last N finished worktrees on disk (#483); 0 = unlimited. Older ones are reclaimed
   *  (directory only — branch kept, so work is recoverable). */
  worktreeRetention: z.number(),
  /** Live title updates: null = no config key, the `HSQ_TITLE_UPDATES` env default (ON) decides. */
  liveTitleUpdates: z.boolean().nullable(),
  /** Optional review gate (#489): null = no config key, the `HSQ_REVIEW_GATE` env default (OFF)
   *  decides. */
  reviewGate: z.boolean().nullable(),
  /** Worktree setup (#917): the commands that prepare a new task or worker worktree, with the
   *  timeout filled in. null = no setup, or an invalid value (then `worktreeSetupIssue` says why). */
  worktreeSetup: z.object({ commands: z.array(z.string()), timeoutSeconds: z.number() }).nullable(),
  /** Why `config.json`'s `worktreeSetup` is invalid; null when it is valid or absent. */
  worktreeSetupIssue: z.string().nullable(),
  /** Worktree teardown (hearsay-tools/squawk#914): the commands worker destroy runs in the worker's
   *  worktree before it looks for holders, with the timeout filled in. null = no teardown, or an
   *  invalid value (then `worktreeTeardownIssue` says why). */
  worktreeTeardown: z.object({ commands: z.array(z.string()), timeoutSeconds: z.number() }).nullable(),
  /** Why `config.json`'s `worktreeTeardown` is invalid; null when it is valid or absent. */
  worktreeTeardownIssue: z.string().nullable(),
  /** Project default for new tasks' `allowWorkers` switch; null = unset (defaults to true). */
  allowWorkers: z.boolean().nullable(),
  /** Resolved project default for new tasks' `allowWorkers` switch. */
  effectiveAllowWorkers: z.boolean(),
  /** Project default for new tasks' `allowMessaging` switch; null = unset (defaults to true). */
  allowMessaging: z.boolean().nullable(),
  /** Resolved project default for new tasks' `allowMessaging` switch. */
  effectiveAllowMessaging: z.boolean(),
  /** Project default for new root tasks' `wakeLimit`; null = unset (timers share the budget of 40). */
  wakeLimit: wakeLimitSchema.nullable(),
  /** Project root spawn grant tree (up to 4 layers / 3 delegation hops); null = built-in default. */
  spawnGrant: configuredSpawnGrantSchema.nullable(),
  /** Resolved root spawn grant tree for new root tasks in this project. */
  effectiveSpawnGrant: configuredSpawnGrantSchema,
});
export type ConfigResponse = z.infer<typeof configResponseSchema>;

/** The `PUT /api/v1/config` answer: the same shape GET serves (`configAnswer` builds both). */
export const setConfigResponseSchema = configResponseSchema;
export type SetConfigResponse = z.infer<typeof setConfigResponseSchema>;

/**
 * `PUT /api/v1/config` body (Settings → Agent defaults; the Repo tab's base-branch picker).
 * `baseBranch: null` clears the setting back to "follow checked-out branch"; `systemPrompt` and
 * per-runner `defaultModels` entries clear on `null` (or `''`) too. Merged into the raw
 * config.json server-side — `defaultModels` merges per runner, so one write never clobbers
 * another runner's preset.
 */
export const setConfigInputSchema = z.object({
  archiveOnMerge: z.boolean().nullable().optional(),
  baseBranch: z.string().trim().min(1).max(200).nullable().optional(),
  defaultRunner: runnerSchema.optional(),
  systemPrompt: z.string().trim().max(20_000).nullable().optional(),
  /** Keyed by runner id; the server keeps only the keys of registered runners. */
  defaultModels: z.record(z.string(), z.string().trim().max(200).nullable().optional()).optional(),
  maxParallel: z.number().int().min(MAX_PARALLEL_MIN).max(MAX_PARALLEL_MAX).optional(),
  /** null or 0 clears the ceiling back to "no limit". */
  memoryLimitMb: z.number().int().min(0).max(1_048_576).nullable().optional(),
  /** Keep last N finished worktrees (#483); 0 = unlimited, null clears back to the default (10). */
  worktreeRetention: z.number().int().min(0).max(1000).nullable().optional(),
  /** null clears the key back to the env-default behavior. */
  liveTitleUpdates: z.boolean().nullable().optional(),
  /** null clears the key back to the env-default behavior (OFF). */
  reviewGate: z.boolean().nullable().optional(),
  /** Worktree setup (#917). null or an empty command list deletes the key. Refused with 409 by a
   *  hosted cockpit: these are commands the host runs. */
  worktreeSetup: worktreeSetupConfigSchema.nullable().optional(),
  /** Worktree teardown (hearsay-tools/squawk#914): the same shape, clear values and hosted-cockpit
   *  refusal as `worktreeSetup`. */
  worktreeTeardown: worktreeSetupConfigSchema.nullable().optional(),
  /** Project default for new tasks' `allowWorkers`; null clears back to default (true). */
  allowWorkers: z.boolean().nullable().optional(),
  /** Project default for new tasks' `allowMessaging`; null clears back to default (true). */
  allowMessaging: z.boolean().nullable().optional(),
  /** Project default for new root tasks' `wakeLimit`; null clears it. */
  wakeLimit: wakeLimitSchema.nullable().optional(),
  /** Project root spawn grant tree (up to 4 layers / 3 delegation hops); null clears back to default. */
  spawnGrant: configuredSpawnGrantSchema.nullable().optional(),
});
export type SetConfigInput = z.infer<typeof setConfigInputSchema>;

// ---- provider auth (`/api/v1/providers/*`) ---------------------------------------------------

/** The agent backends are the providers — one alias, never a second enum. */
export const providerIdSchema = runnerSchema;
export type ProviderId = Runner;

/** Coarse host authentication state. Credentials, account identity, and raw CLI output never
 *  cross this boundary. */
export const providerConnectionStateSchema = z.enum([
  'connected',
  'disconnected',
  'not-installed',
  'unknown',
]);
export type ProviderConnectionState = z.infer<typeof providerConnectionStateSchema>;

/**
 * One provider row.
 *
 * `enabled` is OPTIONAL: `ProviderAuth.status()` (src/core/provider-auth.ts:12) builds rows
 * without it and only `applyProviderEnablement` stamps it in, so the type the routes answer keeps
 * the key optional. The hand-written DTO declared it required — narrower than the route.
 */
export const providerStatusSchema = z.object({
  requiresAccountHome: z.boolean().optional(),
  provider: providerIdSchema,
  status: providerConnectionStateSchema,
  enabled: z.boolean().optional(),
  hint: z.string().optional(),
  authFailureId: z.string().optional(),
  /** Which agent account this row describes (spec 2026-07-29-agent-profiles). ABSENT on
   *  `GET /api/v1/providers/status`, which deliberately keeps answering exactly one row per
   *  provider — the discovered default — so an older client sees no change at all. Per-account
   *  rows are carried by `GET /api/v1/workspace/agent-profiles` instead. */
  profileId: z.string().optional(),
});
export type ProviderStatus = z.infer<typeof providerStatusSchema>;

/** `GET /api/v1/providers/status`, and the answer of the enabled/retry mutators. */
export const providerStatusResponseSchema = z.object({
  providers: z.array(providerStatusSchema),
});
export type ProviderStatusResponse = z.infer<typeof providerStatusResponseSchema>;

/** `POST /api/v1/providers/connect` — either a terminal was handed the login command, or the
 *  provider turned out to be connected already. Every other outcome is a 409/500 carrying the
 *  same `command` for the clipboard fallback. */
export const providerConnectResponseSchema = z.discriminatedUnion('opened', [
  z.object({ opened: z.literal(true), command: z.string() }),
  z.object({ opened: z.literal(false), connected: z.literal(true), command: z.string() }),
]);
export type ProviderConnectResponse = z.infer<typeof providerConnectResponseSchema>;

/** Ephemeral browser sign-in. Only the consent URL is returned; redirect codes are write-only. */
export const providerSignInSchema = z.discriminatedUnion('state', [
  z.object({ id: z.uuid(), state: z.literal('waiting'), url: z.string().url() }),
  z.object({ id: z.uuid(), state: z.enum(['connected', 'cancelled']) }),
  z.object({ id: z.uuid(), state: z.literal('failed'), error: z.string() }),
]);
export type ProviderSignIn = z.infer<typeof providerSignInSchema>;

// ---- host model catalog (`GET /api/v1/models`) -----------------------------------------------

/** `GET /api/v1/models?runner=codex|opencode|pi` — the models discovered from that runner's own
 *  host installation, plus how fresh the answer is. Never an error: an unavailable CLI degrades
 *  to `source: 'unavailable'` with a `reason`. Claude has no host-local catalog and is rejected. */
export const runnerModelCatalogResponseSchema = z.object({
  runner: runnerSchema,
  models: z.array(runnerModelOptionSchema),
  source: z.enum(['live', 'cache', 'unavailable']),
  stale: z.boolean(),
  reason: z.string().optional(),
});
export type RunnerModelCatalogResponse = z.infer<typeof runnerModelCatalogResponseSchema>;

// ---- "Open in…" targets (`GET /api/v1/open-targets`) -----------------------------------------

/** A local app a worktree can be opened in (#open-in): editor, file manager, or terminal. */
export const openTargetSchema = z.object({
  id: z.string(),
  label: z.string(),
  /** A stable icon key (#361) the UI maps to a concrete icon. Optional: an older server omitting
   *  it just renders the generic fallback icon. */
  icon: z.string().optional(),
});
export type OpenTarget = z.infer<typeof openTargetSchema>;

/** `GET /api/v1/open-targets` — the detected local apps; empty in hosted mode (HSQ_REMOTE). */
export const openTargetsResponseSchema = z.object({
  targets: z.array(openTargetSchema),
});
export type OpenTargetsResponse = z.infer<typeof openTargetsResponseSchema>;

/**
 * `POST /api/v1/open-in` — open THIS PROJECT'S root in a detected app (Settings → the project
 * folder row). The path is never sent: it is the scoped project's own registered root, resolved
 * server-side, so the route has no traversal surface at all. `target` is an
 * `/api/v1/open-targets` id; unlike the run route there is no `default`/`cli:` handling, because
 * a repo root is a directory and an agent CLI belongs in a task worktree.
 */
export const openProjectInSchema = z.object({
  // A short bound (#429): matched against a downstream allowlist, so an app id is never long.
  target: z.string().trim().min(1, 'target required').max(200),
});
export type OpenProjectInRequest = z.infer<typeof openProjectInSchema>;

/** The 200 for the above — `opened` is a literal because every failure is a 409 with `{ error }`,
 *  so a `false` would be unreachable and would only invite a client to branch on it. */
export const openProjectInResponseSchema = z.object({
  opened: z.literal(true),
  path: z.string(),
});
export type OpenProjectInResponse = z.infer<typeof openProjectInResponseSchema>;

// ---- workspace identity (`GET /api/v1/workspace/identity`) -----------------------------------

/**
 * `GET /api/v1/workspace/identity` — the home's install id (`home/install-marker.ts`) and server
 * version, used by multi-host verification to confirm a tunnel reaches the expected machine and
 * matching Squawk version (spec `.ai/specs/2026-11-30-multi-host-cockpit.md` § Architecture 1).
 */
export const workspaceIdentityResponseSchema = z.object({
  installId: z.uuid(),
  version: z.string(),
});
export type WorkspaceIdentityResponse = z.infer<typeof workspaceIdentityResponseSchema>;

const capacityMetricSchema = z.union([
  z.enum(['measuring', 'unavailable', 'stale']),
  z.object({ percent: z.number().int().min(0).max(100), scope: z.enum(['host', 'cgroup-v2']) }),
]);
export const workspaceCapacitySchema = z.object({
  ageMs: z.number().nonnegative().nullable(),
  cpu: capacityMetricSchema,
  memory: capacityMetricSchema,
});
export type WorkspaceCapacity = z.infer<typeof workspaceCapacitySchema>;
