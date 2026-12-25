import { productEnv } from '../../core/product-env.ts';
import { githubAuthorEnv, githubLoginAuthor } from '../../core/github-login-runtime.ts';
import { githubAgentsLogin } from '../../core/github-logins.ts';
import { autosaveCleanupBlocker, autosaveCleanupIds, retainAutosaveCleanup, clearAutosaveCleanup } from '../../autosave-cleanup.ts';
import { autosaveCommit, NEUTRAL_AUTHOR, type AutosaveOutcome, type AutosaveReason } from '../../autosave-commit.ts';
import type { ActiveRun } from '../active-run.ts';
import type { RunModuleContext } from './types.ts';

interface WorktreeAutosaveHost {
  holdForMaintenance(runIds: readonly string[]): (() => void) | null;
  reapTerminalScratch(runId: string): void;
  releaseSlot(): void;
  trackTurn(runId: string, task: Promise<void>): void;
}

/** Periodic "Squawk autosave" commit in the task worktree (spec 006). */
export const AUTOSAVE_INTERVAL_MS = 90_000;

/** The periodic timer is independent of idle and reply bounds. */
export class AutosaveGroup {
  #autosaveTimer: NodeJS.Timeout | undefined;
  constructor() { Object.freeze(this); }
  get autosaveTimer(): NodeJS.Timeout | undefined { return this.#autosaveTimer; }
  armAutosave(save: () => void): void {
    this.#autosaveTimer = setInterval(save, AUTOSAVE_INTERVAL_MS);
    this.#autosaveTimer.unref?.();
  }
  clearAutosave(): void {
    if (this.#autosaveTimer) {
      clearInterval(this.#autosaveTimer);
      this.#autosaveTimer = undefined;
    }
  }
}

Object.freeze(AutosaveGroup.prototype);
Object.freeze(AutosaveGroup);
export function createAutosaveGroup(): AutosaveGroup { return new AutosaveGroup(); }

/**
 * Periodic saves are opt-in. Turn-end, finalization and pre-PR flushes remain enabled; only
 * pre-PR follows a repointed HEAD.
 */
export function periodicAutosaveEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return productEnv('AUTOSAVE', env) === '1';
}

/** The cockpit note for a save that committed or left work behind (hearsay-tools/cezarion#1004). */
function autosaveReportLine(reason: AutosaveReason, outcome: AutosaveOutcome, taskBranch: string | undefined): string {
  const where = outcome.branch ?? 'detached HEAD';
  if (outcome.result === 'committed') {
    const what = outcome.sha ? `${outcome.sha} on ${where}` : `on ${where} (sha unavailable)`;
    return `${reason}: Squawk autosave committed ${what}; ` +
      `to fold it into your own commits while it is HEAD, run \`git reset --soft ${outcome.sha ?? 'HEAD'}~1\``;
  }
  return `${reason}: ${outcome.changedPaths} changed path(s) left uncommitted on ${where}; ` +
    `Squawk does not autosave on a branch other than the task branch ${taskBranch ?? '(unrecorded)'}`;
}

export class WorktreeAutosave {
  constructor(private readonly context: RunModuleContext, private readonly host: WorktreeAutosaveHost) {}

  /** The save may finish execution while its strict writer proof remains pending. Kept here, not
   *  in `RunMemory`: cleanup evidence that outlives an execution. */
  private readonly autosaveTasks = new Map<string, { settlement: Promise<void>; blocker?: string }>();
  /** The runs whose first periodic commit in this process has its note. */
  private readonly periodicNoted = new Set<string>();

  /** Cleanup evidence survives manager disposal and store close/reopen. */
  autosaveCleanupBlocker(runId: string): string | undefined {
    return this.autosaveTasks.get(runId)?.blocker ?? autosaveCleanupBlocker(this.context.dataDir, runId);
  }

  /** Run IDs whose retained autosave cleanup evidence reserves scratch during orphan sweeps. */
  autosaveCleanupIds(dataDir: string = this.context.dataDir): string[] | undefined {
    return autosaveCleanupIds(dataDir);
  }

  /** Keep a separate maintenance hold until autosave proves all its processes exited.
   *  Commits only while HEAD is the run's recorded branch (hearsay-tools/cezarion#1004), and
   *  records a commit or a skip as a note. Of the periodic commits only the first one in this
   *  process gets a note. A run with no recorded branch keeps committing on
   *  whatever HEAD is. */
  async saveWorktree(runId: string, state: ActiveRun, reason: AutosaveReason): Promise<void> {
    return this.context.work.track('saveWorktree', this.saveWorktreeWork(runId, state, reason));
  }

  /** Whose work a save holds: the account of this session's launch, or the host (undefined). When
   *  this launch stopped on its login, the tree holds the work of the launch before it. When nothing
   *  tells which login that was, the save has a neutral author and never credits the host. */
  private autosaveAuthor(runId: string, state: ActiveRun): { name: string; email: string } | undefined {
    const launched = state.liveSession.agentsLogin;
    if (launched !== undefined) return launched ? githubLoginAuthor(launched) : undefined;
    let account: { login: string; id: number } | undefined;
    try { account = this.context.store.getRun(runId)?.agentsLogin; } catch { /* A closed store: the setting decides. */ }
    try { account ??= githubAgentsLogin(this.context.home, this.context.repoRoot)?.account; }
    catch { return NEUTRAL_AUTHOR; }
    return account && githubLoginAuthor(account);
  }

