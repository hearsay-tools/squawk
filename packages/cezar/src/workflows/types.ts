import { z } from 'zod';
import type { ConfiguredSpawnGrant } from '@open-mercato/cezar-contract/spawn-grant';
import type { WakeLimit } from '@open-mercato/cezar-contract/task-options';
import type { ToolGrant } from '../core/agent-runner.ts';
import { runnerDefinition, resolveRunnerId } from '../core/runner-registry.ts';

import { workflowStepDefSchema as workflowStepSchema, workflowDefSchema } from '@open-mercato/cezar-contract/workflows';
import { workflowFileSchema } from '@open-mercato/cezar-contract/workflow-file';
export { workflowStepSchema, workflowDefSchema, workflowFileSchema };
export type WorkflowStepDef = z.infer<typeof workflowStepSchema>;
export type WorkflowDoc = z.infer<typeof workflowFileSchema>;
export type WorkflowDef = z.infer<typeof workflowDefSchema>;

/** `skills: [a, b]` → agent steps, one per skill, each running `{{task}}`. */
export function skillsToSteps(skills: string[]): WorkflowStepDef[] {
  const used = new Set<string>();
  return skills.map((skill) => {
    let id = skill;
    for (let n = 2; used.has(id); n++) id = `${skill}-${n}`;
    used.add(id);
    return { id, name: skill, skill, prompt: '{{task}}' };
  });
}

/** Resolve the steps/skills XOR into plain steps. */
export function normalizeWorkflowDoc(doc: WorkflowDoc): {
  name: string;
  description?: string;
  allowWorkers?: boolean;
  allowMessaging?: boolean;
  wakeLimit?: WakeLimit;
  spawnGrant?: ConfiguredSpawnGrant;
  steps: WorkflowStepDef[];
} {
  return {
    name: doc.name,
    ...(doc.description ? { description: doc.description } : {}),
    ...(doc.allowWorkers !== undefined ? { allowWorkers: doc.allowWorkers } : {}),
    ...(doc.allowMessaging !== undefined ? { allowMessaging: doc.allowMessaging } : {}),
    ...(doc.wakeLimit !== undefined ? { wakeLimit: doc.wakeLimit } : {}),
    ...(doc.spawnGrant !== undefined ? { spawnGrant: doc.spawnGrant } : {}),
    steps: doc.steps ?? skillsToSteps(doc.skills ?? []),
  };
}

/**
 * The inverse of `skillsToSteps`: when every step is a plain "apply this
 * skill to the task" agent step, return the skill list — the workflow can be
 * written in the portable compact form. Anything richer (checks, custom
 * prompts, per-step models/accounts/tools, loops) returns null — the compact
 * form carries skill names only, so any other field would be dropped on save.
 */
export function skillStackOf(steps: WorkflowStepDef[]): string[] | null {
  const skills: string[] = [];
  for (const s of steps) {
    if (stepKind(s) !== 'agent' || !s.skill) return null;
    if (s.prompt !== undefined && s.prompt !== '{{task}}') return null;
    if (s.name !== undefined && s.name !== s.skill) return null;
    if (s.stage !== undefined || s.timeoutMs !== undefined || s.model || s.effort !== undefined || s.runner || s.agentProfile || s.allowedTools || s.bashAllowlist || s.onFail) return null;
    skills.push(s.skill);
  }
  return skills.length ? skills : null;
}

export function stepKind(step: { kind?: 'agent' | 'check' | 'plugin' | undefined; command?: string | undefined }): 'agent' | 'check' | 'plugin' {
  return step.kind === 'plugin' ? 'plugin' : step.kind === 'check' || step.command ? 'check' : 'agent';
}

/**
 * Tell each chained agent step to complete its own goal before squawk_done. An earlier step’s done
 * report does not complete a later step’s work. Steps share the task.
 */
export function chainStepNote(steps: WorkflowStepDef[], index: number): string | undefined {
  const step = steps[index];
  if (!step || stepKind(step) !== 'agent') return undefined;
  const total = steps.filter((s) => stepKind(s) === 'agent').length;
  if (total <= 1) return undefined;
  const position = steps.slice(0, index).filter((s) => stepKind(s) === 'agent').length + 1;
  // `name` first: it is what the author called the step and what the GUI rail
  // shows. A `skill` is only ever a support for the step's goal, so naming it
  // as the goal would displace the task text the note sits above.
  const label = step.name ? `"${step.name}"` : step.skill ? `the "${step.skill}" skill` : 'this step';
  const sentences = [
    `This run is a chain of ${total} agent steps; you are running step ${position} of ${total}.`,
    `Your job in THIS step is ${label} — do its work in full.`,
  ];
  // Only steps that HAVE a predecessor; on step 1 the premise would be false.
  if (position > 1) {
    sentences.push(
      `An earlier step in this same run may already have reported its own work done (in its ` +
        `report); that does not mean step ${position}'s work is done.`,
    );
  }
  sentences.push(
    `Call squawk_done only once step ${position}'s own goal is achieved, not just the run's overall task.`,
  );
  // hearsay-tools/cezarion#1620: the step completes only on that signal.
  if (position < total) sentences.push(`Squawk starts step ${position + 1} only after that signal; a turn that ends without it keeps step ${position} open.`);
  return sentences.join(' ');
}

