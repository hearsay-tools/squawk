import { existsSync } from 'node:fs';
import { atTaskHead, namingProfileEnv, namingTask, namingSkillHint, narrowTitleConfig } from './launch-read-resolver.ts';
import { worktreeShortstat } from '../../git-worktree.ts';
import { autoNamingActive, generateRunName, liveTitleUpdatesEnabled, postValidateTitle } from '../../runs/auto-name.ts';
import { extractTaskRefs } from '../../runs/task-refs.ts';
import { parseTaskMarkers } from '../../runs/task-markers.ts';
import type { RunRecord } from '../../runs/store.ts';
import { isDisposedDelegatedRun } from './run-guards.ts';
import type { FacadeHost, RunModuleContext } from './types.ts';
import type { RunMemory } from './run-memory.ts';
import type { RunSkills } from './run-skills.ts';
import type { TaskExecutions } from './task-executions.ts';

export type TurnBookkeeperFacade = Pick<FacadeHost, 'active'>;

export interface TurnBookkeeperPeers {
  readonly runSkills: Pick<RunSkills, 'enabledSkills'>;
  readonly workerExecutions: Pick<TaskExecutions, 'trackTurn'>;
}

export class TurnBookkeeper {
  /** The last live-refresh namer inputs per run are `RunMemory`'s `namerKey`: unchanged inputs
   *  skip the call. */
  constructor(
    private readonly context: RunModuleContext,
    private readonly facade: TurnBookkeeperFacade,
    private readonly peers: TurnBookkeeperPeers,
    private readonly memory: RunMemory,
  ) {}

  trackTurnEnd(runId: string, text: string): void {
    const task = this.recordTurnEnd(runId, text);
    this.peers.workerExecutions.trackTurn(runId, task);
  }

  /**
   * The namer's apply path (task auto-naming spec). Fire-and-forget: called
   * without await from `startRun` (creation) and `recordTurnEnd` (live
   * refresh). A user-owned title (`titleOrigin: 'user'`) is never overwritten;
   * namer-owned titles may be replaced by fresher namer results.
   */
  async autoNameRun(runId: string, skillName: string | undefined, task: string, live?: { turnText?: string; diffStat?: string | undefined }): Promise<void> {
    return this.context.work.track('autoNameRun', this.autoNameRunWork(runId, skillName, task, live));
  }

  private async autoNameRunWork(
    runId: string,
    skillName: string | undefined,
    task: string,
    live?: { turnText?: string; diffStat?: string | undefined },
  ): Promise<void> {
    // HSQ_AUTONAME=0 kills all LLM naming; dry-run skips it too unless
    // HSQ_AUTONAME=1 forces the mock path — see autoNamingActive.
    if (!autoNamingActive()) return;
    try {
      let skillDescription: string | undefined;
      if (skillName) {
        const state = this.facade.active.get(runId);
        const skills = state ? this.peers.runSkills.enabledSkills(state) : [];
        skillDescription = skills.find((s) => s.id === skillName)?.description;
      }
      const result = await generateRunName(this.context.repoRoot, { task, skillName, skillDescription, ...live }, this.context.home, this.context.createRunner, namingProfileEnv);
      if (isDisposedDelegatedRun(this.context.store, () => this.context.disposed(), runId)) return;
      const run = this.context.store.getRun(runId);
      // Marker-owned state outranks the namer (spec 2026-07-18-task-ref-markers):
      // a declared title blocks the whole apply (this call raced the marker),
      // and a declared pr/issue kind blocks that kind field-by-field.
      if (!run || run.titleOrigin === 'user' || run.titleOrigin === 'marker') return;
      if ('failure' in result) {
        // Report once at launch, never on every turn. Never log the prompt or runner output.
        if (!live) this.context.store.eventLog.appendEvent(runId, { type: 'note', message: `Automatic naming failed: ${result.failure}` });
        return;
      }
      this.context.store.updateRun(runId, {
        titleSummary: result.titleSummary,
        titleOrigin: 'auto',
        ...(result.prNumber !== undefined && run.markerRefs?.pr === undefined
          ? { prNumber: result.prNumber }
          : {}),
        ...(result.issueNumber !== undefined && run.markerRefs?.issue === undefined
          ? { issueNumber: result.issueNumber }
          : {}),
      });
    } catch {
      // Naming is best-effort — nothing here may disturb the run.
    }
  }

  /**
   * Turn-end bookkeeping (open-mercato/cezar#389), shared by `runAgentStep` and
   * `runContinuation` — called (fire-and-forget) from every `turn-end` event:
   *
   *  - `titleSummary`: derived from the turn's text, set ONCE — only while the
   *    record has none. A user's inline edit also lands in `titleSummary`
   *    (see `PATCH /api/runs/:id`), so an edit is never overwritten either.
   *  - `diffStat`: cheap `git diff --shortstat` vs the base, refreshed every
   *    turn. Async and best-effort — a git failure becomes at most a `note`
   *    event, NEVER a run failure. `updateRun` fans the record out over SSE,
   *    so the list views pick both up with no extra wiring.
   *
   * Not `private` so the integration tests can drive a turn-end directly —
   * a real agent session is the only other way to reach this path.
   */
  async recordTurnEnd(runId: string, turnText: string): Promise<void> {
    return this.context.work.track('recordTurnEnd', this.recordTurnEndWork(runId, turnText));
  }

