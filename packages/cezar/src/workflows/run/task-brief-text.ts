import type { PublishedArtifact } from '@open-mercato/cezar-contract/artifacts';
import type { SupervisorCard } from '@open-mercato/cezar-contract/cards';
import type { BriefBranch } from './task-brief-branch.ts';
import type { BriefPullRequest } from './task-brief-pull-requests.ts';
import type { BriefNote, BriefWorker, BriefWorkers, Listed, TaskBrief } from './task-brief.ts';
import { UNAVAILABLE, type Fact } from './task-facts.ts';

/** One line of text from another source: a file name, a title or a subject cannot start a new line. */
function inline(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').trim();
}

/** The agent's own paragraphs, which cannot open a section beside Squawk's, nor a code fence or an HTML block over them. */
function paragraph(text: string): string {
  return text.replace(/^(\s*)([#<]|`{3}|~{3})/gm, '$1\\$2').replace(/^(\s*)([=-]+\s*)$/gm, '$1\\$2');
}

/** Text a person or an agent wrote, as a quote: no line of it can pass for one that Squawk wrote. The quote is at most twice as long. */
export function quoted(text: string): string[] {
  const lines = text.replace(/\r\n?|[\u2028\u2029]/g, '\n').replace(/\n(?:[^\S\n]*\n){2,}/g, '\n\n').split('\n');
  return lines.map(line => line.trim() ? `> ${line}` : '>');
}

export function minute(iso: string): string {
  const time = new Date(iso);
  return Number.isNaN(time.getTime()) ? inline(iso) : `${time.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 ** 2 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

export function section(title: string, lines: readonly string[]): string[] {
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

function reportLines({ report }: TaskBrief, prose: (text: string) => string[]): string[] {
  if (!report) return section('Report', ['No report yet']);
  const part = (title: string, lines: readonly string[]) => lines.length ? section(title, lines) : [];
  return [
    ...section('Report', [`**${inline(report.headline)}**`, '', `Updated ${minute(report.updatedAt)}`]),
    ...part('Where it stands', report.state ? prose(report.state) : []),
    ...part('Done', bullets(report.done)),
    ...part('Next', bullets(report.next)),
    ...part('Decisions', bullets(report.decisions?.map(({ what, why }) => `${what} Why: ${why}`))),
    ...part('Risks', bullets(report.risks)),
    ...part('Evidence', bullets(report.evidence?.map(({ label, href }) => `${label}: ${href}`))),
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

function workerLines(workers: Fact<BriefWorkers>): string[] {
  return factLines(workers, ({ shown, more, unreadable }) => [
    ...shown.map(workerLine), ...(more ? [`- +${more} more`] : []), ...(unreadable ? [`- ${count(unreadable, 'worker')} ${UNAVAILABLE}`] : []),
  ]);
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
  // Without a cockpit there is no page to link to.
  const link = (artifact: PublishedArtifact) => projectId ? `: /p/${encodeURIComponent(projectId)}/tasks/${artifact.runId}/files?artifact=${artifact.id}` : '';
  return factLines(artifacts, ({ shown, more, unreadable }) => [
    ...shown.map(artifact => `- ${inline(artifact.title ?? artifact.name)}, ${size(artifact.size)}, ${minute(artifact.createdAt)}${link(artifact)}`),
    ...(more ? [`- +${more} more`] : []),
    ...(unreadable ? [`- ${count(unreadable, 'artifact')} ${UNAVAILABLE}`] : []),
  ]);
}

function noteLine({ name, size: bytes, modifiedAt }: BriefNote): string {
  return `- ${inline(name)}, ${size(bytes)}, ${minute(modifiedAt)}`;
}

function goalLines({ text, cut, step }: TaskBrief['goal']): string[] {
  return [
    ...quoted(text),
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

/** A brief whose lists a byte limit can shorten. Changes and cards keep the number left out here. */
type FactView = TaskBrief & { cutChanges?: number; cutCards?: number };
interface FactSection {
  title: string;
  lines(view: FactView): string[];
  /** The view without the oldest entry of the section's list; undefined when no entry is left. */
  cut?(view: FactView): FactView | undefined;
}

/** A list that runs newest first, without its last entry. */
function shorter<T extends Listed<unknown>>(fact: Fact<T>): Fact<T> | undefined {
  if (fact === UNAVAILABLE) return undefined;
  const list = fact as T;
  return list.shown.length ? { ...list, shown: list.shown.slice(0, -1), more: list.more + 1 } : undefined;
}

function cutWaits(view: FactView): FactView | undefined {
  const { waits } = view;
  return waits === UNAVAILABLE || !waits.rows.length ? undefined : { ...view, waits: { ...waits, rows: waits.rows.slice(0, -1), more: waits.more + 1 } };
}

function cutCommits(view: FactView): FactView | undefined {
  const { branch } = view;
  if (branch.kind !== 'present' || branch.commits === UNAVAILABLE || !branch.commits.subjects.length) return undefined;
  return { ...view, branch: { ...branch, commits: { ...branch.commits, subjects: branch.commits.subjects.slice(0, -1) } } };
}

const left = (n = 0): string[] => n ? [`- +${n} more`] : [];

const CHANGES: FactSection = {
  title: 'Changed since the report',
  lines: ({ report, changes, cutChanges }) => !report ? [] : changes.length || cutChanges ? [...bullets(changes), ...left(cutChanges)] : ['Nothing that Squawk can see'],
  cut: view => view.changes.length ? { ...view, changes: view.changes.slice(0, -1), cutChanges: (view.cutChanges ?? 0) + 1 } : undefined,
};

const FACTS: readonly FactSection[] = [
  {
    title: 'Pull requests', lines: view => listLines(view.pullRequests, pullRequestLines),
    cut: view => { const pullRequests = shorter(view.pullRequests); return pullRequests && { ...view, pullRequests }; },
  },
  {
    title: 'Workers', lines: view => workerLines(view.workers),
    cut: view => { const workers = shorter(view.workers); return workers && { ...view, workers }; },
  },
  {
    title: 'Open cards', lines: ({ cards, cutCards }) => factLines(cards, open => [...open.map(cardLine), ...left(cutCards)]),
    cut: view => view.cards === UNAVAILABLE || !view.cards.length ? undefined : { ...view, cards: view.cards.slice(1), cutCards: (view.cutCards ?? 0) + 1 },
  },
  { title: 'Open waits', lines: view => waitLines(view.waits), cut: cutWaits },
  { title: 'Branch', lines: view => branchLines(view.branch), cut: cutCommits },
  {
    title: 'Artifacts', lines: artifactLines,
    cut: view => { const artifacts = shorter(view.artifacts); return artifacts && { ...view, artifacts }; },
  },
  {
    title: 'Notes', lines: view => listLines(view.notes, noteLine),
    cut: view => { const notes = shorter(view.notes); return notes && { ...view, notes }; },
  },
  { title: 'Time and cost', lines: view => timeLines(view.time) },
];

function factSection({ title, lines }: FactSection, view: FactView): string[] {
  const written = lines(view);
  return written.length ? section(title, written) : [];
}

export function goalSection(brief: TaskBrief): string[] {
  return section('Goal', goalLines(brief.goal));
}

/** The report with its paragraphs quoted, one string for each line. */
export function quotedReport(brief: TaskBrief): string[] {
  return reportLines(brief, quoted);
}

/** No text in a brief can open or close a `<cezar-context>` block. */
export function framed(lines: readonly string[]): string[] {
  return lines.map(line => line.replace(/<(?=[\s/]*cezar-context)/gi, '&lt;'));
}

/** The facts, `framed`, in at most `maxBytes`: the longest list loses its oldest entry first. Undefined when the facts do not fit without any list. */
export function factsWithin(brief: TaskBrief, maxBytes: number): string[] | undefined {
  let view: FactView = brief;
  for (;;) {
    const sections = [CHANGES, ...FACTS].map(one => ({ one, lines: framed(factSection(one, view)) }));
    if (Buffer.byteLength(sections.flatMap(({ lines }) => lines).join('\n')) <= maxBytes) return sections.flatMap(({ lines }) => lines);
    const longestFirst = sections.map(({ one, lines }) => ({ one, bytes: Buffer.byteLength(lines.join('\n')) })).sort((a, b) => b.bytes - a.bytes);
    const shortened = longestFirst.reduce<FactView | undefined>((found, { one }) => found ?? one.cut?.(view), undefined);
    if (!shortened) return undefined;
    view = shortened;
  }
}

/** The brief as Markdown: the report, then the facts. */
export function renderTaskBrief(brief: TaskBrief): string {
  const lines = [
    `# ${inline(brief.title)}`, '',
    `${brief.code === undefined ? brief.id : `@${brief.code}`}, ${brief.status}`, '',
    ...reportLines(brief, text => [paragraph(text)]),
    ...factSection(CHANGES, brief),
    ...(brief.finalNote === undefined ? [] : section('Final note', [paragraph(brief.finalNote)])),
    ...goalSection(brief),
    ...FACTS.flatMap(one => factSection(one, brief)),
  ];
  return `${lines.join('\n').trimEnd()}\n`;
}
