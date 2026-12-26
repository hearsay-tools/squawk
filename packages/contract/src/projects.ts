import { checkoutProgressEventSchema } from './events.ts';
import { z } from 'zod';
import {
  PROJECT_NAME_PATTERN,
  PROJECT_TAG_MAX_LENGTH,
  PROJECT_TAGS_MAX,
} from './project-limits.ts';
import { MAX_PARALLEL_MAX, MAX_PARALLEL_MIN } from './resource-limits.ts';

/**
 * The project-registry family: `GET/POST/PATCH/DELETE /api/v1/projects`, the folder picker
 * (`GET /api/v1/fs/browse`) that feeds it.
 *
 * Node-free by construction (see README rule 1) — `zod` and nothing else.
 */

/**
 * Closed registry response including absolute root. Keep it distinct from CORS-open health’s
 * id/name pairs. Storage passthrough does not widen the wire contract.
 */
export const projectListEntrySchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Absolute, realpath-normalized repo root. */
  root: z.string(),
  addedAt: z.string(),
  lastOpenedAt: z.string(),
  source: z.enum(['local', 'checkout']),
  /** `not-git` is fully usable (degraded single-queue mode); only `missing` blocks. */
  status: z.enum(['ok', 'missing', 'not-git']),
  /** `git` has not answered yet, and no earlier answer is known: an absent `branch`, `forge`,
   *  `repoUrl` or `repoIdentity` is unknown, not none. `project-updated` follows when it answers. */
  detailsPending: z.literal(true).optional(),
  /** Current branch when cheaply available (omitted e.g. on an unborn HEAD). */
  branch: z.string().optional(),
  /** The forge id (`github`) of this project's remote (#698), classified server-side from the
   *  remote URL alone. An open string, because a plugin can add a forge. Gates the project
   *  group's GitHub nav item; omitted = no forge matches the remote. */
  forge: z.string().min(1).optional(),
  /**
   * The remote's web root, `https://github.com/owner/repo`. Rebuilt server-side from the parsed
   * remote rather than passed through, so a remote carrying credentials cannot leak into the
   * cockpit. Omitted when the project has no forge remote.
   *
   * It exists for the cross-project surfaces: a run often knows a PR or issue only by NUMBER, and
   * the global Tasks page has one row per project, so it cannot use any single repo's base the
   * way a project-scoped view can. With this, every reference it shows is a link.
   */
  repoUrl: z.string().optional(),
  /**
   * Canonical lowercased repository identity (`<host>/<path>`, e.g. `github.com/owner/repo` or
   * `gitlab.com/group/subgroup/repo`) derived server-side from the parsed git remote (no
   * registered forge required). Credentials and SSH/git ports are stripped (non-default
   * HTTP/HTTPS ports are kept) and the full path is preserved. Absent when the project has no
   * parsable remote (local path, `file://`, remote-less, `not-git`, or `missing`).
   */
  repoIdentity: z.string().optional(),
  /** Per-project cap on concurrently running tasks (spec 2026-07-22). Omitted = inherit the
   *  workspace `resources.maxParallel`; a number pins this project. */
  maxParallel: z.number().int().min(MAX_PARALLEL_MIN).max(MAX_PARALLEL_MAX).optional(),
  /**
   * Free-form labels grouping CONNECTED repositories — a `storefront` tag on the API, the web
   * app and the design system says those three are one piece of work spread over three repos.
   * The global Tasks page (`/tasks`) filters and groups by them.
   *
   * Omitted rather than `[]` when a project has none, exactly like `maxParallel`: the registry
   * stores nothing for a project nobody has tagged, and an empty array on the wire would make
   * "never tagged" indistinguishable from "tagged, then emptied" for no gain. Normalized
   * server-side (trimmed, deduped case-insensitively, sorted), so a consumer may compare them
   * directly.
   */
  tags: z.array(z.string()).optional(),
});
export type ProjectListEntry = z.infer<typeof projectListEntrySchema>;

/** Error code returned (HTTP 409) when an unscoped or `default`-aliased project route
 *  reaches a server started with no boot project (hearsay-tools/squawk#4538). */
export const NO_BOOT_PROJECT_ERROR_CODE = 'no-boot-project' as const;
export const noBootProjectErrorCodeSchema = z.literal(NO_BOOT_PROJECT_ERROR_CODE);
export type NoBootProjectErrorCode = z.infer<typeof noBootProjectErrorCodeSchema>;