  private async recordTurnEndWork(runId: string, turnText: string): Promise<void> {
    if (isDisposedDelegatedRun(this.context.store, () => this.context.disposed(), runId)) return;
    try {
      const run = this.context.store.getRun(runId);
      if (!run) return;
      this.applyTurnMarkers(runId, run, turnText);
      // Titles are the namer's job (task auto-naming spec) — turn text is
      // deliberately NEVER a title source; see maybeRefreshTitle below. The
      // one exception is an explicit HSQ:TITLE declaration (applied above).
      if (run.worktreePath && existsSync(run.worktreePath)) {
        // `taskBranch` + `runStartedAt` are what keep this number *this task's* (open-mercato/cezar#751): a
        // review/QA run repoints the worktree onto the branch under review, and without the
        // branch to compare HEAD against and the moment it was checked out, the stat would
        // claim that whole branch's diff.
        const stat = await worktreeShortstat(run.worktreePath, run.baseBranch ?? 'HEAD', {
          taskBranch: run.branch,
          runStartedAt: run.startedAt,
        });
        if (isDisposedDelegatedRun(this.context.store, () => this.context.disposed(), runId)) return;
        if (stat) this.context.store.updateRun(runId, { diffStat: stat });
        else this.context.store.eventLog.appendEvent(runId, { type: 'note', message: 'diff stat unavailable — git diff --shortstat failed in the worktree' });
      }
      await this.maybeRefreshTitle(runId, turnText);
    } catch {
      // Bookkeeping only — nothing here may disturb the run.
    }
  }

  /**
   * In-band declarations from the finished turn (spec
   * 2026-07-18-task-ref-markers): the main thread's own `HSQ:PR=` /
   * `HSQ:ISSUE=` / `HSQ:TITLE=` lines, parsed from the accumulated turn text
   * — never from tool output. Declared numbers overwrite the
   * regex/namer display tier (the store re-resolves the referenced-PR chip);
   * a declared title takes `titleOrigin: 'marker'`, which beats the namer but
   * never a user rename, and silences the live refresh below.
   */
  private applyTurnMarkers(runId: string, run: RunRecord, turnText: string): void {
    const markers = parseTaskMarkers(turnText);
    if (markers.pr !== undefined || markers.issue !== undefined) {
      this.context.store.eventLog.applyMarkerRefs(runId, { pr: markers.pr, prs: markers.prs, issue: markers.issue });
    }
    if (markers.title && run.titleOrigin !== 'user') {
      const current = this.context.store.getRun(runId);
      const promptRefs = extractTaskRefs(namingTask(run));
      const promptIssue = promptRefs.issueNumber ?? (promptRefs.prNumber === undefined ? promptRefs.ambiguousNumber : undefined);
      const refNumber = promptRefs.prNumber === undefined && promptIssue !== undefined && promptIssue === current?.issueNumber
        ? current.issueNumber : current?.prNumber ?? current?.issueNumber;
      const validated = postValidateTitle(markers.title, refNumber);
      // Same junk guard as composeNameResult: a declaration that validates to
      // nothing (or to a bare number prefix) must not blank the title.
      if (validated && validated !== `${refNumber}:`) {
        this.context.store.updateRun(runId, { titleSummary: validated, titleOrigin: 'marker' });
      }
    }
  }

  /**
   * Live title refresh (task auto-naming spec, step 3): re-run the namer with
   * the turn's context. Skips: toggle off (`liveTitleUpdates` config over
   * `HSQ_TITLE_UPDATES` env, default ON), user-owned title, marker-owned title
   * (the agent declares via `HSQ:TITLE` — the token-saving fast path), dry-run
   * mocks (canned answers add nothing), empty turn text, unchanged namer inputs.
   */
  async maybeRefreshTitle(runId: string, turnText: string): Promise<void> {
    if (!autoNamingActive()) return;
    if (!turnText.trim()) return;
    const config = await narrowTitleConfig(this.context.repoRoot, this.context.home);
    if (!liveTitleUpdatesEnabled(config)) return;
    const run = this.context.store.getRun(runId);
    if (!run || run.titleOrigin === 'user' || run.titleOrigin === 'marker') return;
    const statText = run.diffStat ? `${run.diffStat.files} files, +${run.diffStat.adds} -${run.diffStat.dels}` : undefined;
    const key = `${turnText.slice(0, 200)}|${statText ?? ''}`;
    if (this.memory.read(runId, 'namerKey') === key) return;
    this.memory.write(runId, 'namerKey', key);
    const workflow = await atTaskHead.reviveWorkflow(this.context, run);
    const skillName = namingSkillHint(workflow);
    void this.autoNameRun(runId, skillName, namingTask(run), { turnText, diffStat: statText });
  }
}
