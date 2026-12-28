/** Recognize the GitHub composer header, including the old stored fallback with a skill prefix. */
export function githubTaskTitle(line: string): { number: string; subject: string } | undefined {
  const match = /^(?:(\d+): )?(?:\/\S+ )?(?:Fix GitHub issue|Address GitHub pull request) #(\d+): (.+)$/.exec(line);
  if (!match || (match[1] && match[1] !== match[2])) return undefined;
  const subject = match[3]!.replace(/^\[Task\]:\s*/i, '').trim();
  return subject ? { number: match[2]!, subject } : undefined;
}
