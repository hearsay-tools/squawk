import { z } from 'zod';
import { EFFORT_LEVELS } from '@open-mercato/cezar-contract/effort';
import type { CardField, CardUiDescriptor, SupervisorCard } from '@open-mercato/cezar-contract/cards';
import {
  registerCardKind,
  type CardExecuteContext,
  type CardKindDefinition,
  type CardReconcileContext,
  type CardReconcileOutcome,
} from '../core/card-kind-registry.ts';
import { registeredRunners, runnersSealed } from '../core/runner-registry.ts';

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
  runner: z.string().trim().min(1).max(64).optional(),
  model: z.string().trim().min(1).max(120).optional(),
  effort: z.string().trim().min(1).max(32).optional(),
  worktree: z.boolean().optional(),
  noWorktree: z.boolean().optional(),
  autonomous: z.boolean().optional(),
}).strict();

export type StartTaskCardInput = z.infer<typeof startTaskCardInputSchema>;

export const startTaskCardSubmitSchema = z.object({
  task: z.string().trim().min(1).max(200_000).optional(),
  title: z.string().max(160).optional(),
  workflow: z.string().max(120).optional(),
  runner: z.string().max(80).optional(),
  model: z.string().max(120).optional(),
  effort: z.string().max(32).optional(),
  worktree: z.boolean().optional(),
  autonomous: z.boolean().optional(),
}).strict();

export type StartTaskCardSubmit = z.infer<typeof startTaskCardSubmitSchema>;

interface EffectiveStartTaskTarget extends Record<string, unknown> {
  task: string;
  title?: string;
  workflow?: string;
  runner?: string;
  model?: string;
  effort?: string;
  worktree: boolean;
  autonomous: boolean;
}

const DEFAULT_SENTINEL = 'default';
const DEFAULT_RUNNER_OPTION = '__squawk_default__';
const RUNNER_OPTION_PREFIX = 'runner:';

function optionalTrimmed(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function encodeRunnerOption(runnerId: string): string {
  return `${RUNNER_OPTION_PREFIX}${runnerId}`;
}

function optionalRunner(value: string | undefined): string | undefined {
  const trimmed = optionalTrimmed(value);
  if (!trimmed || trimmed === DEFAULT_RUNNER_OPTION) return undefined;
  if (trimmed.startsWith(RUNNER_OPTION_PREFIX)) {
    return optionalTrimmed(trimmed.slice(RUNNER_OPTION_PREFIX.length));
  }
  return trimmed;
}

function optionalEffort(value: string | undefined): string | undefined {
  const trimmed = optionalTrimmed(value);
  const lowered = trimmed?.toLowerCase();
  return trimmed && lowered !== DEFAULT_SENTINEL && lowered !== 'auto' ? trimmed : undefined;
}

function resolveStartTaskTarget(
  input: StartTaskCardInput,
  submit: StartTaskCardSubmit,
): EffectiveStartTaskTarget {
  const task = optionalTrimmed(submit.task) ?? input.task.trim();
  const title = submit.title !== undefined ? optionalTrimmed(submit.title) : optionalTrimmed(input.title);
  const workflow = submit.workflow !== undefined ? optionalTrimmed(submit.workflow) : optionalTrimmed(input.workflow);
  const runner = submit.runner !== undefined ? optionalRunner(submit.runner) : optionalTrimmed(input.runner);
  const model = submit.model !== undefined ? optionalTrimmed(submit.model) : optionalTrimmed(input.model);
  const effort = submit.effort !== undefined ? optionalEffort(submit.effort) : optionalEffort(input.effort);
  const defaultWorktree = input.noWorktree ? false : (input.worktree ?? true);
  const worktree = submit.worktree ?? defaultWorktree;
  const autonomous = submit.autonomous ?? (input.autonomous ?? false);
  return {
    task,
    ...(title !== undefined ? { title } : {}),
    ...(workflow !== undefined ? { workflow } : {}),
    ...(runner !== undefined ? { runner } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    worktree,
    autonomous,
  };
}

function runnerOptions(proposedRunner: string | undefined): Array<{ value: string; label: string }> {
  const options: Array<{ value: string; label: string }> = [{ value: DEFAULT_RUNNER_OPTION, label: 'Default' }];
  const seen = new Set<string>();
  if (runnersSealed()) {
    for (const runner of registeredRunners()) {
      seen.add(runner.id);
      options.push({ value: encodeRunnerOption(runner.id), label: runner.id });
    }
  }
  if (proposedRunner && !seen.has(proposedRunner)) {
    options.push({ value: encodeRunnerOption(proposedRunner), label: proposedRunner });
  }
  return options;
}

function effortOptions(): Array<{ value: string; label: string }> {
  return [
    { value: DEFAULT_SENTINEL, label: 'Default' },
    ...EFFORT_LEVELS.map((level) => ({ value: level, label: level[0]!.toUpperCase() + level.slice(1) })),
  ];
}

function buildStartTaskFields(input: StartTaskCardInput): CardField[] {
  const defaultWorktree = input.noWorktree ? false : (input.worktree ?? true);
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
    {
      id: 'workflow',
      type: 'text',
      label: 'Workflow',
      defaultValue: input.workflow ?? 'quick-task',
      placeholder: 'quick-task',
    },
    {
      id: 'runner',
      type: 'single_select',
      label: 'Runner',
      header: 'Runner',
      options: runnerOptions(input.runner),
      defaultValue: input.runner ? encodeRunnerOption(input.runner) : DEFAULT_RUNNER_OPTION,
    },
    {
      id: 'model',
      type: 'text',
      label: 'Model',
      defaultValue: input.model ?? '',
      placeholder: 'Runner default',
    },
    {
      id: 'effort',
      type: 'single_select',
      label: 'Effort',
      header: 'Effort',
      options: effortOptions(),
      defaultValue: optionalEffort(input.effort) ?? DEFAULT_SENTINEL,
    },
    {
      id: 'worktree',
      type: 'toggle',
      label: 'Isolated worktree',
      description: 'Run the new task in its own git worktree',
      defaultValue: defaultWorktree,
    },
    {
      id: 'autonomous',
      type: 'toggle',
      label: 'Autonomous',
      description: 'Auto-continue turns without pausing for user input',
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
      submitLabel: 'Start',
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
