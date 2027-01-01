import { MANAGED_WORKTREE } from '../project-paths.ts';
import type { Home } from '../home/home.ts';
import { defined } from '../core/defined.ts';
import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { PROJECT_TAGS_MAX, PROJECT_TAG_MAX_LENGTH } from '@open-mercato/cezar-contract/project-limits';
import { forgeKindOfRemote, forgeWebRoot, remoteRepositoryIdentity } from '../core/forge-registry.ts';
import { createRootProbeCache, type LateListener } from './root-probe-cache.ts';
import { getRepoInfo, getRepoRemote } from '../core/git.ts';
import {
  mergeWriteWorkspaceConfig,
  mergeWriteWorkspaceConfigSync,
  loadWorkspaceConfig,
  type WorkspaceProject,
} from './config.ts';

/**
 * Registry operations: canonical-root registration and slug allocation through merge writes,
 * cached status probes, and unregister-only removal. Atomic replacement does not serialize
 * concurrent merges; removing a registry entry never deletes project files.
 */

/**
 * Slugs the allocator must never hand out: `default` is the reserved alias
 * for the boot project, the rest are the cockpit shell's own top-level path
 * segments. A repo named `default/` becomes `default-2` and can never shadow
 * the alias or a route.
 */
export const RESERVED_PROJECT_IDS: ReadonlySet<string> = new Set([
  'default',
  'new',
  'settings',
  'api',
  'p',
  'assets',
]);

/** Slug length cap — mirrors `PROJECT_ID_RE` (1 head char + up to 63 more). */
const SLUG_MAX = 64;

/**
 * `basename(root)` → slug base: lowercase, runs of `[^a-z0-9-]` become one
 * `-`, edge dashes trimmed so the result matches `^[a-z0-9][a-z0-9-]{0,63}$`.
 * A degenerate basename (e.g. `日本語/`) falls back to `project` rather than
 * ever escaping the slug shape.
 */
function slugBase(root: string): string {
  const base = basename(root)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, SLUG_MAX);
  return base || 'project';
}

/**
 * Allocate a unique slug for `root`: the slug base, deduplicated against
 * `taken` ids AND the reserved ids with a numeric suffix (`api`, `api-2`,
 * `api-3`, …). Suffixed candidates stay within the 64-char cap by truncating
 * the base, never the suffix.
 */