  private async saveWorktreeWork(runId: string, state: ActiveRun, reason: AutosaveReason): Promise<void> {
    if (state.liveSession.cwd === this.context.repoRoot || state.liveSession.sharesDirectory) return;
    for (;;) {
      const previous = this.autosaveTasks.get(runId);
      if (!previous) break;
      await previous.settlement;
      // A blocked save still owns the tree. Do not queue another writer behind it.
      if (previous.blocker) return;
    }
    const note = (message: string) => {
      try { this.context.store.eventLog.appendEvent(runId, { type: 'note', message }); }
      catch { /* Cleanup may outlive the store or its history; reporting cannot interrupt it. */ }
    };
    let settle!: () => void;
    const entry: { settlement: Promise<void>; blocker?: string } = { settlement: new Promise(resolve => { settle = resolve; }) };
    this.autosaveTasks.set(runId, entry);
    let release: (() => void) | undefined;
    let retained = false;
    let cleanupConfirmed = false;
    let taskBranch: string | undefined;
    try { taskBranch = this.context.store.getRun(runId)?.branch; } catch { /* A closed store keeps the old rule. */ }
    const author = this.autosaveAuthor(runId, state);
    const report = (saved: AutosaveOutcome) => {
      note(autosaveReportLine(reason, saved, taskBranch));
      if (saved.result === 'committed' && author === NEUTRAL_AUTHOR) {
        note(`warning: Squawk cannot read the project's Agents login, so this autosave has the author ${author.name} <${author.email}>. Check Settings → GitHub login`);
      }
    };
    let outcome: AutosaveOutcome | undefined;
    const task = autosaveCommit(state.liveSession.cwd, reason, {
      ...(taskBranch ? { taskBranch } : {}),
      ...(author ? { env: githubAuthorEnv(author) } : {}),
      onOutcome: reported => { outcome = reported; },
      onWarning: note,
      onBlocked: (message, proof) => {
        retainAutosaveCleanup(this.context.dataDir, runId, state.liveSession.cwd, message, proof);
        retained = true;
        if (!release) {
          const hold = this.host.holdForMaintenance([runId]);
          if (!hold) return; // Never release execution without a replacement writer guard.
          release = hold;
          note(`${reason} autosave unsuccessful; run can settle, working files remain in ${state.liveSession.cwd}`);
        }
        entry.blocker = message;
        settle();
      },
    });
    void task.then(result => {
      cleanupConfirmed = true;
      if (result === 'failed') note(`${reason} autosave failed; working files remain in ${state.liveSession.cwd}`);
      else if (result === 'refused') note(`${reason} autosave refused: unresolved conflicts or an unfinished merge, cherry-pick or revert; working files remain in ${state.liveSession.cwd}`);
      else if (outcome && reason === 'periodic') {
        // A note every 90 s would flood the timeline. A periodic skip stays silent; the closing
        // flush reports one with the final count.
        if (outcome.result === 'committed' && !this.periodicNoted.has(runId)) {
          this.periodicNoted.add(runId);
          report(outcome);
        }
      } else if (outcome) report(outcome);
    }, error => note(`${reason} autosave failed: ${String(error)}; working files remain in ${state.liveSession.cwd}`)).finally(() => {
      if (this.autosaveTasks.get(runId) === entry) this.autosaveTasks.delete(runId);
      if (retained && cleanupConfirmed) {
        try { clearAutosaveCleanup(this.context.dataDir, runId); }
        catch { note('autosave cleanup confirmed but retained evidence could not be cleared; worktree reuse remains blocked'); }
      }
      try { release?.(); } catch { /* The store may already be closed; durable evidence is independent. */ }
      if (entry.blocker) {
        note(this.autosaveCleanupBlocker(runId) ? 'autosave cleanup confirmed; retained evidence still blocks worktree reuse' : 'autosave cleanup confirmed; worktree reuse is available again');
        if (!this.context.disposed()) this.host.reapTerminalScratch(runId);
        if (!this.context.disposed()) this.host.releaseSlot();
      }
      settle();
    });
    await entry.settlement;
  }

  /** Autosave-commit the worktree every 90 s while the run lives (spec 006).
   *  Opt-in via HSQ_AUTOSAVE=1 (open-mercato/cezar#471) — see periodicAutosaveEnabled. */
  armAutosave(runId: string, state: ActiveRun): void {
    if (!periodicAutosaveEnabled()) return;
    if (state.liveSession.cwd === this.context.repoRoot || state.autosave.autosaveTimer || state.liveSession.sharesDirectory) return;
    state.autosave.armAutosave(() => {
      const task = this.saveWorktree(runId, state, 'periodic');
      this.host.trackTurn(runId, task);
    });
  }

  dispose(): void { this.autosaveTasks.clear(); this.periodicNoted.clear(); }
}