/**
 * Structural checks beyond the per-step schema: ids must be unique and every
 * `onFail.retry` must reference an *earlier* step (loops only go backwards).
 * Returns a human-readable problem, or null when the list is sound. Shared by
 * the file loader and the inline-steps / save-workflow API routes (spec 008).
 */
export function stepsIssue(steps: WorkflowStepDef[]): string | null {
  const ids = steps.map((s) => s.id);
  const dup = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dup) return `duplicate step id "${dup}"`;
  for (const [i, s] of steps.entries()) {
    if (!s.onFail) continue;
    const target = ids.indexOf(s.onFail.retry);
    if (target < 0 || target >= i) {
      return `step "${s.id}": onFail.retry must reference an earlier step (got "${s.onFail.retry}")`;
    }
  }
  return null;
}

/** Tools an agent step gets when the workflow doesn't say otherwise. */
export const DEFAULT_ALLOWED_TOOLS = ['Read', 'Edit', 'Write', 'Grep', 'Glob', 'Bash'];

export function allowedToolsForStep(
  step: { allowedTools?: string[] | undefined } | undefined,
  backend: string | undefined,
): string[] {
  if (step?.allowedTools) return [...step.allowedTools];
  const extras = extrasFor(backend);
  return extras.length === 0 ? [...DEFAULT_ALLOWED_TOOLS] : [...DEFAULT_ALLOWED_TOOLS, ...extras];
}

/** Extra tools unioned onto the default when a step does not set allowedTools: the runner
 *  definition's `extraTools`. */
function extrasFor(backend: string | undefined): readonly string[] {
  return runnerDefinition(resolveRunnerId(backend)).extraTools;
}

/** Tool lists as a workflow step and a worker identity store them. */
export type ToolGrantLists = { allowedTools?: string[] | undefined; bashAllowlist?: string[] | undefined };

/**
 * The `ToolGrant` one step's session runs with, resolved once before the runner
 * (hearsay-tools/cezarion#1810). An owned worker's pinned grants come from its parent at
 * spawn and win over its step; otherwise the step's own list, or this runner's default
 * when it sets none. Lists stay lists on disk; only the runner sees the kind.
 */
export function stepToolGrant(
  pinned: ToolGrantLists | undefined,
  step: ToolGrantLists | undefined,
  backend: string | undefined,
): ToolGrant {
  const source = pinned ?? step;
  const bash = source?.bashAllowlist === undefined ? {} : { bashAllowlist: [...source.bashAllowlist] };
  if (pinned) return pinned.allowedTools === undefined ? { kind: 'unset', ...bash } : { kind: 'inherited', tools: [...pinned.allowedTools], ...bash };
  if (step?.allowedTools) return { kind: 'explicit', tools: [...step.allowedTools], ...bash };
  return { kind: 'step-default', tools: allowedToolsForStep(undefined, backend), ...bash };
}

/** A grant's lists, for the settings the session's workers inherit (`narrowGrants`). */
export function toolGrantLists(grant: ToolGrant): ToolGrantLists {
  return {
    ...(grant.kind === 'unset' ? {} : { allowedTools: [...grant.tools] }),
    ...(grant.bashAllowlist === undefined ? {} : { bashAllowlist: [...grant.bashAllowlist] }),
  };
}

/** One task step applying the selected skill to the user's task. */
export function skillTaskSteps(name: string): WorkflowStepDef[] {
  return [{ id: 'task', name, skill: name, prompt: '{{task}}' }];
}

/** Wrap an inline chain as an ad-hoc workflow. */
export function plannedWorkflow(steps: WorkflowStepDef[]): WorkflowDef {
  return { name: '(planned)', source: 'built-in', steps };
}

/** Validate the mutually exclusive skill/workflow flags before discovery. */
export function skillFlagIssue(flags: { skill?: string | undefined; workflow?: string | undefined }): string | undefined {
  if (flags.skill !== undefined && flags.workflow !== undefined) {
    return '--skill and --workflow cannot be used together';
  }
  if (flags.skill !== undefined && !flags.skill.trim()) return '--skill must name a skill';
  return undefined;
}

/**
 * `--runner` and its permanent alias `--backend` (hearsay-tools/cezarion#632). Both may be given
 * with one value; two different values are a usage error. The caller maps the result onto its
 * own wire field (`runner` on the run API, `backend` on a worker spawn).
 */
export function runnerFlag(flags: { runner?: string | undefined; backend?: string | undefined }): { runner?: string; issue?: string } {
  const { runner, backend } = flags;
  if (runner !== undefined && backend !== undefined && runner !== backend) {
    return { issue: `--runner ${runner} and --backend ${backend} name different runners; pass one --runner` };
  }
  const selected = runner ?? backend;
  return selected === undefined ? {} : { runner: selected };
}

/** The zero-config workflow: one agent step that just does the task. */
export const QUICK_TASK_WORKFLOW: WorkflowDef = {
  name: 'quick-task',
  description: 'One agent run on your task — no ceremony.',
  source: 'built-in',
  steps: [
    {
      id: 'task',
      name: 'Do the task',
      prompt: '{{task}}',
    },
  ],
};