export function allocateProjectSlug(root: string, taken: Iterable<string>): string {
  const used = new Set<string>(RESERVED_PROJECT_IDS);
  for (const id of taken) used.add(id);
  const base = slugBase(root);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) {
    const suffix = `-${n}`;
    const candidate = `${base.slice(0, SLUG_MAX - suffix.length)}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
}

/**
 * Realpath-normalize a root: resolves symlinks and drops trailing slashes, so
 * every spelling of the same directory dedupes to one registry entry. A path
 * that cannot be realpath'd (doesn't exist yet, unreadable) degrades to plain
 * `resolve()` — registration callers guard existence; this module never throws
 * over it.
 */
async function normalizeRoot(root: string): Promise<string> {
  try {
    return await realpath(root);
  } catch {
    return resolve(root);
  }
}

/** True when `path` sits inside a Squawk task worktree (`…/.ai/cezar/worktrees/…`). */
function isInsideTaskWorktree(path: string): boolean {
  return MANAGED_WORKTREE.test(`${path.replaceAll('\\', '/')}/`);
}

/**
 * Registration guard (spec 2026-07-20-multi-project-workspace, "Boot flow"):
 * auto-registration is suppressed — the process still serves the folder
 * normally, it just doesn't pollute the registry — when the resolved
 * `repoRoot` is:
 *
 * - inside any `…/.ai/cezar/worktrees/…` path (task worktrees and nested
 *   `cez` invocations), checked on both the raw and
 *   realpath'd spelling so neither a symlinked prefix nor a literal one
 *   slips through; or
 * - the user's home directory itself (realpath-compared, so a symlinked
 *   `$HOME` still matches).
 */
export async function shouldRegisterProject(repoRoot: string): Promise<boolean> {
  const real = await normalizeRoot(repoRoot);
  if (isInsideTaskWorktree(real) || isInsideTaskWorktree(resolve(repoRoot))) return false;
  const home = await normalizeRoot(homedir());
  return real !== home;
}

/** Starting in a removed folder behaves like `--no-project`, before any store opens. */
export async function removedFromWorkspace(root: string, home: Home): Promise<boolean> {
  const { removedProjects } = await loadWorkspaceConfig(home.workspaceConfig);
  if (!removedProjects?.length) return false;
  const real = await normalizeRoot(root);
  return removedProjects.some(project => project.root === real);
}

/**
 * Register `root` in the workspace registry (idempotent). Known root (by
 * realpath) → bump its `lastOpenedAt` and return the existing entry, id and
 * all. Unknown → allocate a slug and append a new entry via merge-write.
 * Either way the root's cached probe is dropped, so a root that came back
 * (re-cloned after it was deleted) probes fresh (hearsay-tools/squawk#1086).
 */
export async function registerProject(
  root: string,
  source: 'local' | 'checkout' = 'local',
  home: Home,
): Promise<WorkspaceProject> {
  const real = await normalizeRoot(root);
  const now = new Date().toISOString();
  let entry: WorkspaceProject | undefined;
  await mergeWriteWorkspaceConfig((config) => {
    const removed = config.removedProjects?.find(project => project.root === real);
    if (removed) {
      config.removedProjects = config.removedProjects?.filter(project => project.root !== real);
      if (!config.removedProjects?.length) delete config.removedProjects;
    }
    const existing = config.projects.find((p) => p.root === real);
    if (existing) {
      existing.lastOpenedAt = now;
      entry = existing;
      return;
    }
    const taken = [...config.projects, ...(config.removedProjects ?? [])].map(project => project.id);
    entry = {
      id: removed && !taken.includes(removed.id) && !RESERVED_PROJECT_IDS.has(removed.id) ? removed.id : allocateProjectSlug(real, taken),
      root: real,
      name: basename(real),
      addedAt: now,
      lastOpenedAt: now,
      source,
    };
    config.projects.push(entry);
  }, home);
  // The mutator always runs, so `entry` is always set — this satisfies TS.
  if (!entry) throw new Error('registerProject: merge-write did not run the mutator');
  invalidateProjectProbe(real);
  return entry;
}

/**
 * The ONE spelling rule for project tags — applied on every write, never on read.
 *
 * Trimmed, empties dropped, over-long ones truncated, deduped CASE-INSENSITIVELY (the first
 * spelling wins, so `Storefront` typed before `storefront` keeps its capital), capped at
 * `PROJECT_TAGS_MAX`, and sorted so two projects tagged with the same set store and render the
 * same list. Case-insensitive dedupe is what makes tags usable as a grouping key: `API` and `api`
 * grouping into two columns of the same thing is the whole failure this prevents.
 *
 * Returns `undefined` — never `[]` — for an empty result, because the registry stores nothing for
 * an untagged project and `delete entry.tags` is what the writers then do.
 */
export function normalizeProjectTags(tags: readonly string[] | null | undefined): string[] | undefined {
  if (!tags) return undefined;
  const bySpelling = new Map<string, string>();
  for (const raw of tags) {
    const tag = raw.trim().slice(0, PROJECT_TAG_MAX_LENGTH);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (!bySpelling.has(key)) bySpelling.set(key, tag);
    if (bySpelling.size >= PROJECT_TAGS_MAX) break;
  }
  const normalized = [...bySpelling.values()].sort((a, b) =>
    a.localeCompare(b, undefined, { sensitivity: 'base' }),
  );
  return normalized.length > 0 ? normalized : undefined;
}

export type ProjectStatus = 'ok' | 'missing' | 'not-git';

/** The saved fields a project shows. The registry keeps unknown keys, and one can hold a secret. */
type ListedProject = Pick<WorkspaceProject, 'id' | 'root' | 'name' | 'addedAt' | 'lastOpenedAt' | 'source' | 'maxParallel' | 'tags'>;

export interface ProjectListEntry extends ListedProject {
  /** `missing` = root gone/unreadable; `not-git` = exists but no `.git`. */
  status: ProjectStatus;
  /** `git` has not answered yet: an absent branch, forge or repository is unknown, not none. */
  detailsPending?: true;
  /** Current branch when cheaply available (omitted e.g. on an unborn HEAD). */
  branch?: string;
  /** The forge id of the root's remote (#698) — the first registered forge that matches the
   *  remote URL alone, no `gh` probe. Omitted when no forge matches.
   *  The sidebar gates each project group's GitHub tab on this, instead of on
   *  the boot folder's health-level forge answer. */
  forge?: string;
  /** The remote's web root (`https://github.com/owner/repo`), rebuilt from the
   *  parsed remote so it can never carry credentials. What lets a cross-project
   *  surface link a reference the run knows only by NUMBER — the global Tasks
   *  page has one row per project and so cannot use any single repo's base. */
  repoUrl?: string;
  /** Canonical lowercased repository identity (`<host>/<path>`) from the parsed git
   *  remote, independent of registered forges. Credentials and SSH/git ports are stripped.
   *  Absent when the project has no parsable remote. */
  repoIdentity?: string;
}

export interface RootProbe {
  status: ProjectStatus;
  detailsPending?: true | undefined;
  branch?: string | undefined;
  forge?: string | undefined;
  repoUrl?: string | undefined;
  repoIdentity?: string | undefined;
}

/**
 * One registry entry as it may leave the server. Every route and CLI that prints an entry goes
 * through here, and it names each field: the registry keeps keys that Squawk does not know, such
 * as a plugin's webhook with its token, and spreading a saved entry would send them (#589).
 */
