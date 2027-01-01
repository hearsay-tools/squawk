import {
  cockpitNavigationItemSchema,
  cockpitPageActionSchema,
  cockpitScreenSchema,
  cockpitComponentsSchema,
  cockpitSettingsSectionsSchema,
  cockpitSettingsFieldsSchema,
  cockpitTaskFilterItemSchema,
  MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE,
  MAX_COCKPIT_TASK_FILTERS,
} from './cockpit-items.ts';
import { z } from 'zod';
import { repoInfoSchema } from './repo-info.ts';
import { runnerSchema } from './runner.ts';

export { runnerSchema, type Runner } from './runner.ts';
export { repoInfoSchema, type RepoInfo } from './repo-info.ts';

/** One probed CLI behind the Tools menu. */
export const backendCheckSchema = z.object({
  /** A runner id, `gh` or `git`. */
  name: z.string().min(1),
  available: z.boolean(),
  version: z.string().optional(),
  hint: z.string().optional(),
});
export type BackendCheck = z.infer<typeof backendCheckSchema>;

export const forgeInfoSchema = z.object({
  /** The forge id (`github`): an open string, because a plugin can add a forge. */
  kind: z.string().min(1),
  /**
   * Whether the forge is reachable — **absent until the availability probe has warmed**.
   *
   * Health must never pay a `gh` shell-out, so it serves whatever the cache holds. Absent means
   * "not determined yet", which is not the same as `false`, and the cockpit renders the two
   * differently. Declaring it required is what made an earlier hand-written mirror wrong.
   */
  available: z.boolean().optional(),
  reason: z.string().optional(),
});
export type ForgeInfo = z.infer<typeof forgeInfoSchema>;

/** Server-side feature switches the cockpit reads once at boot. */
export const capabilitiesSchema = z.object({
  localHandoff: z.boolean(),
  /**
   * `true` means this cockpit may edit Agent config and worktree setup, and complete browser sign-in: it is local, or the host
   * operator ran `cez remote-settings enable` for this cockpit's listen port and it binds loopback
   * (hearsay-tools/cezarion#2428). The editors persist host commands; sign-in writes host credentials.
   */
  settingsAdmin: z.boolean(),
  /** `true` when `settingsAdmin` comes from the host switch on a remote cockpit, not from a local one. */
  remoteSettingsAdmin: z.boolean(),
  /**
   * Optional feature capability registered by the automations bundled feature: `true` by default,
   * `false` when `HSQ_AUTOMATIONS=0`, and omitted when the automations
   * feature is absent.
   */
  automations: z.boolean().optional(),
  /**
   * `true` means the bundled Preview feature is loaded and on for this server (#781, on by default;
   * `HSQ_PREVIEW` other than `1` turns it off): the `squawk_preview_serve` tool
   * is listed, its route answers, the preview WebSocket upgrades and the cockpit offers the pane.
   * `false` means every one of those is absent.
   *
   * REQUIRED for the same reason as `tokenMetrics` below: this server always sends it.
   */
  preview: z.boolean(),
  /**
   * `true` means the bundled Activity feature is loaded (spec 2026-12-12-empty-layer-baseline, S2):
   * `GET /api/v1/workspace/activity` answers, the `activity:workspace` and `activity:project:<id>`
   * topics exist and the cockpit offers the Activity views. Omitted while the feature is absent;
   * it has no off switch.
   */
  activity: z.boolean().optional(),
  /**
   * `false` means `HSQ_HIDE_TOKEN_METRICS=1` asks the browser to omit token counts and monetary
   * cost (#481). The telemetry itself still rides in run/event payloads — this is presentation
   * only.
   *
   * REQUIRED, because this server always sends it (`capabilities.ts` computes it from the env on
   * every read) and this contract describes THIS server's wire. The DTO it replaces declared it
   * optional so a newer cockpit could read an OLDER server, which is version skew a contract
   * versioned in lockstep with the server cannot model. That tolerance lives where it belongs, in
   * `web/src/lib/token-metrics.ts`, whose `!== false` read still treats an absent field as
   * visible.
   */
  tokenMetrics: z.boolean(),
  /** Current token-count presentation policy. Required on current servers;
   * older payload tolerance belongs in the browser resolver. */
  tokenUsageMetrics: z.boolean(),
  /** Current backend-reported-cost presentation policy. */
  costMetrics: z.boolean(),
}).catchall(z.boolean().optional());
export type Capabilities = z.infer<typeof capabilitiesSchema>;