/** `GET /api/v1/projects` — the workspace registry. Workspace-level: never 404s, never scoped.
 *  An unreadable workspace degrades to `projects: []` plus the default `projectsDir`, so all
 *  three keys are always present. `bootProject` is `null` on a server started with no boot
 *  project (`--no-project`). */
export const projectsResponseSchema = z.object({
  projects: z.array(projectListEntrySchema),
  bootProject: z.string().nullable(),
  projectsDir: z.string(),
});
export type ProjectsResponse = z.infer<typeof projectsResponseSchema>;

/**
 * `POST /api/v1/projects` (multi-project spec, step 4.2) — what the folder-browser dialog gets
 * back. `error` is present ONLY on the 409 (already registered), where `project` is the EXISTING
 * entry: the dialog navigates to it rather than dead-ending on a duplicate.
 */
export const registerProjectResponseSchema = z.object({
  project: projectListEntrySchema,
  error: z.string().optional(),
});
export type RegisterProjectResponse = z.infer<typeof registerProjectResponseSchema>;

/**
 * `DELETE /api/v1/projects/:projectId` (multi-project spec, step 4.4) — Settings → Projects'
 * per-row Remove. Deregistration ONLY: the server never touches anything under the project root,
 * so this is a registry edit and nothing else. The interesting failures are 409s (the project has
 * running tasks, or it is the project this server booted in), whose `{ error }` the pane shows
 * verbatim.
 */
export const removeProjectResponseSchema = z.object({
  removed: z.literal(true),
  id: z.string(),
});
export type RemoveProjectResponse = z.infer<typeof removeProjectResponseSchema>;

/** `PATCH /api/v1/projects/:projectId` — the updated entry, the same shape `GET /api/v1/projects`
 *  attaches (the handler re-probes `status`/`branch` so one project has one shape). */
export const updateProjectResponseSchema = z.object({
  project: projectListEntrySchema,
});
export type UpdateProjectResponse = z.infer<typeof updateProjectResponseSchema>;

/**
 * `PATCH /api/v1/projects/:projectId` body — per-project registry edits.
 * Each key is optional: a PATCH names the fields it
 * changes, and an absent key must stay distinguishable from one set to `null` (which CLEARS). A
 * `{ maxParallel }`-only body — every pre-tags client sends exactly that — therefore still means
 * what it always did. An EMPTY body is still refused, as it was before tags existed: a request
 * that names no field is a mistake, and answering 200 to it would report a change that never
 * happened (and cost a full config rewrite to do nothing).
 *
 * - `maxParallel` (spec 2026-07-22-per-project-concurrency): `null` clears the override back to
 *   "inherit the workspace cap"; an integer `1..1024` pins it. The bounds mirror
 *   `workspaceProjectSchema` exactly, so a value this schema accepts can never be degraded away
 *   by the next load's `.catch`.
 * - `tags`: the whole list, replaced wholesale — there is no add-one/remove-one spelling,
 *   because the editor always knows the full set and a merge protocol would only add a way for
 *   two tabs to disagree. `null` and `[]` both clear it; the server normalizes before storing.
 *
 * Deliberately NOT where the agent-account selection lives — that is
 * `PUT /api/v1/workspace/agent-profiles/selection`, stored beside the accounts it names.
 */
export const updateProjectInputSchema = z
  .object({
    // Display name only. The id and checkout path remain stable.
    name: z.string().trim().min(1).max(200).optional(),
    maxParallel: z.number().int().min(MAX_PARALLEL_MIN).max(MAX_PARALLEL_MAX).nullable().optional(),
    tags: z
      .array(z.string().trim().min(1).max(PROJECT_TAG_MAX_LENGTH))
      .max(PROJECT_TAGS_MAX)
      .nullable()
      .optional(),
  })
  .refine(
    (body) => body.name !== undefined || body.maxParallel !== undefined || body.tags !== undefined,
    'specify name, maxParallel or tags',
  );
export type UpdateProjectInput = z.infer<typeof updateProjectInputSchema>;

/**
 * `POST /api/v1/projects/checkout` (multi-project spec, step 4.3) — the clone-from-GitHub body.
 * `name` defaults server-side to the repo name; `checkoutId` is the cockpit's own correlation
 * token, echoed on every `checkout-progress` event so two tabs cloning at once never render each
 * other's progress.
 */
