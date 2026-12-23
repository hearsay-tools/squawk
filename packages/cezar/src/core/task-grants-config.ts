import { readFileSync } from 'node:fs';
import {
  configuredSpawnGrantSchema,
  DEFAULT_ROOT_SPAWN_GRANT,
  type ConfiguredSpawnGrant,
  type SpawnGrant,
} from '@open-mercato/cezar-contract/spawn-grant';
import { wakeLimitSchema, type WakeLimit } from '@open-mercato/cezar-contract/task-options';
import { z } from 'zod';
import { readProjectPath } from '../project-paths.ts';

/** Per-project task grant settings read from `.ai/squawk/config.json`. */
export interface ProjectTaskGrants {
  readonly allowWorkers: boolean;
  readonly allowMessaging: boolean;
  /** Explicit project spawn grant when configured and valid; undefined when using the built-in default. */
  readonly spawnGrant: ConfiguredSpawnGrant | undefined;
  /** Project default for new tasks' timer wake-up limit; undefined when unset or invalid. */
  readonly wakeLimit: WakeLimit | undefined;
}

const rawBooleanSchema = z.boolean();

function parseRawObject(repoRoot: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(readProjectPath(repoRoot, 'config.json'), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Synchronously read project-level task grant defaults from `.ai/squawk/config.json`
 * (via `readProjectPath`).
 *
 * Zero-config and additive-safe: missing/unreadable files degrade to built-in defaults, and
 * an invalid key degrades only itself without affecting sibling keys.
 */
export function readProjectTaskGrantsSync(repoRoot: string | undefined): ProjectTaskGrants {
  if (!repoRoot) return { allowWorkers: true, allowMessaging: true, spawnGrant: undefined, wakeLimit: undefined };
  const raw = parseRawObject(repoRoot);
  if (!raw) return { allowWorkers: true, allowMessaging: true, spawnGrant: undefined, wakeLimit: undefined };
  const allowWorkers = rawBooleanSchema.safeParse(raw.allowWorkers);
  const allowMessaging = rawBooleanSchema.safeParse(raw.allowMessaging);
  const spawnGrant = raw.spawnGrant === undefined ? undefined : configuredSpawnGrantSchema.safeParse(raw.spawnGrant);
  return {
    allowWorkers: allowWorkers.success ? allowWorkers.data : true,
    allowMessaging: allowMessaging.success ? allowMessaging.data : true,
    spawnGrant: spawnGrant?.success ? spawnGrant.data : undefined,
    wakeLimit: wakeLimitSchema.safeParse(raw.wakeLimit).data,
  };
}

/** Resolve the effective root spawn grant for a project config. */
export function resolveProjectSpawnGrant(config: { spawnGrant?: ConfiguredSpawnGrant | undefined }): ConfiguredSpawnGrant {
  return config.spawnGrant ?? DEFAULT_ROOT_SPAWN_GRANT;
}

/** Resolve the effective `allowWorkers` and `allowMessaging` defaults for a project config. */
export function resolveProjectTaskAccess(config: {
  allowWorkers?: boolean | undefined;
  allowMessaging?: boolean | undefined;
}): { allowWorkers: boolean; allowMessaging: boolean } {
  return {
    allowWorkers: config.allowWorkers ?? true,
    allowMessaging: config.allowMessaging ?? true,
  };
}

/** Resolve the explicit spawn grant to stamp on a newly initialized root delegation record. */
export function projectRootSpawnGrant(repoRoot: string | undefined): SpawnGrant | undefined {
  return readProjectTaskGrantsSync(repoRoot).spawnGrant;
}

/** Resolve the explicit spawn grant for a new root delegation record: workflow overrides project config. */
export function resolveRootSpawnGrant(repoRoot: string | undefined, workflowSpawnGrant?: SpawnGrant): SpawnGrant | undefined {
  return workflowSpawnGrant ?? projectRootSpawnGrant(repoRoot);
}

/** Resolve the effective root spawn grant for a launching root task before delegation is committed. */
export function effectiveRootSpawnGrant(repoRoot: string | undefined, workflowSpawnGrant?: SpawnGrant): SpawnGrant {
  return workflowSpawnGrant ?? resolveProjectSpawnGrant(readProjectTaskGrantsSync(repoRoot));
}
