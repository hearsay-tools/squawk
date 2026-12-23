import { z } from 'zod';
import type { CardField, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-contract/cards';
import {
  registerCardKind,
  type CardExecuteContext,
  type CardKindDefinition,
  type CardReconcileContext,
  type CardReconcileOutcome,
} from '../core/card-kind-registry.ts';

/**
 * Built-in `start_task` operator card kind (`.ai/specs/2026-12-06-supervisor-cards.md` §1, §4, §5,
 * Lock & Ownership Table).
 *
 * Agents propose a top-level task with prefilled launch parameters; only the human operator can
 * edit and submit it. Execution runs under operator authority with `clientRequestId = submitToken`
 * and persists `proposedByRunId = ctx.runId` on the created run.
 */

export const startTaskCardInputSchema = z.object({
  task: z.string().trim().min(1).max(200_000),
  title: z.string().trim().min(1).max(160).optional(),
  workflow: z.string().trim().min(1).max(120).optional(),
  skill: z.string().trim().min(1).max(120).optional(),
  runner: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(120).optional(),
  effort: z.string().trim().min(1).max(32).optional(),
  worktree: z.boolean().optional(),
  noWorktree: z.boolean().optional(),
  autonomous: z.boolean().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.workflow !== undefined && value.skill !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['skill'], message: 'workflow and skill cannot be used together' });
  }
});

export type StartTaskCardInput = z.infer<typeof startTaskCardInputSchema>;

export const startTaskCardSubmitSchema = z.object({
  task: z.string().trim().min(1).max(200_000).optional(),
  title: z.string().max(160).optional(),
  workflow: z.string().max(120).optional(),
  skill: z.string().max(120).optional(),
  engine: z.object({
    runner: z.string().max(80).optional(),
    model: z.string().max(120).optional(),
    effort: z.string().max(32).optional(),
  }).strict().optional(),
  worktree: z.boolean().optional(),
  autonomous: z.boolean().optional(),
}).strict().superRefine((value, ctx) => {
  if (optionalTrimmed(value.workflow) !== undefined && optionalTrimmed(value.skill) !== undefined) {
    ctx.addIssue({ code: 'custom', path: ['skill'], message: 'workflow and skill cannot be used together' });
  }
});

export type StartTaskCardSubmit = z.infer<typeof startTaskCardSubmitSchema>;

interface EffectiveStartTaskTarget extends Record<string, unknown> {
  task: string;
  title?: string;
  workflow?: string;
  skill?: string;
  runner?: string;
  model?: string;
  effort?: string;
  worktree: boolean;
  autonomous: boolean;
}

const DEFAULT_SENTINEL = 'default';

function optionalTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function optionalEffort(value: string | undefined): string | undefined {
  const trimmed = optionalTrimmed(value);
  const lowered = trimmed?.toLowerCase();
  return trimmed && lowered !== DEFAULT_SENTINEL && lowered !== 'auto' ? trimmed : undefined;
}

function resolveStartTaskMode(
  input: StartTaskCardInput,
  submit: StartTaskCardSubmit,
): { workflow?: string; skill?: string } {
  if (submit.skill !== undefined) {
    const skill = optionalTrimmed(submit.skill);
    if (skill !== undefined) return { skill };
    const workflow = optionalTrimmed(submit.workflow);
    return workflow !== undefined ? { workflow } : {};
  }
  if (submit.workflow !== undefined) {
    const workflow = optionalTrimmed(submit.workflow);
    return workflow !== undefined ? { workflow } : {};
  }
  const skill = optionalTrimmed(input.skill);
  if (skill !== undefined) return { skill };
  const workflow = optionalTrimmed(input.workflow);
  return workflow !== undefined ? { workflow } : {};
}

