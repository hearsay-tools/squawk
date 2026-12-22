import type { AgentRunSpec, AgentSession, ContentBlock, SkillTrigger } from '../../core/agent-runner.ts';
import { AUTOSAVE_SUBJECT_PREFIX, autosaveCommitsMade } from '../../autosave-commit.ts';
import { gitSync } from '../../git-command.ts';
import { isSafeGitRef } from '../../git-refs.ts';
import type { RunRecord } from '../../runs/store.ts';
import { taskWorkspaceOf } from '../../runs/task-workspace.ts';
import { keepRetiredHandoff } from '../../task-notes.ts';
import { SUPERVISOR_NOTICE_PREFIX } from './supervisor-notices.ts';
import type { RunModuleContext } from './types.ts';

/**
 * What Squawk tells a session after the text of an input that it gets anyway
 * (`.ai/specs/2026-12-22-retire-the-handoff-journal.md` §3 and §5): the autosave commits on its
 * branch, and once per run, where the notes of a retired handoff file are. A notice never starts a
 * turn. The run records it only after the runner took the input, so a crash in between sends it again.
 */

/** How long one Git read may hold the input that it goes with. */
const GIT_MS = 2_000;
const RETIRED_HANDOFF_NOTICE = 'The handoff file is retired. Your earlier notes are in `$HSQ_TASK_DIR/handoff.md`.';

type NoticeContext = Pick<RunModuleContext, 'store' | 'repoRoot' | 'dataDir' | 'disposed'>;
type NoticeRecord = Partial<Pick<RunRecord, 'autosaveNoticeSha' | 'handoffRetiredNoticeAt'>>;

/** The notices that go with one input. */
export interface InputNotices {
  text: string;
  /** The transport took the input for `session`: a later input of that session does not repeat them. */
  sent(session: AgentSession): void;
  /** The runner accepted the input: the run remembers them. */
  accepted(): void;
}

/** What each live session was told. `made` is the process's autosave count when its branch was last read. */
const told = new WeakMap<AgentSession, { made: number; sha: string | undefined }>();

function read(cwd: string, args: readonly string[]): string | undefined {
  try { return gitSync(args, { cwd, timeout: GIT_MS, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return undefined; }
}

/** Whether `sha` is the head of the task branch and the worktree has that branch checked out. */
function isWorktreeHead(path: string | undefined, branch: string, sha: string): boolean {
  if (path === undefined) return false;
  return read(path, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD'])?.trim() === `${sha}\nrefs/heads/${branch}`;
}

/** The newest autosave commit on the branch that the run owns, and the sentence about it. Read from
 *  the branch ref, so a removed worktree changes only the fold command. */
export function autosaveNotice(repoRoot: string, run: RunRecord): { sha: string; text: string } | undefined {
  const workspace = taskWorkspaceOf(run);
  if (workspace.kind !== 'owned') return undefined;
  const branch = workspace.branch ?? run.branch;
  const base = workspace.baselineSha ?? run.baseBranch;
  if (branch === undefined || base === undefined || !isSafeGitRef(base)) return undefined;
  const log = read(repoRoot, ['log', '--format=%H %h %s', '--basic-regexp', `--grep=^${AUTOSAVE_SUBJECT_PREFIX}`, `${base}..refs/heads/${branch}`, '--']);
  const commits = (log ?? '').split('\n').flatMap(row => {
    const [sha, short, ...subject] = row.split(' ');
    return sha && short && subject.join(' ').startsWith(AUTOSAVE_SUBJECT_PREFIX) ? [{ sha, short }] : [];
  });
  const newest = commits[0];
  if (!newest || newest.sha === run.autosaveNoticeSha) return undefined;
  const made = `Squawk made ${commits.length} autosave commit(s) on your branch, newest \`${newest.short}\`.`;
  return {
    sha: newest.sha,
    text: isWorktreeHead(workspace.path ?? run.worktreePath, branch, newest.sha)
      ? `${made} To fold it into your next commit, run \`git reset --soft ${newest.short}~1\`.`
      : made,
  };
}

function notices(
  context: NoticeContext, runId: string, sentences: readonly string[], record: NoticeRecord, sha: string | undefined, made: number,
): InputNotices | undefined {
  if (!sentences.length) return undefined;
  return {
    text: sentences.map(sentence => `${SUPERVISOR_NOTICE_PREFIX}${sentence}`).join('\n\n'),
    sent: session => { told.set(session, { made, sha }); },
    accepted: () => { if (!context.disposed()) context.store.updateRun(runId, record); },
  };
}

/** The notices for a session's opening. `taskDir` is the `HSQ_TASK_DIR` of the launch. */
export function launchNotices(context: NoticeContext, runId: string, taskDir: string | undefined): InputNotices | undefined {
  const run = context.store.getRun(runId);
  if (!run) return undefined;
  const made = autosaveCommitsMade();
  const autosave = autosaveNotice(context.repoRoot, run);
  const retired = taskDir !== undefined && run.handoffRetiredNoticeAt === undefined && keepRetiredHandoff(context.dataDir, run, taskDir);
  return notices(context, runId, [...(retired ? [RETIRED_HANDOFF_NOTICE] : []), ...(autosave ? [autosave.text] : [])], {
    ...(retired ? { handoffRetiredNoticeAt: new Date().toISOString() } : {}),
    ...(autosave ? { autosaveNoticeSha: autosave.sha } : {}),
  }, autosave?.sha, made);
}

/** The notice for an input into the live `session`: its branch is read again only after Squawk made another autosave commit. */
export function liveNotices(context: NoticeContext, runId: string, session: AgentSession): InputNotices | undefined {
  const known = told.get(session);
  const made = autosaveCommitsMade();
  if (known?.made === made) return undefined;
  const run = context.store.getRun(runId);
  const autosave = run && autosaveNotice(context.repoRoot, run);
  if (!autosave || autosave.sha === known?.sha) {
    told.set(session, { made, sha: known?.sha });
    return undefined;
  }
  return notices(context, runId, [autosave.text], { autosaveNoticeSha: autosave.sha }, autosave.sha, made);
}

const joined = (text: string, notice: string) => text ? `${text}\n\n${notice}` : notice;

/** `content` with the notice after its own text. A skill or a slash command keeps the start of its text. */
export function withNotices(content: readonly ContentBlock[], added: InputNotices | undefined): ContentBlock[] {
  if (!added) return [...content];
  const first = content[0];
  if (first?.type === 'skill') return [{ ...first, args: joined(first.args, added.text) }, ...content.slice(1)];
  const last = content.reduce((found, block, index) => block.type === 'text' ? index : found, -1);
  if (last < 0) return [...content, { type: 'text', text: added.text }];
  return content.map((block, index) => index === last && block.type === 'text' ? { ...block, text: joined(block.text, added.text) } : block);
}

/** An opening with the notice after its own text. */
export function openingWithNotices(
  opening: { userPrompt: string; skill?: SkillTrigger | undefined }, added: InputNotices | undefined,
): Pick<AgentRunSpec, 'userPrompt' | 'skill'> {
  const { userPrompt, skill } = opening;
  if (!added) return { userPrompt, ...(skill ? { skill } : {}) };
  if (skill) return { userPrompt, skill: { ...skill, args: joined(skill.args, added.text) } };
  return { userPrompt: joined(userPrompt, added.text) };
}

/** Records an opening's notices once the runner has sent it. An opening that fails records none. */
export function reportOpeningNotices(session: AgentSession, added: InputNotices | undefined): void {
  if (!added) return;
  added.sent(session);
  void Promise.resolve(session.openingReady).then(() => { added.accepted(); }).catch(() => undefined);
}
