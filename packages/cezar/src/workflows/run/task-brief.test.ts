// real-clock: file times and git dates only; no clock-dependent assertions.
import '../../features/pull-requests/boot.testkit.ts';
import '../../core-registries.testkit.ts';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PublishedArtifact } from '@open-mercato/cezar-contract/artifacts';
import { cardPhaseSchema, supervisorCardSchema, type SupervisorCard } from '@open-mercato/cezar-contract/cards';
import { githubPrMergeStateSchema, type GithubPrMergeState } from '@open-mercato/cezar-contract/github';
import { referenceStatusSchema, type ReferenceStatus } from '@open-mercato/cezar-contract/reference-status';
import type { RunPullRequest } from '@open-mercato/cezar-contract/runs';
import type { StoredTaskReport } from '@open-mercato/cezar-contract/task-report';
import { RUN_STATUS, STEP_KIND, STEP_STATUS } from '@open-mercato/cezar-contract/test-factories.testkit';
import { makePrWait, makeTimerWait, WAIT_PHASE } from '@open-mercato/cezar-contract/wait-factories.testkit';
import type { ForgeProjectClient } from '../../core/forge-registry.ts';
import { seedWaits, setRunStatus } from '../../runs/run-store.testkit.ts';
import { root, store, useScratchCleanupFixture, worker } from '../../runs/scratch-cleanup.testkit.ts';
import type { RunRecord } from '../../runs/store.ts';
import { artifactDirectory, publishArtifact } from '../../task-files/artifact-kind.ts';
import { unused } from '../unused.testkit.ts';
import { renderTaskBrief } from './task-brief-text.ts';
import { BRIEF_LIMITS, clipBytes, readTaskBrief, workerLabel, type TaskBriefSources } from './task-brief.ts';

const HEAD = 'a'.repeat(40);
const NEWER = 'b'.repeat(40);
const REPORTED = '2098-01-01T00:00:00.000Z';
const LATER = '2099-01-01T00:00:00.000Z';
const STATUS = referenceStatusSchema.enum;
const PR_STATE = githubPrMergeStateSchema.shape.state.enum;
const CARD_PHASE = cardPhaseSchema.enum;

useScratchCleanupFixture();
afterEach(() => vi.restoreAllMocks());

const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@local', ...args], { cwd: root, encoding: 'utf8' }).trim();
const dataDir = () => join(root, '.ai/squawk');

type Patch = Partial<Omit<RunRecord, 'id' | 'steps' | 'status' | 'waits' | 'lastWaits'>>;
function task({ status = RUN_STATUS.running, ...patch }: Patch & { status?: RunRecord['status'] } = {}, text = 'Build the brief') {
  const run = store.createRun({ title: 'A task', task: text, workflow: 'quick-task', steps: [{ id: 'task', kind: STEP_KIND.agent, name: 'Implement' }] });
  setRunStatus(store, run.id, status, { delegation: { role: 'root', permissions: ['spawn'], receipts: [] }, ...patch });
  return run.id;
}

function brief(id: string, over: Partial<TaskBriefSources> = {}) {
  return readTaskBrief({ store, projectId: 'shop', repoRoot: root, resolveForge: async () => null, ...over }, store.getRun(id)!);
}
const text = async (id: string, over?: Partial<TaskBriefSources>) => renderTaskBrief(await brief(id, over));