export const checkoutProjectInputSchema = z.object({
  url: z.string().trim().min(1).max(512),
  name: z.string().trim().max(128).optional(),
  checkoutId: z.string().trim().max(128).optional(),
});
export type CheckoutProjectInput = z.infer<typeof checkoutProjectInputSchema>;

/**
 * `POST /api/v1/projects/create` (spec 2026-10-15-create-new-project, a port of
 * open-mercato/cezar#1402) — a fresh git repo at `<projectsDir>/<name>`. `github` present ⇒ also
 * a new GitHub repository under `owner`, which is ALWAYS private: there is deliberately no
 * visibility field, and one must never be added. `template` (`owner/repo` or a GitHub URL)
 * generates the repository from a template instead of starting empty. Progress arrives as
 * `checkout-progress`, keyed by `checkoutId`, like the clone flow.
 */
export const createProjectInputSchema = z.object({
  name: z.string().trim().regex(PROJECT_NAME_PATTERN),
  github: z
    .object({
      owner: z.string().trim().min(1).max(64),
      template: z.string().trim().max(512).optional(),
    })
    .optional(),
  checkoutId: z.string().trim().max(128).optional(),
});
export type CreateProjectInput = z.infer<typeof createProjectInputSchema>;

/** The registered project, plus `warning` when the GitHub repository was created but a later step
 *  (remote, credentials, push) did not finish. The local project is kept and registered; the
 *  warning names the repository and the command that finishes the job. */
export const createProjectResponseSchema = registerProjectResponseSchema.extend({
  warning: z.string().optional(),
});
export type CreateProjectResponse = z.infer<typeof createProjectResponseSchema>;

/** One account a new repository may belong to: the signed-in user first (`personal: true`), then
 *  their organisations. `avatarUrl`/`description` are absent when GitHub gives none. */
export const githubOwnerSchema = z.object({
  login: z.string(),
  personal: z.boolean(),
  avatarUrl: z.string().optional(),
  description: z.string().optional(),
});
export type GithubOwner = z.infer<typeof githubOwnerSchema>;

/** `GET /api/v1/projects/github-owners` — the accounts a new repository may belong to. Never an
 *  error: no `gh`, an unauthenticated one, or a hosted cockpit answers `available: false` with the
 *  reason. */
export const githubOwnersResponseSchema = z.discriminatedUnion('available', [
  z.object({ available: z.literal(true), owners: z.array(githubOwnerSchema) }),
  z.object({ available: z.literal(false), reason: z.string() }),
]);
export type GithubOwnersResponse = z.infer<typeof githubOwnersResponseSchema>;

/** One directory in a `GET /api/v1/fs/browse` listing (multi-project spec, step 4.1). `path` is
 *  absolute — same-origin route, like `ProjectListEntry.root`. */
export const fsBrowseDirSchema = z.object({
  name: z.string(),
  path: z.string(),
  /** Has a `.git` entry — drives the "git" badge. A non-repo folder is still selectable. */
  isRepo: z.boolean(),
});
export type FsBrowseDir = z.infer<typeof fsBrowseDirSchema>;

/** `GET /api/v1/fs/browse?path=` — the folder picker's listing. Rooted at the independently
 *  configured browse root, directories only. */
export const fsBrowseResponseSchema = z.object({
  /** The realpath'd directory actually listed — never the spelling asked for, so the breadcrumb
   *  shows where the picker really is. */
  path: z.string(),
  /** `null` AT the browse root: there is no "up" out of it, and the dialog must render no parent
   *  row rather than one that 400s. */
  parent: z.string().nullable(),
  dirs: z.array(fsBrowseDirSchema),
  /** True when the listing was capped server-side — surfaced honestly instead of showing a
   *  silently short list. */
  truncated: z.boolean(),
});
export type FsBrowseResponse = z.infer<typeof fsBrowseResponseSchema>;

export const checkoutProgressParamsSchema = z.object({ checkoutId: z.string().min(1).max(128) });
export const checkoutProgressResponseSchema = z.object({ progress: checkoutProgressEventSchema.nullable() });
export type CheckoutProgressResponse = z.infer<typeof checkoutProgressResponseSchema>;

/** Register an existing folder; validation precedes registry writes. */
export const registerProjectInputSchema = z.object({
  root: z.string().trim().min(1).max(4096),
});
