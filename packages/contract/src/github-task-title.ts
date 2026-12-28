import type { RunRecord } from './runs.ts';

/** Recognize the GitHub composer header, including the old stored fallback with a skill prefix. */
export function githubTaskTitle(line: string): { number: string; subject: string } | undefined {
  const match = /^(?:(\d+): )?(?:\/\S+ )?(?:Fix GitHub issue|Address GitHub pull request) #(\d+): (.+)$/.exec(line);
  if (!match || (match[1] && match[1] !== match[2])) return undefined;
  const subject = match[3]!.replace(/^\[Task\]:\s*/i, '').trim();
  return subject ? { number: match[2]!, subject } : undefined;
}

/** Use the same saved name in the cockpit, task briefs and wait rows. */
export function savedRunTitle(run: Pick<RunRecord, 'title' | 'titleSummary' | 'titleOrigin'>): string {
  const summary = run.titleSummary;
  if (run.titleOrigin === 'user' || run.titleOrigin === 'marker') return summary ?? run.title;
  if (summary !== undefined && !/[.!?][A-Z]/.test(summary)) return summary;
  // Older queued titles already lost the tail. Recover the subject without changing saved runs.
  const header = /^\d+: /.test(run.title) ? githubTaskTitle(run.title) : undefined;
  return header ? `${header.number}: ${header.subject}` : run.title;
}
