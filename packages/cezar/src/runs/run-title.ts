import { githubTaskTitle } from '@open-mercato/cezar-contract/github-task-title';
import { stepKind, type WorkflowDef } from '../workflows/types.ts';
import { extractTaskRefs, refineTaskRefs, titleRefNumber } from './task-refs.ts';

/** Only a composer URL separates an instruction from the subject. Dragged bodies follow a rule. */
export function githubTaskIntent(task: string, limit = 80): string | undefined {
  const [line, url, instruction] = task.trim().split(/\r?\n(?:[ \t]*\r?\n)*/, 3);
  const header = githubTaskTitle(line ?? '');
  if (!header) return undefined;
  const { number, subject } = header;
  const link = /^https:\/\/\S+\/(?:issues|pulls?)\/(\d+)(?:\s+(.+))?$/.exec(url?.trim() ?? '');
  const action = link?.[1] === number ? (link[2] ?? instruction)?.trim() : undefined;
  if (!action || action === '---' || action === subject) return `${number}: ${subject}`;
  // Reserve space for the subject even when the instruction alone fills the row.
  const budget = limit - number.length - 5;
  const reserved = Math.min([...subject].length, Math.floor(budget / 2));
  return `${number}: ${truncateTitle(action, budget - reserved)} — ${subject}`;
}

/**
 * Immediate title shown while a run is queued. The namer's `titleSummary`
 * replaces it once the model answers; this is the honest, permanent fallback
 * when no model is available (#432, spec 2026-07-17-task-auto-naming). When
 * the task references a PR/issue, the number leads: `469: /om-auto-review-pr`.
 */
export function makeRunTitle(task: string, workflow: WorkflowDef): string {
  return truncateTitle(githubTaskIntent(task) ?? defaultTitle(task, workflow));
}

function defaultTitle(task: string, workflow: WorkflowDef): string {
  const firstLine = task.trim().split('\n')[0] ?? '';
  const skill = workflow.steps.find((step) => stepKind(step) === 'agent' && step.skill)?.skill?.trim();
  const contextual = skill && !firstLine.startsWith(`/${skill}`)
    ? `/${skill}${firstLine ? ` ${firstLine}` : ''}`
    : firstLine;
  const refNumber = titleRefNumber(refineTaskRefs(extractTaskRefs(task), skill));
  // `469` or `/om-auto-review-pr 469` reads as `469: /om-auto-review-pr` — the
  // number leads so it survives the tasks table's narrow truncation.
  const skillArg = skill && contextual.startsWith(`/${skill}`) ? contextual.slice(skill.length + 1).trim() : null;
  const body = refNumber !== undefined && skill && (skillArg === '' || /^#?\d+$/.test(skillArg ?? ''))
    ? `/${skill}`
    : contextual;
  return refNumber !== undefined && !body.trimStart().replace(/^#/, '').startsWith(String(refNumber))
    ? `${refNumber}: ${body}`
    : body;
}

function truncateTitle(title: string, limit = 80): string {
  const chars = [...(title || '(untitled task)')];
  return chars.length > limit ? `${chars.slice(0, limit - 1).join('').trimEnd()}…` : chars.join('');
}
