import { legacyRunsBeside, runDataDir } from '../legacy-runs.ts';
import { lstatSync, readdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import { describeProcesses, isCurrentProcess, type WorkerProcessRecord } from '../core/process-stat.ts';

/** Terminal task intent survives loss/quarantine of the public run index. Starting a new
 * generation replaces this entire checkpoint, so an old cleanup cannot authorize reuse. */
export const workerExecutionSchema = z.object({
  generation: z.string().uuid(), phase: z.enum(['queued', 'starting', 'complete']), neverMaterialized: z.literal(true).optional(),
  // Settlement after a same-boot crash with unverified holders is not exit proof (hearsay-tools/cezarion#839).
  abandoned: z.literal(true).optional(),
  // A crashed controller's generation, settled once its recorded sessions were gone: what it left
  // in the worker's scope is stopped by the next Continue (ADR 0032).
  interrupted: z.literal(true).optional(),
  // Non-worker execution revision this completed proof attests to (E4 S5 Decision 4).
  executionRevision: z.number().int().nonnegative().optional(),
  scratchCleanup: z.object({ resourceId: z.string().uuid().optional(), path: z.string().refine(isAbsolute) }).strict().optional(),
}).strict().refine(proof => ((!proof.neverMaterialized && !proof.scratchCleanup && !proof.abandoned && !proof.interrupted && proof.executionRevision === undefined) || proof.phase === 'complete') &&
  !(proof.abandoned && proof.neverMaterialized));
export type WorkerExecution = z.infer<typeof workerExecutionSchema>;

const WORKER_EVIDENCE_PATTERN = /^([0-9a-f-]{36})\.(?:identity|execution|processes|scope)\.json(?:\..*\.tmp)?$/i;
const WORKER_IDENTITY_PATTERN = /^([0-9a-f-]{36})\.identity\.json(?:\..*\.tmp)?$/i;
const TASK_EXECUTION_PATTERN = /^([0-9a-f-]{36})\.execution\.json$/i;

/** Presence, not parseability, reserves scratch. Unknown evidence must never turn into an
 * orphan merely because runs.json was missing, partly salvaged, or unreadable. Undefined
 * means enumeration itself is uncertain: callers retain all scratch and retry later. A task the
 * project move left in `.ai/cezar/` keeps its evidence there; only such a task's own evidence
 * files reserve it, so a kept task that never was a worker stays deletable. */
export function workerEvidenceRunIds(dataDir: string): string[] | undefined {
  return matchingEvidenceRunIds(dataDir, WORKER_EVIDENCE_PATTERN);
}

/** Orphan `<uuid>.identity.json` sidecars that refuse non-worker history deletion (E4 Decision 4). */
export function workerIdentityRunIds(dataDir: string): string[] | undefined {
  return matchingEvidenceRunIds(dataDir, WORKER_IDENTITY_PATTERN);
}

/** Direct O(1) check for `<uuid>.identity.json` beside one task (no `runs/` directory scan). */
export function workerIdentityFileState(dataDir: string, id: string): 'present' | 'absent' | 'unknown' {
  if (!z.string().uuid().safeParse(id).success) return 'absent';
  const runsDir = join(dataDir, 'runs');
  try {
    const dirStat = lstatSync(runsDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || realpathSync(runsDir) !== resolve(runsDir)) return 'unknown';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unknown';
  }
  try {
    lstatSync(join(runsDir, `${id}.identity.json`));
    return 'present';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'absent' : 'unknown';
  }
}

/** UUIDs with a committed `<uuid>.execution.json` sidecar (used by restart orphan recovery, E4 S5). */
export function taskExecutionRunIds(dataDir: string): string[] | undefined {
  return matchingEvidenceRunIds(dataDir, TASK_EXECUTION_PATTERN);
}

function matchingEvidenceRunIds(dataDir: string, pattern: RegExp): string[] | undefined {
  let kept: Set<string>;
  try { kept = new Set(legacyRunsBeside(dataDir)); } catch { return undefined; } // an unreadable list: uncertain
  const own = evidenceIdsIn(join(dataDir, 'runs'), pattern);
  // Every listed task resolves to the same legacy directory, `.ai/cezar/` beside `dataDir`.
  const legacy = kept.size === 0 ? [] : evidenceIdsIn(join(runDataDir(dataDir, [...kept][0]!), 'runs'), pattern);
  if (own === undefined || legacy === undefined) return undefined;
  return [...new Set([...own, ...legacy.filter(id => kept.has(id))])];
}

function evidenceIdsIn(dir: string, pattern: RegExp): string[] | undefined {
  try {
    if (!lstatSync(dir).isDirectory() || realpathSync(dir) !== resolve(dir)) return undefined;
    return readdirSync(dir).flatMap(name => {
      const match = pattern.exec(name);
      return match && z.string().uuid().safeParse(match[1]).success ? [match[1]!] : [];
    });
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? [] : undefined; }
}

/** Why a worker execution may not start, and the command that gets past it (hearsay-tools/squawk#867). */
export class WorkerAdmissionRefusal extends Error {
  readonly next: string;
  constructor(cause: string, next: string) {
    super(cause);
    this.next = next;
  }
}

export const SPAWN_NEXT = 'spawn a new worker with the instruction';
export const TASK_NEXT = 'start a new task';
export type ExecutionSubject = 'worker' | 'task';

/** The previous execution when it lets a new one start: complete, or queued and never started. */
export function admissibleExecution(prior: WorkerExecution | undefined, subject: ExecutionSubject = 'worker'): WorkerExecution {
  const next = subject === 'worker' ? SPAWN_NEXT : TASK_NEXT;
  if (prior?.abandoned) throw new WorkerAdmissionRefusal(`the ${subject} execution was abandoned`, next);
  if (!prior || (prior.phase !== 'queued' && prior.phase !== 'complete')) {
    const retry = subject === 'worker'
      ? `retry the same command after it ends; if this repeats, ${SPAWN_NEXT}`
      : `Continue after it settles; if this repeats, ${TASK_NEXT}`;
    throw new WorkerAdmissionRefusal(`the previous execution is not proven finished (checkpoint ${prior?.phase ?? 'missing'})`, retry);
  }
  return prior;
}

/** The refusal for live holders of the task's paths; no PID means the holder proof was unreadable. */
export function holderRefusal(
  holders: readonly number[],
  record?: WorkerProcessRecord | 'absent' | 'unknown',
  subject: ExecutionSubject = 'worker',
): WorkerAdmissionRefusal {
  const controller = typeof record === 'object' ? record.controller : undefined;
  if (controller && !isCurrentProcess(controller) && holders.includes(controller.pid)) return controllerRefusal(controller.pid, subject);
  const next = subject === 'worker' ? SPAWN_NEXT : TASK_NEXT;
  return holders.length
    ? new WorkerAdmissionRefusal(`live processes of the previous session ${describeProcesses(holders)} prevent a new execution`, 'wait for those session processes to end, then retry the same command')
    : new WorkerAdmissionRefusal(`ownership or termination of the ${subject}'s previous session is not proven`, `retry the same command; if this repeats, ${next}`);
}

/** Both orphan recovery and normal admission explain the same controller ownership rule. */
export function controllerRefusal(pid: number, subject: ExecutionSubject = 'worker'): WorkerAdmissionRefusal {
  return new WorkerAdmissionRefusal(`another live controller ${describeProcesses([pid])} still owns the ${subject}'s execution`,
    `wait for that controller to end the ${subject} execution, then retry the same command`);
}

/** The refusal a failed admission returns: its own cause and next step. Only an error without
 *  a message falls back to `fallback`. */
export function admissionRefusal(error: unknown, fallback: string): { ok: false; error: string; next?: string } {
  if (error instanceof WorkerAdmissionRefusal) return { ok: false, error: error.message, next: error.next };
  return { ok: false, error: error instanceof Error && error.message ? error.message : fallback };
}