function resolveStartTaskTarget(
  input: StartTaskCardInput,
  submit: StartTaskCardSubmit,
): EffectiveStartTaskTarget {
  const task = optionalTrimmed(submit.task) ?? input.task.trim();
  const title = submit.title !== undefined ? optionalTrimmed(submit.title) : optionalTrimmed(input.title);
  const mode = resolveStartTaskMode(input, submit);
  const runner = optionalTrimmed(submit.engine ? submit.engine.runner : input.runner);
  const model = optionalTrimmed(submit.engine ? submit.engine.model : input.model);
  const effort = optionalEffort(submit.engine ? submit.engine.effort : input.effort);
  const defaultWorktree = input.noWorktree ? false : (input.worktree ?? true);
  const worktree = submit.worktree ?? defaultWorktree;
  const autonomous = submit.autonomous ?? (input.autonomous ?? false);
  return {
    task,
    ...(title !== undefined ? { title } : {}),
    ...(mode.workflow !== undefined ? { workflow: mode.workflow } : {}),
    ...(mode.skill !== undefined ? { skill: mode.skill } : {}),
    ...(runner !== undefined ? { runner } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    worktree,
    autonomous,
  };
}

function buildStartTaskFields(input: StartTaskCardInput): CardField[] {
  const defaultWorktree = input.noWorktree ? false : (input.worktree ?? true);
  const runner = optionalTrimmed(input.runner);
  const model = optionalTrimmed(input.model);
  const effort = optionalEffort(input.effort);
  const skill = optionalTrimmed(input.skill);
  const modeField: CardField = skill !== undefined
    ? {
        id: 'skill',
        type: 'text',
        label: 'Skill',
        defaultValue: skill,
        placeholder: 'Skill name',
      }
    : {
        id: 'workflow',
        type: 'text',
        label: 'Workflow',
        defaultValue: input.workflow ?? 'quick-task',
        placeholder: 'quick-task',
      };
  return [
    {
      id: 'task',
      type: 'text',
      label: 'Task prompt',
      defaultValue: input.task,
      placeholder: 'Describe the task to launch',
      multiline: true,
      required: true,
    },
    {
      id: 'title',
      type: 'text',
      label: 'Title',
      defaultValue: input.title ?? '',
      placeholder: 'Auto-generated from task',
    },
    modeField,
    {
      id: 'engine',
      type: 'engine',
      label: 'Agent',
      ...(runner !== undefined ? { runner } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
    },
    {
      id: 'worktree',
      type: 'toggle',
      label: 'Worktree',
      description: 'Changes stay in a separate working copy.',
      defaultValue: defaultWorktree,
    },
    {
      id: 'autonomous',
      type: 'toggle',
      label: 'Autonomous',
      description: 'Let the agent proceed without prompts',
      defaultValue: input.autonomous ?? false,
    },
  ];
}

export const startTaskCardKind: CardKindDefinition<StartTaskCardInput, StartTaskCardSubmit> = {
  kind: 'start_task',
  authority: 'operator',
  allowBlocking: true,
  allowNonBlocking: true,
  allowedNotify: ['never', 'while-open', 'always'],
  defaultBlocking: false,
  defaultNotify: 'while-open',
  inputSchema: startTaskCardInputSchema,
  submitSchema: startTaskCardSubmitSchema,
  describeUi(input: StartTaskCardInput): CardUiDescriptor {
    return {
      fields: buildStartTaskFields(input),
      view: { id: 'task-launch' },
      tabLabel: 'Start task',
      submitLabel: 'Start task',
      dismissLabel: 'Dismiss',
    };
  },
  resolveEffectiveTarget(input: StartTaskCardInput, submit: StartTaskCardSubmit) {
    return resolveStartTaskTarget(input, submit);
  },
  async execute(ctx: CardExecuteContext<StartTaskCardInput, StartTaskCardSubmit>) {
    if (ctx.actor.kind !== 'operator') {
      throw new Error('Only an operator can submit start_task cards.');
    }
    if (!ctx.services) {
      throw new Error('Task creation service is unavailable.');
    }
    const target = (ctx.effectiveTarget as EffectiveStartTaskTarget | undefined)
      ?? resolveStartTaskTarget(ctx.input, ctx.submit);
    const launched = await ctx.services.createTask({
      task: target.task,
      title: target.title,
      workflow: target.workflow,
      skill: target.skill,
      runner: target.runner,
      model: target.model,
      effort: target.effort,
      worktree: target.worktree,
      autonomous: target.autonomous,
      clientRequestId: ctx.submitToken,
      proposedByRunId: ctx.runId,
    });
    return {
      outcomeSummary: `Started task "${launched.title}" (${launched.taskId})`,
      outcomeData: {
        taskId: launched.taskId,
        title: launched.title,
        workflow: launched.workflow,
      },
    };
  },
  async reconcileSubmitting(card: SupervisorCard, ctx?: CardReconcileContext): Promise<CardReconcileOutcome> {
    if (!card.submitToken || !ctx?.services) {
      return { state: 'open' };
    }
    const existing = ctx.services.findRunByClientRequestId(card.submitToken);
    if (!existing) {
      return { state: 'open' };
    }
    return {
      state: 'submitted',
      result: {
        outcomeSummary: `Started task "${existing.title}" (${existing.id})`,
        outcomeData: {
          taskId: existing.id,
          title: existing.title,
          workflow: existing.workflow,
        },
      },
    };
  },
};

export function registerStartTaskCardKind(): void {
  registerCardKind(startTaskCardKind);
}