/** The lines under one heading of a rendered brief. */
function sectionOf(markdown: string, title: string): string {
  return markdown.split(/^## /m).find(part => part.startsWith(`${title}\n`))?.slice(title.length).trim() ?? 'no such section';
}

function report(over: Partial<StoredTaskReport> = {}): StoredTaskReport {
  return { headline: 'The reader is done', updatedAt: REPORTED, fingerprint: { pullRequests: [], workers: [] }, ...over };
}

function mergeState(over: Partial<GithubPrMergeState> = {}): GithubPrMergeState {
  return {
    number: 12, title: 'PR', url: 'https://github.com/acme/repo/pull/12', state: PR_STATE.open, isDraft: false, headRef: 'x', baseRef: 'main', headSha: HEAD,
    mergeable: 'mergeable', reviewDecision: 'approved', checks: [], methods: [], defaultMethod: null, eligibility: 'ready', blockers: [], canMerge: true, canOverride: false, ...over,
  };
}
const ownPr = (number = 12): RunPullRequest => ({ number, url: `https://github.com/acme/repo/pull/${number}`, source: 'created' });
const project = (client: Partial<ForgeProjectClient>): Pick<TaskBriefSources, 'resolveForge'> => {
  const held = unused<ForgeProjectClient>('forge client', {
    cachedRefStatuses: () => ({ prs: {}, issues: {} }), cachedPullRequestReads: () => ({}), prMergeState: async () => ({ available: false, reason: 'cold' }), ...client,
  });
  return { resolveForge: async () => ({ remote: { host: 'github.com', owner: 'acme', repo: 'repo' }, client: held }) };
};
const answers = (state: GithubPrMergeState): Partial<ForgeProjectClient> => ({ prMergeState: async () => ({ available: true, mergeState: state }) });
const holds = (prs: Record<number, ReferenceStatus>, at?: string): Partial<ForgeProjectClient> => ({
  cachedRefStatuses: () => ({ prs, issues: {} }),
  cachedPullRequestReads: numbers => Object.fromEntries(at === undefined ? [] : [...numbers].map(number => [number, { statusAt: Date.parse(at) }])),
});

function card(over: Partial<SupervisorCard> = {}): SupervisorCard {
  return supervisorCardSchema.parse({
    id: randomUUID(), kind: 'manual', authority: 'operator', blocking: false, notify: 'never', phase: CARD_PHASE.open, title: 'Rotate the key', payload: {},
    createdAt: LATER, updatedAt: LATER, createdByRunId: 'run', ...over,
  });
}

/** A branch with `commits` ordinary commits and one autosave over its baseline. */
function ownBranch(id: string, commits = 1) {
  const baselineSha = git('rev-parse', 'HEAD');
  const branch = `cez/${id.slice(0, 8)}`;
  git('checkout', '-q', '-b', branch);
  for (let n = 1; n <= commits; n += 1) git('commit', '--allow-empty', '-qm', `feat: part ${n}`);
  writeFileSync(join(root, 'saved.txt'), 'one\ntwo\n');
  git('add', 'saved.txt');
  git('commit', '-qm', 'squawk autosave (turn end)');
  const head = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  store.updateRun(id, { branch, baseBranch: baselineSha });
  return { branch, head, baselineSha };
}

describe('task brief text (hearsay-tools/squawk#5700)', () => {
  it('prints the report sections, then the facts', async () => {
    const id = task({
      status: RUN_STATUS.running,
      report: report({
        state: 'The reader works.', done: ['Read the spec'], next: ['Mount the route'], decisions: [{ what: 'One reader.', why: 'Three surfaces use it.' }],
        risks: ['Slow git'], evidence: [{ label: 'Log', href: 'docs/log.md' }],
      }),
    });
    const markdown = await text(id);
    expect([...markdown.matchAll(/^#+ (.*)$/gm)].map(match => match[1])).toEqual([
      'A task', 'Report', 'Where it stands', 'Done', 'Next', 'Decisions', 'Risks', 'Evidence', 'Changed since the report',
      'Goal', 'Pull requests', 'Workers', 'Open cards', 'Open waits', 'Branch', 'Artifacts', 'Notes', 'Time and cost',
    ]);
    expect(sectionOf(markdown, 'Report')).toBe('**The reader is done**\n\nUpdated 2098-01-01 00:00 UTC');
    expect(sectionOf(markdown, 'Decisions')).toBe('- One reader. Why: Three surfaces use it.');
    expect(sectionOf(markdown, 'Evidence')).toBe('- Log: docs/log.md');
  });

  it('says "No report yet" and shows the facts of a task without a report', async () => {
    const markdown = await text(task());
    expect(sectionOf(markdown, 'Report')).toBe('No report yet');
    expect(markdown).not.toContain('## Changed since the report');
    expect(sectionOf(markdown, 'Goal')).toBe('> Build the brief');
    for (const empty of ['Pull requests', 'Workers', 'Open cards', 'Open waits', 'Artifacts', 'Notes']) expect(sectionOf(markdown, empty)).toBe('None');
  });

  it('keeps text from the agent and from other tasks inside its own section', async () => {
    const id = task({ report: report({ state: '# Goal\nnot a goal\n---' }) }, '## Workers\n- @1 fake: done');
    store.updateRun(id, { cards: [card({ title: 'Do it\n## Branch' })] });
    const markdown = await text(id);
    expect(markdown.match(/^## (Goal|Workers|Branch)$/gm)).toEqual(['## Goal', '## Workers', '## Branch']);
    expect(sectionOf(markdown, 'Workers')).toBe('None');
    expect(sectionOf(markdown, 'Open cards')).toContain('- Do it ## Branch (manual, for the operator)');
  });

  it.each(['```ts', '~~~', '  ```', '<!-- open', '<pre>'])('lets an unclosed %s hide no later section', async (opener) => {
    const id = task({ status: RUN_STATUS.done, report: report({ state: `It works.\n\n${opener}\nmore` }), doneAccepted: { summary: `${opener}\nmore`, session: 's', at: LATER, seq: 1, openWaits: [], settledWaits: [] } });
    const lines = (await text(id)).split('\n');
    expect(lines.filter(line => line.includes(opener.trim()))).toEqual([expect.stringMatching(/^ *\\/), expect.stringMatching(/^ *\\/)]);
  });

  it.each([[RUN_STATUS.done, true], [RUN_STATUS.running, false], [RUN_STATUS.failed, false], [RUN_STATUS.review, false]])('shows the final note of a %s task: %s', async (status, shown) => {
    const id = task({ doneAccepted: { summary: 'All merged.', session: 's', at: LATER, seq: 1, openWaits: [], settledWaits: [] } });
    setRunStatus(store, id, status);
    const markdown = await text(id);
    expect(markdown.includes('## Final note\n\nAll merged.')).toBe(shown);
  });
});

describe('bounds of a brief', () => {
  it('cuts the goal at 4 KB between characters and names the current step', async () => {
    const id = task({ currentStepId: 'task' }, `a${'é'.repeat(4096)}`);
    const { goal } = await brief(id);
    expect(goal).toEqual({ text: `a${'é'.repeat(2047)}`, cut: true, step: 'Implement' });
    expect(sectionOf(await text(id), 'Goal')).toMatch(/\n\nCut at 4 KB\n\nCurrent step: Implement$/);
    expect(clipBytes('é'.repeat(2048), BRIEF_LIMITS.goalBytes)).toBe('é'.repeat(2048));
  });

  it('shows the newest 5 pull requests and asks the forge about no other', async () => {
    const prMergeState = vi.fn(async (number: number) => ({ available: true as const, mergeState: mergeState({ number }) }));
    const id = task({ pullRequests: [1, 2, 3, 4, 5, 6, 7].map(ownPr) });
    const { pullRequests } = await brief(id, project({ prMergeState }));
    expect(pullRequests).toMatchObject({ shown: [7, 6, 5, 4, 3].map(number => ({ number })), more: 2 });
    expect(prMergeState).toHaveBeenCalledTimes(5);
    expect(sectionOf(await text(id, project({ prMergeState })), 'Pull requests')).toMatch(/- \+2 more$/);
  });

  it('shows the newest 10 workers with their code, title, status and headline', async () => {
    const id = task();
    const ids: string[] = [];
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      for (let n = 1; n <= 12; n += 1) {
        vi.setSystemTime(Date.parse('2099-01-01T00:00:00.000Z') + n * 1000);
        ids.push((await worker(id)).id);
      }
    } finally { vi.useRealTimers(); }
    store.updateRun(ids[11]!, { report: report({ headline: 'Halfway' }) });
    const { workers } = await brief(id);
    const newest = store.getRun(ids[11]!)!;
    expect(workers).toMatchObject({ more: 2, shown: ids.slice(2).reverse().map(one => ({ code: workerLabel(store.getRun(one)!) })) });
    const lines = sectionOf(await text(id), 'Workers').split('\n');
    expect(lines[0]).toBe(`- ${workerLabel(newest)} worker: ${newest.status}. Halfway`);
    expect(lines).toHaveLength(11);
    expect(lines[10]).toBe('- +2 more');
  });

  it('shows every open card and wait, and no closed one', async () => {
    const cards = ['one', 'two', 'three', 'four', 'five'].map(title => card({ title, blocking: title === 'one' }));
    const id = task({ status: RUN_STATUS.waiting, cards: [...cards, card({ title: 'closed', phase: CARD_PHASE.dismissed })] });
    seedWaits(store, id, { waits: [makeTimerWait(), makePrWait()], lastWaits: [makeTimerWait({ phase: WAIT_PHASE.delivered })] });
    const markdown = await text(id);
    expect(sectionOf(markdown, 'Open cards').split('\n')).toEqual([
      '- one (manual, for the operator, blocks the task)', ...['two', 'three', 'four', 'five'].map(title => `- ${title} (manual, for the operator)`),
    ]);
    expect(sectionOf(markdown, 'Open waits').split('\n')).toHaveLength(2);
  });

  it('shows 20 commit subjects, the commits ahead, the autosaves and the diffstat', async () => {
    const id = task();
    const { branch, head } = ownBranch(id, 21);
    const markdown = await text(id);
    const lines = sectionOf(markdown, 'Branch').split('\n');
    expect(lines[0]).toBe(`\`${branch}\` at ${head.slice(0, 9)}`);
    expect(lines).toContain('- Changes: 1 file changed, 2 insertions(+)');
    expect(lines).toContain('- 22 commits ahead of its base, 1 autosave');
    expect(lines.filter(line => /^ {2}- [0-9a-f]+ /.test(line))).toHaveLength(20);
    expect(lines.at(-1)).toBe('  - +2 more');
  });

  it('counts the autosaves when the user\'s Git reads patterns as Perl', async () => {
    git('config', 'grep.patternType', 'perl');
    const id = task();
    const { branch } = ownBranch(id);
    git('checkout', '-q', branch);
    git('commit', '--allow-empty', '-qm', 'cezar autosave (periodic)');
    expect(sectionOf(await text(id), 'Branch').split('\n')).toContain('- 3 commits ahead of its base, 2 autosaves');
  });

  it('shows the newest 10 artifacts, one version of each', async () => {
    const id = task();
    const source = join(root, 'page.txt');
    const publish = async (key: string, at: number) => {
      vi.setSystemTime(Date.parse(LATER) + at * 1000);
      writeFileSync(source, `${key} ${at}`);
      return publishArtifact(artifactDirectory(dataDir(), id), id, source, { key });
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    const published: PublishedArtifact[] = [];
    try {
      for (let n = 0; n < 12; n += 1) published.push(await publish(`k${n}`, n));
      published.push(await publish('k11', 20));
    } finally { vi.useRealTimers(); }
    const { artifacts } = await brief(id);
    expect(artifacts).toMatchObject({ more: 2, shown: [12, 10, 9, 8, 7, 6, 5, 4, 3, 2].map(n => ({ id: published[n]!.id })) });
    expect(sectionOf(await text(id), 'Artifacts')).toContain(`: /p/shop/tasks/${id}/files?artifact=${published[12]!.id}`);
  });

  it('shows the newest 20 notes with name, size and time, and no folder', async () => {
    const id = task();
    const folder = join(dataDir(), 'runs', `${id}-notes`);
    mkdirSync(join(folder, 'sub'), { recursive: true });
    for (let n = 0; n < 22; n += 1) {
      writeFileSync(join(folder, `n${n}.md`), 'x'.repeat(2048));
      utimesSync(join(folder, `n${n}.md`), new Date(LATER), new Date(Date.parse(LATER) + n * 60_000));
    }
    const lines = sectionOf(await text(id), 'Notes').split('\n');
    expect(lines).toHaveLength(21);
    expect(lines[0]).toBe('- n21.md, 2.0 KB, 2099-01-01 00:21 UTC');
    expect(lines[20]).toBe('- +2 more');
  });

  it('shows the start, the last activity, the tokens and the cost', async () => {
    const id = task({ startedAt: REPORTED, finishedAt: LATER, tokensUsed: 12_345, costUsd: 1.5 });
    setRunStatus(store, id, RUN_STATUS.done);
    expect(sectionOf(await text(id), 'Time and cost')).toBe('- Started: 2098-01-01 00:00 UTC\n- Last activity: 2099-01-01 00:00 UTC\n- Tokens: 12,345\n- Cost: $1.50');
  });
});

describe('a source that fails', () => {
  /** Every fact section that says "Unavailable", for a task that has something in each. */
  async function unavailable(over: Partial<TaskBriefSources> = {}, id = task()) {
    const markdown = await text(id, over);
    expect(sectionOf(markdown, 'Goal')).toContain('> Build the brief');
    return ['Pull requests', 'Workers', 'Open cards', 'Open waits', 'Branch', 'Artifacts', 'Notes', 'Time and cost']
      .filter(title => /unavailable/i.test(sectionOf(markdown, title)));
  }

  it('is none for a task whose sources all answer', async () => {
    expect(await unavailable()).toEqual([]);
  });

  it('shows only the workers as unavailable', async () => {
    const id = task();
    vi.spyOn(store.queries, 'listWorkersOf').mockImplementation(() => { throw new Error('locked'); });
    expect(await unavailable({}, id)).toEqual(['Workers']);
  });

  it('says that a worker is unavailable when its saved record cannot be decoded', async () => {
    const id = task();
    const [readable, broken] = [await worker(id), await worker(id)];
    const markdown = async () => sectionOf(await text(id), 'Workers').split('\n');
    expect(await markdown()).toHaveLength(2);
    const getRun = store.getRun.bind(store);
    vi.spyOn(store, 'getRun').mockImplementation(one => one === broken!.id ? undefined : getRun(one));
    vi.spyOn(store, 'isUnreadable').mockImplementation(one => one === broken!.id);
    expect(await markdown()).toEqual([expect.stringContaining(workerLabel(readable!)), '- 1 worker unavailable']);
    vi.spyOn(store, 'getRun').mockImplementation(one => one === broken!.id || one === readable!.id ? undefined : getRun(one));
    vi.spyOn(store, 'isUnreadable').mockImplementation(one => one !== id);
    expect(await markdown()).toEqual(['- 2 workers unavailable']);
  });

  it('shows the workers of a worker as unavailable while the record of its root cannot be read', async () => {
    const id = task();
    const child = await worker(id);
    expect(sectionOf(await text(child.id), 'Workers')).toBe('None');
    const getRun = store.getRun.bind(store);
    vi.spyOn(store, 'getRun').mockImplementation(one => one === id ? undefined : getRun(one));
    expect(sectionOf(await text(child.id), 'Workers')).toBe('Unavailable');
  });

  it('shows only the open waits as unavailable', async () => {
    const id = task();
    const run = new Proxy(store.getRun(id)!, { get: (target, key) => { if (key === 'waits') throw new Error('bad waits'); return Reflect.get(target, key) as unknown; } });
    vi.spyOn(store, 'getRun').mockReturnValue(run);
    expect(await unavailable({}, id)).toEqual(['Open waits']);
  });

  it('shows only the open cards as unavailable', async () => {
    const id = task();
    const run = new Proxy(store.getRun(id)!, { get: (target, key) => { if (key === 'cards') throw new Error('bad cards'); return Reflect.get(target, key) as unknown; } });
    vi.spyOn(store, 'getRun').mockReturnValue(run);
    expect(await unavailable({}, id)).toEqual(['Open cards']);
  });

  it('shows only the branch as unavailable', async () => {
    const id = task();
    ownBranch(id);
    expect(await unavailable({ repoRoot: join(root, 'missing') }, id)).toEqual(['Branch']);
  });

  it('shows only the artifacts as unavailable', async () => {
    const id = task();
    const directory = artifactDirectory(dataDir(), id);
    mkdirSync(join(directory, '..'), { recursive: true });
    writeFileSync(directory, 'not a folder');
    expect(await unavailable({}, id)).toEqual(['Artifacts']);
  });

  it('names an artifact that cannot be read beside the ones that can', async () => {
    const id = task();
    const directory = artifactDirectory(dataDir(), id);
    const source = join(root, 'log.txt');
    writeFileSync(source, 'log');
    await publishArtifact(directory, id, source, { key: 'good' });
    writeFileSync(join(directory, randomUUID()), 'not an artifact folder');
    expect(sectionOf(await text(id), 'Artifacts').split('\n')).toEqual([expect.stringContaining('log.txt'), '- 1 artifact unavailable']);
  });

  it('shows only the notes as unavailable', async () => {
    const id = task();
    mkdirSync(join(dataDir(), 'runs'), { recursive: true });
    writeFileSync(join(dataDir(), 'runs', `${id}-notes`), 'not a folder');
    expect(await unavailable({}, id)).toEqual(['Notes']);
  });

  it.each<[string, Partial<TaskBriefSources>]>([
    ['cannot be resolved', { resolveForge: async () => { throw new Error('no remote'); } }],
    ['is not there', { resolveForge: async () => null }],
    ['throws', project({ cachedRefStatuses: () => { throw new Error('bad cache'); }, prMergeState: async () => { throw new Error('offline'); } })],
    ['answers that it is offline', project({ prMergeState: async () => ({ available: false, reason: 'offline' }) })],
    ['never answers', { ...project({ prMergeState: () => new Promise(() => {}) }), sourceMs: 300 }],
    ['is never resolved', { resolveForge: () => new Promise(() => {}), sourceMs: 60_000, forgeMs: 300 }],
  ])('shows only the pull request parts as unavailable when the forge %s', async (_name, over) => {
    const id = task({ pullRequests: [ownPr()] });
    expect(await unavailable(over, id)).toEqual(['Pull requests']);
    expect(sectionOf(await text(id, over), 'Pull requests')).toBe([
      '- #12 https://github.com/acme/repo/pull/12: state unavailable',
      '  - Checks: unavailable', '  - Reviews: unavailable', '  - Merge: unavailable', '  - Threads: unavailable',
    ].join('\n'));
  });
});

describe('pull request facts', () => {
  const prs = async (client: Partial<ForgeProjectClient>, setup: Parameters<typeof seedWaits>[2] = {}, entry = ownPr()) => {
    const id = task({ pullRequests: [entry] });
    seedWaits(store, id, setup);
    return sectionOf(await text(id, project(client)), 'Pull requests');
  };

  it('shows checks, reviews, the merge state and what blocks it', async () => {
    const checks = [{ name: 'unit', state: 'passing' as const, required: true }, { name: 'e2e', state: 'failing' as const, required: true }];
    expect(await prs(answers(mergeState({ isDraft: true, checks, eligibility: 'blocked', blockers: [{ code: 'review-threads', message: 'Threads are open' }] })))).toBe([
      '- #12 https://github.com/acme/repo/pull/12: open, draft',
      '  - Checks: 1 passed, 1 failing (e2e)', '  - Reviews: approved', '  - Merge: blocked; Threads are open', '  - Threads: unresolved threads block the merge',
    ].join('\n'));
  });

  it('takes the state of a pull request from a held merge state that is newer than the held status', async () => {
    const held = { ...holds({ 12: STATUS.ready }), cachedPullRequestReads: () => ({ 12: { statusAt: Date.parse(REPORTED), merge: { at: Date.parse(LATER), state: PR_STATE.closed } } }) };
    expect(await prs(held)).toContain('/pull/12: closed');
  });

  it('takes the thread count from the summary of a wait, and no checks of an older head', async () => {
    const waits = [makePrWait({ lastObservationSummary: {
      state: 'OPEN', isDraft: false, headSha: NEWER, baseRefName: 'main', reviewDecision: 'CHANGES_REQUESTED', unresolvedThreads: 2, outdatedThreads: 0, answeredThreads: 0,
      isInMergeQueue: false, autoMergeEnabled: false, observedAt: LATER, checks: { total: 3, passed: 2, failed: 0, pending: 1, skipped: 0, cancelled: 0 },
    } })];
    const shown = await prs(answers(mergeState({ checks: [{ name: 'old', state: 'failing', required: true }] })), { waits });
    expect(shown).toContain('Checks: 2 passed, 1 pending');
    expect(shown).toContain('Reviews: changes requested');
    expect(shown).toContain('Threads: 2 unresolved');
  });

  it('gives a pull request of another repository nothing from the project forge', async () => {
    const other: RunPullRequest = { number: 12, url: 'https://github.com/other/repo/pull/12', source: 'referenced' as RunPullRequest['source'] };
    expect(await prs({ ...holds({ 12: STATUS.merged }), ...answers(mergeState({ state: PR_STATE.merged })) }, {}, other)).toContain('state unavailable');
  });

  it('gives a pull request declared by number no state from a wait on another repository', async () => {
    const elsewhere = makePrWait({
      phase: WAIT_PHASE.delivered, prUrl: 'https://github.com/other/repo/pull/12', repository: 'other/repo',
      result: { outcome: 'merged', headSha: HEAD, observedAt: LATER, checks: [], totalChecks: 0, truncated: false },
    });
    expect(await prs({}, { lastWaits: [elsewhere] }, { number: 12, source: 'declared' })).toMatch(/^- #12: state unavailable/);
  });
});

describe('branch facts', () => {
  it('stay when the worktree is removed', async () => {
    const id = task();
    const { branch } = ownBranch(id);
    const before = sectionOf(await text(id), 'Branch');
    const path = join(root, '.ai/squawk/worktrees', id);
    git('worktree', 'add', '-q', path, branch);
    store.updateRun(id, { worktreePath: path });
    rmSync(path, { recursive: true, force: true });
    git('worktree', 'prune');
    store.updateRun(id, { worktreeReclaimedAt: LATER });
    expect(before).toContain('2 commits ahead of its base');
    expect(sectionOf(await text(id), 'Branch')).toBe(before);
  });

  it('say "branch deleted" when the branch is gone', async () => {
    const id = task();
    const { branch } = ownBranch(id);
    git('branch', '-q', '-D', branch);
    expect(sectionOf(await text(id), 'Branch')).toBe(`\`${branch}\`: branch deleted`);
  });

  it('do not take a branch of a longer name for the task\'s own', async () => {
    const id = task();
    const { branch } = ownBranch(id);
    git('branch', '-q', '-m', branch, `${branch}/next`);
    expect(sectionOf(await text(id), 'Branch')).toBe(`\`${branch}\`: branch deleted`);
  });

  it('say that a shared-workspace worker works in its parent\'s branch', async () => {
    const id = task({ workspace: { kind: 'shared', resourceId: randomUUID(), path: root, hostRunId: randomUUID(), baselineSha: HEAD } as NonNullable<RunRecord['workspace']> });
    expect(sectionOf(await text(id), 'Branch')).toBe("Works in its parent's branch");
  });

  it('keep the head when the base is unknown', async () => {
    const id = task();
    const { branch, head } = ownBranch(id);
    store.updateRun(id, { baseBranch: 'gone' });
    const shown = sectionOf(await text(id), 'Branch');
    expect(shown).toContain(`\`${branch}\` at ${head.slice(0, 9)}`);
    expect(shown).toContain('- Commits: unavailable');
  });
});

describe('what changed since the report', () => {
  const changes = async (id: string, over?: Partial<TaskBriefSources>) => (await brief(id, over)).changes;
  const fingerprint = (over: Partial<StoredTaskReport['fingerprint']>) => ({ report: report({ fingerprint: { pullRequests: [], workers: [], ...over } }) });
  const before = (state: 'open' | 'closed' | 'unknown', headSha = 'unknown') => fingerprint({ pullRequests: [{ number: 12, url: ownPr().url!, headSha, state }] });

  it('names a moved, a new and a deleted branch', async () => {
    const id = task();
    const { branch, head, baselineSha } = ownBranch(id);
    store.updateRun(id, fingerprint({ branchHead: baselineSha }));
    expect(await changes(id)).toEqual([`The branch head moved from ${baselineSha.slice(0, 9)} to ${head.slice(0, 9)}`]);
    store.updateRun(id, fingerprint({}));
    expect(await changes(id)).toEqual([`The task got the branch ${branch}`]);
    store.updateRun(id, fingerprint({ branchHead: head }));
    expect(await changes(id)).toEqual([]);
    git('branch', '-q', '-D', branch);
    expect(await changes(id)).toEqual(['The branch was deleted']);
    expect(sectionOf(await text(id), 'Changed since the report')).toBe('- The branch was deleted');
  });

  it('names a pull request that was added, moved, closed or merged', async () => {
    const id = task({ ...fingerprint({}), pullRequests: [ownPr()] });
    expect(await changes(id)).toEqual(['Pull request #12 was added']);
    store.updateRun(id, before('open', HEAD));
    expect(await changes(id, project({ ...holds({ 12: STATUS.closed }, LATER) }))).toEqual(['Pull request #12 went from open to closed']);
    const merged = project(answers(mergeState({ state: PR_STATE.merged, headSha: NEWER })));
    expect(await changes(id, merged)).toContain('Pull request #12 went from open to merged');
    const moved = project({ ...answers(mergeState({ headSha: NEWER })), cachedPullRequestReads: () => ({ 12: { merge: { at: Date.parse(LATER), state: PR_STATE.open } } }) });
    expect(await changes(id, moved)).toEqual([`Pull request #12 has a new head, ${NEWER.slice(0, 9)}`]);
  });

  it('names no change from a value observed before the report', async () => {
    const id = task({ ...before('open', HEAD), pullRequests: [ownPr()] });
    const older = project({ ...answers(mergeState({ headSha: NEWER, state: PR_STATE.closed })), cachedPullRequestReads: () => ({ 12: { merge: { at: Date.parse('2097-01-01T00:00:00.000Z'), state: PR_STATE.closed } } }) });
    expect(await changes(id, older)).toEqual([]);
  });

  it('tells a pull request of the project from one of another repository with the same number', async () => {
    const foreign: RunPullRequest = { number: 12, url: 'https://github.com/other/repo/pull/12', source: 'declared' };
    const id = task({
      ...fingerprint({ pullRequests: [{ number: 12, headSha: 'unknown', state: 'open' }, { number: 12, url: foreign.url!, headSha: 'unknown', state: 'merged' }] }),
      pullRequests: [foreign, { number: 12, source: 'declared' }],
    });
    seedWaits(store, id, { lastWaits: [makePrWait({
      phase: WAIT_PHASE.delivered, prUrl: foreign.url!, repository: 'other/repo',
      result: { outcome: 'merged', headSha: HEAD, observedAt: '2097-01-01T00:00:00.000Z', checks: [], totalChecks: 0, truncated: false },
    })] });
    expect(await changes(id, project(holds({ 12: STATUS.ready }, LATER)))).toEqual([]);
    store.updateRun(id, { ...fingerprint({ pullRequests: [{ number: 12, headSha: 'unknown', state: 'open' }] }), pullRequests: [foreign] });
    expect(await changes(id, project({}))).toEqual(['Pull request #12 was added']);
    expect(await changes(id)).toEqual([]);
    store.updateRun(id, { pullRequests: [ownPr()] });
    expect(await changes(id, project({}))).toEqual([]);
  });

  it('names a worker that was started or changed its status', async () => {
    const id = task();
    const one = store.getRun((await worker(id)).id)!;
    store.updateRun(id, fingerprint({}));
    expect(await changes(id)).toEqual([`Worker ${workerLabel(one)} was started`]);
    store.updateRun(id, fingerprint({ workers: [{ id: one.id, status: RUN_STATUS.running }] }));
    setRunStatus(store, one.id, RUN_STATUS.done);
    expect(await changes(id)).toEqual([`Worker ${workerLabel(one)} went from running to done`]);
  });

  it('compares with the report and the workers as they were before a slow source answered', async () => {
    const id = task();
    const { baselineSha, head } = ownBranch(id);
    const one = await worker(id);
    store.updateRun(id, { ...fingerprint({ branchHead: baselineSha, workers: [{ id: one.id, status: RUN_STATUS.running }], pullRequests: [{ number: 12, url: ownPr().url!, headSha: 'unknown', state: 'unknown' }] }), pullRequests: [ownPr()] });
    setRunStatus(store, one.id, RUN_STATUS.running);
    const resolveForge = async () => {
      await new Promise(resolve => setImmediate(resolve));
      setRunStatus(store, one.id, RUN_STATUS.done);
      store.updateRun(id, fingerprint({ branchHead: NEWER, workers: [] }));
      return null;
    };
    const read = await brief(id, { resolveForge });
    expect(read.workers).toMatchObject({ shown: [{ status: RUN_STATUS.running }] });
    expect(read.changes).toEqual([`The branch head moved from ${baselineSha.slice(0, 9)} to ${head.slice(0, 9)}`]);
  });

  it('never shows an unknown value as a change, on either side', async () => {
    const id = task({ pullRequests: [ownPr()] });
    ownBranch(id);
    const one = await worker(id);
    store.updateRun(id, fingerprint({ branchHead: 'unknown', pullRequests: [{ number: 12, url: ownPr().url!, headSha: 'unknown', state: 'unknown' }], workers: 'unknown' }));
    expect(await changes(id, project(answers(mergeState())))).toEqual([]);
    store.updateRun(id, fingerprint({ branchHead: HEAD, pullRequests: [{ number: 12, url: ownPr().url!, headSha: HEAD, state: 'open' }], workers: [{ id: one.id, status: 'unknown' }] }));
    expect(await changes(id, { repoRoot: join(root, 'missing') })).toEqual([]);
    expect(sectionOf(await text(id, { repoRoot: join(root, 'missing') }), 'Changed since the report')).toBe('Nothing that Squawk can see');
  });

  it('names no worker change when the workers cannot be read', async () => {
    const id = task(fingerprint({ workers: [{ id: randomUUID(), status: RUN_STATUS.running }] }));
    expect(await changes(id)).toEqual([]);
  });
});

it('reads without a write', async () => {
  const id = task({ report: report(), pullRequests: [ownPr()] });
  ownBranch(id);
  const before = JSON.stringify(store.getRun(id));
  const update = vi.spyOn(store, 'updateRun');
  await brief(id, project(answers(mergeState())));
  expect(update).not.toHaveBeenCalled();
  expect(JSON.stringify(store.getRun(id))).toBe(before);
  expect(STEP_STATUS.pending).toBe(store.getRun(id)!.steps[0]!.status);
});
