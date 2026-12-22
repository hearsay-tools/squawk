import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { BriefBranch } from './task-brief-branch.ts';
import type { BriefPullRequest } from './task-brief-pull-requests.ts';
import type { BriefNote, BriefWorker, Listed, TaskBrief } from './task-brief.ts';
import { UNAVAILABLE, type Fact } from './task-facts.ts';

/** One line of text from another source: a file name, a title or a subject cannot start a new line. */
function inline(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
}

/** The agent's own paragraphs, which cannot open a section beside Squawk's, nor a code fence or an HTML block over them. */
function paragraph(text: string): string {
  return text.replace(/^(\s*)([#<]|`{3}|~{3})/gm, '$1\\$2').replace(/^(\s*)([=-]+\s*)$/gm, '$1\\$2');
}

function minute(iso: string): string {
  const time = new Date(iso);
  return Number.isNaN(time.getTime()) ? inline(iso) : `${time.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

function section(title: string, lines: readonly string[]): string[] {
  return [`## ${title}`, '', ...lines, ''];
}

function bullets(items: readonly string[] | undefined): string[] {
  return (items ?? []).map(item => `- ${inline(item)}`);
}

function factLines<T>(fact: Fact<T>, lines: (value: T) => string[]): string[] {
  if (fact === UNAVAILABLE) return ['Unavailable'];
  const written = lines(fact as T);
  return written.length ? written : ['None'];
}

function listLines<T>(fact: Fact<Listed<T>>, line: (item: T) => string | string[]): string[] {
  return factLines(fact, ({ shown, more }) => [...shown.flatMap(line), ...(more ? [`- +${more} more`] : [])]);
}

function reportLines(brief: TaskBrief): string[] {
  const { report } = brief;
  if (!report) return section('Report', ['No report yet']);
  const part = (title: string, lines: readonly string[]) => lines.length ? section(title, lines) : [];
  return [
    ...section('Report', [`**${inline(report.headline)}**`, '', `Updated ${minute(report.updatedAt)}`]),
    ...part('Where it stands', report.state ? [paragraph(report.state)] : []),
    ...part('Done', bullets(report.done)),
    ...part('Next', bullets(report.next)),
    ...part('Decisions', bullets(report.decisions?.map(({ what, why }) => `${what} Why: ${why}`))),
    ...part('Risks', bullets(report.risks)),
    ...part('Evidence', bullets(report.evidence?.map(({ label, href }) => `${label}: ${href}`))),
    ...section('Changed since the report', brief.changes.length ? bullets(brief.changes) : ['Nothing that Squawk can see']),
  ];
}

function pullRequestLines(pr: BriefPullRequest): string[] {
  const link = pr.url === undefined ? '' : ` ${pr.url}`;
  const name = `- #${pr.number}${link}: ${pr.state === 'unknown' ? 'state unavailable' : pr.state}`;
  if (pr.state === 'merged' || pr.state === 'closed') return [name];
  const part = (label: string, value: string | undefined) => `  - ${label}: ${value === undefined ? UNAVAILABLE : inline(value)}`;
  return [
    pr.draft ? `${name}, draft` : name,
    part('Checks', pr.checks), part('Reviews', pr.reviews), part('Merge', pr.merge), part('Threads', pr.threads),
  ];
}

function workerLine({ code, title, status, headline }: BriefWorker): string {
  return `- ${code} ${inline(title)}: ${status}${headline === undefined ? '' : `. ${inline(headline)}`}`;
}

function cardLine(card: SupervisorCard): string {
  return `- ${inline(card.title)} (${inline(card.kind)}, for the ${card.authority}${card.blocking ? ', blocks the task' : ''})`;
}

function waitLines(waits: TaskBrief['waits']): string[] {
  return factLines(waits, ({ rows, more, error }) => [
    ...rows.map(row => {
      const detail = row.detail === undefined ? '' : ` (${inline(row.detail)})`;
      return `- ${inline(row.label)}${detail}${row.at === undefined ? '' : `, until ${minute(row.at)}`}`;
    }),
    ...(more ? [`- +${more} more`] : []),
    ...(error === undefined ? [] : [`- ${inline(error)}`]),
  ]);
}

const NO_BRANCH = {
  shared: "Works in its parent's branch",
  project: 'Works in the project checkout, with no branch of its own',
  none: 'No branch',
} as const;

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

function branchLines(branch: BriefBranch): string[] {
  if (branch.kind === 'shared' || branch.kind === 'project' || branch.kind === 'none') return [NO_BRANCH[branch.kind]];
  if (branch.kind === 'deleted') return [`\`${branch.name}\`: branch deleted`];
  if (branch.kind === UNAVAILABLE) return [`\`${branch.name}\`: ${UNAVAILABLE}`];
  const { commits, diffstat } = branch;
  const lines = [`\`${branch.name}\` at ${branch.head.slice(0, 9)}`, '', `- Changes: ${diffstat || 'none'}`];
  if (commits === UNAVAILABLE) return [...lines, `- Commits: ${UNAVAILABLE}`];
  const more = commits.ahead - commits.subjects.length;
  return [
    ...lines,
    `- ${count(commits.ahead, 'commit')} ahead of its base, ${count(commits.autosaves, 'autosave')}`,
    ...commits.subjects.map(subject => `  - ${inline(subject)}`),
    ...(more > 0 ? [`  - +${more} more`] : []),
  ];
}

function artifactLines({ artifacts, projectId }: TaskBrief): string[] {
  return factLines(artifacts, ({ shown, more, unreadable }) => [
    ...shown.map(artifact =>
      `- ${inline(artifact.title ?? artifact.name)}, ${size(artifact.size)}, ${minute(artifact.createdAt)}: /p/${encodeURIComponent(projectId)}/tasks/${artifact.runId}/files?artifact=${artifact.id}`),
    ...(more ? [`- +${more} more`] : []),
    ...(unreadable ? [`- ${count(unreadable, 'artifact')} ${UNAVAILABLE}`] : []),
  ]);
}

function noteLine({ name, size: bytes, modifiedAt }: BriefNote): string {
  return `- ${inline(name)}, ${size(bytes)}, ${minute(modifiedAt)}`;
}

function goalLines({ text, cut, step }: TaskBrief['goal']): string[] {
  return [
    ...text.split(/\r?\n/).map(line => `> ${line}`),
    ...(cut ? ['', 'Cut at 4 KB'] : []),
    ...(step === undefined ? [] : ['', `Current step: ${inline(step)}`]),
  ];
}

function timeLines({ startedAt, lastActivityAt, tokens, costUsd }: TaskBrief['time']): string[] {
  return [
    `- Started: ${startedAt === undefined ? 'not yet' : minute(startedAt)}`,
    `- Last activity: ${lastActivityAt === UNAVAILABLE ? UNAVAILABLE : minute(lastActivityAt)}`,
    `- Tokens: ${tokens.toLocaleString('en-US')}`,
    ...(costUsd === undefined ? [] : [`- Cost: $${costUsd.toFixed(2)}`]),
  ];
}

/** The brief as Markdown: the report, then the facts. */
export function renderTaskBrief(brief: TaskBrief): string {
  const lines = [
    `# ${inline(brief.title)}`, '',
    `${brief.code === undefined ? brief.id : `@${brief.code}`}, ${brief.status}`, '',
    ...reportLines(brief),
    ...(brief.finalNote === undefined ? [] : section('Final note', [paragraph(brief.finalNote)])),
    ...section('Goal', goalLines(brief.goal)),
    ...section('Pull requests', listLines(brief.pullRequests, pullRequestLines)),
    ...section('Workers', listLines(brief.workers, workerLine)),
    ...section('Open cards', factLines(brief.cards, cards => cards.map(cardLine))),
    ...section('Open waits', waitLines(brief.waits)),
    ...section('Branch', branchLines(brief.branch)),
    ...section('Artifacts', artifactLines(brief)),
    ...section('Notes', listLines(brief.notes, noteLine)),
    ...section('Time and cost', timeLines(brief.time)),
  ];
  return `${lines.join('\n').trimEnd()}\n`;
}