/** One plugin the server loaded from a plugin folder or an installed package. */
export const pluginHealthEntrySchema = z.object({
  /** The plugin's folder name, or an installed plugin's id. */
  name: z.string(),
  /**
   * `bundled` ships inside Squawk; `installed` is a package `hsq plugins install` recorded in
   * `<config>/plugins.json`; `host` comes from `<config>/plugins/`.
   */
  source: z.enum(['bundled', 'installed', 'host']),
  /** An installed plugin's package version. Sent in hosted mode too: it names no host path. */
  version: z.string().optional(),
  /** The plugin's folder. Absent in hosted mode (`HSQ_REMOTE=1` or a non-loopback bind). */
  path: z.string().optional(),
});
export type PluginHealthEntry = z.infer<typeof pluginHealthEntrySchema>;

/**
 * One plugin the server skipped. `error` is a fixed text for the reason, never the plugin's own
 * message: that can name host paths or carry a secret. `hsq plugins` on the host prints it.
 */
export const failedPluginHealthEntrySchema = pluginHealthEntrySchema.extend({ error: z.string() });
export type FailedPluginHealthEntry = z.infer<typeof failedPluginHealthEntrySchema>;

/**
 * The plugins this server process loaded and skipped. Always sent; a server without plugins
 * sends two empty lists.
 */
export const pluginsHealthSchema = z.object({
  loaded: z.array(pluginHealthEntrySchema),
  failed: z.array(failedPluginHealthEntrySchema),
});
export type PluginsHealth = z.infer<typeof pluginsHealthSchema>;

function withinPageActionLimit(actions: readonly { page: string }[]): boolean {
  const counts = new Map<string, number>();
  for (const action of actions) {
    const count = (counts.get(action.page) ?? 0) + 1;
    if (count > MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE) return false;
    counts.set(action.page, count);
  }
  return true;
}

/**
 * `GET /api/v1/health` — the CORS-open discovery endpoint. Callers outside the cockpit read
 * this JSON.
 */
export const healthResponseSchema = z.object({
  version: z.string(),
  latestVersion: z.string().optional(),
  /** Boot root path in local mode; trimmed to a basename when `capabilities.localHandoff` is false;
   *  `null` when started with no boot project (`--no-project`). */
  repoRoot: z.string().nullable(),
  /** Boot repository facts; `repo.root` is trimmed to a basename when `capabilities.localHandoff` is false;
   *  `null` outside a repository or when started with no boot project. */
  repo: repoInfoSchema.nullable(),
  checks: z.array(backendCheckSchema),
  defaultRunner: runnerSchema,
  forge: forgeInfoSchema.nullable(),
  capabilities: capabilitiesSchema,
  cockpitScreens: z.array(cockpitScreenSchema).optional(),
  cockpitComponents: cockpitComponentsSchema.optional(),
  cockpitSettingsSections: cockpitSettingsSectionsSchema.optional(),
  cockpitSettingsFields: cockpitSettingsFieldsSchema.optional(),
  navigation: z.array(cockpitNavigationItemSchema).optional(),
  cockpitTaskFilters: z.array(cockpitTaskFilterItemSchema).max(MAX_COCKPIT_TASK_FILTERS).optional(),
  cockpitPageActions: z.array(cockpitPageActionSchema)
    .refine(withinPageActionLimit, `at most ${MAX_COCKPIT_PAGE_ACTIONS_PER_PAGE} page actions per page`)
    .optional(),
  // Always sent: `workspaceSummary()` returns both unconditionally, and an unreadable workspace
  // degrades to `projects: []` rather than to an absent key. `bootProject` is `null` when started
  // with no boot project (`--no-project`).
  projects: z.array(z.object({ id: z.string(), name: z.string() })),
  bootProject: z.string().nullable(),
  plugins: pluginsHealthSchema,
  /** How many projects have saved webhooks while no plugin sends to them. Absent when no notice is
   *  due. Only the number is sent, never a URL, a name or a token: health is CORS-open. */
  savedWebhookProjects: z.number().int().positive().optional(),
  /** How many projects use the OMP runner while no plugin gives it, and the installed OMP plugin that
   *  needs an update. Absent when no notice is due. */
  savedOmp: z.object({ projects: z.number().int().positive(), updatePlugin: z.string().optional() }).optional(),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;