export function toProjectListEntry(project: WorkspaceProject, probe: RootProbe): ProjectListEntry {
  return defined({
    id: project.id,
    root: project.root,
    name: project.name,
    addedAt: project.addedAt,
    lastOpenedAt: project.lastOpenedAt,
    source: project.source,
    maxParallel: project.maxParallel,
    tags: project.tags,
    status: probe.status,
    detailsPending: probe.detailsPending,
    branch: probe.branch,
    forge: probe.forge,
    repoUrl: probe.repoUrl,
    repoIdentity: probe.repoIdentity,
  });
}

/** Probe TTL — long enough to coalesce a burst of sidebar renders, short
 *  enough that a deleted repo shows as `missing` on the next real look. */
const PROBE_TTL_MS = 5_000;
/** How long a reader waits for `git`, which can hang, before it answers without the details. */
const PROBE_LATE_MS = 1_000;
const probeCache = createRootProbeCache({ compute: computeProbe, now: () => Date.now(), ttlMs: PROBE_TTL_MS, lateMs: PROBE_LATE_MS });

export function invalidateProjectProbe(root: string): void {
  probeCache.invalidate(root);
}

/** Test hook: drop cached probes so status changes are visible immediately. */
export function clearProjectProbeCache(): void {
  probeCache.clear();
}

/** The folder's state from file metadata alone, with no `git` process. */
async function folderStatus(root: string): Promise<ProjectStatus> {
  try {
    if (!(await stat(root)).isDirectory()) return 'missing';
  } catch {
    return 'missing';
  }
  try {
    // `.git` may be a dir (normal clone) or a file (worktree/submodule) —
    // a bare stat covers both without shelling out.
    await stat(join(root, '.git'));
  } catch {
    return 'not-git';
  }
  return 'ok';
}

async function computeProbe(root: string): Promise<RootProbe> {
  const status = await folderStatus(root);
  if (status !== 'ok') return { status };
  // Branch and forge are best-effort garnish: getRepoInfo never throws (null
  // on e.g. an unborn HEAD), and a repo without either is still status ok.
  const info = await getRepoInfo(root);
  // An unborn HEAD has no repo info, but its remote still names the forge (a clone of an empty
  // repository keeps its GitHub tab).
  const remote = info ? info.remote : await getRepoRemote(root);
  const forge = forgeKindOfRemote(remote);
  const repoUrl = forgeWebRoot(remote);
  const repoIdentity = remoteRepositoryIdentity(remote);
  return {
    status: 'ok',
    ...(info?.branch ? { branch: info.branch } : {}),
    ...(forge ? { forge } : {}),
    ...(repoUrl ? { repoUrl } : {}),
    ...(repoIdentity ? { repoIdentity } : {}),
  };
}

/**
 * One root's `status` (+`branch`) through the same TTL cache `listProjects`
 * uses. Exported for `POST /api/projects` (step 4.2): the register route
 * answers with the freshly registered entry and must hand the cockpit the
 * SAME shape the list route does — one project, one shape, whichever route
 * produced it.
 *
 * When `git` does not answer in time, the folder is read again, so `missing` and `not-git` stay
 * exact, and the last known details stand in (`detailsPending` when there are none). `onLate` is
 * then called once when the details arrive and differ.
 */
export async function probeProjectStatus(root: string, onLate?: LateListener): Promise<RootProbe> {
  const read = await probeCache.read(root, onLate);
  if (!read.late) return read.result;
  const status = await folderStatus(root);
  if (status !== 'ok') return { status };
  return read.last?.status === 'ok' ? read.last : { status, detailsPending: true };
}

/**
 * Registry entries in stored order, each with its `status` (+`branch` when
 * available). Probes run concurrently and are TTL-cached per root. A
 * `missing` project is only ever *listed* — callers must never instantiate a
 * context for it. `onLate` is `probeProjectStatus`'s.
 */
export async function listProjects(home: Home, onLate?: LateListener): Promise<ProjectListEntry[]> {
  const config = await loadWorkspaceConfig(home.workspaceConfig);
  return Promise.all(
    config.projects.map(async (project) => toProjectListEntry(project, await probeProjectStatus(project.root, onLate))),
  );
}

/**
 * Remove `id` from the registry. Returns false when no such entry exists.
 * Pure unregistration: nothing inside the repo (worktrees, `.ai/cezar/`,
 * run history) is touched. Remember only the root and slug, not project settings or secrets.
 */
export async function removeProject(id: string, home: Home): Promise<boolean> {
  return removeProjectSync(id, home);
}

/** Do not yield between checking for writes and detaching the context in the HTTP handler. */
export function removeProjectSync(id: string, home: Home, expectedRoot?: string): boolean {
  let removedRoot: string | undefined;
  mergeWriteWorkspaceConfigSync((config) => {
    const entry = config.projects.find((p) => p.id === id);
    if (!entry || (expectedRoot !== undefined && entry.root !== expectedRoot)) return;
    removedRoot = entry.root;
    config.projects = config.projects.filter((p) => p.id !== id);
    (config.removedProjects ??= []).push({ id, root: entry.root });
  }, home);
  if (removedRoot) invalidateProjectProbe(removedRoot);
  return removedRoot !== undefined;
}
