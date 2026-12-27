import type { RunSlot } from './run-memory.ts';
import type { Home } from '../../home/home.ts';
import type { TrackedWork } from './tracked-work.ts';
import type { HumanWaitEntry, PluginWaitEntry, PrWaitEntry, ProcessWaitEntry, RequestWaitEntry, TaskWaitEntry, TimerWaitEntry, WaitVia } from '@open-mercato/cezar-contract/waits';
import type { WakeLimit } from '@open-mercato/cezar-contract/task-options';
import type { SquawkDoneAnswer, SquawkDoneRequest, SquawkWaitRequestInput } from '@open-mercato/cezar-contract/wait-tools';
import type { AskRequest } from '../../core/ask.ts';
import type { UiSessionErrorEvent } from '../../core/ui-events.ts';
import type { UiEventSink } from '../../runs/ui-event-sink.ts';
import type { DoneRequest } from './turn-boundary.ts';
import type { AgentRunSpec, ContentBlock, ToolGrant } from '../../core/agent-runner.ts';
import type { ResolvedLaunchParts } from '../../core/launch-registry.ts';
import type { CiToolSession, SquawkToolHandlers } from '../../ci-wait/controller.ts';
import type { CiResources } from '../../ci-wait/resource-pool.ts';
import type { CardForgeServices } from '../../core/card-kind-registry.ts';
import type { LaunchConfig, LaunchSource } from './launch-read-resolver.ts';
import type { WorkerAccountBinding } from '../../core/execution-identity.ts';
import type { RunEvent, RunRecord } from '../../runs/store.ts';
import type { RunWrites } from '../../runs/ports.ts';
import type { ActiveRun } from '../active-run.ts';
import type { ContinueRunOptions } from '../continuation-admission.ts';
import type { PastedContent, PersistedAttachment } from '../pasted-content.ts';
import type { WorkflowDef, WorkflowStepDef } from '../types.ts';
import type { MaintenanceClaims } from './maintenance-claims.ts';
import type { HeldPullRequestReader } from './pull-request-facts.ts';
import type { TaskBriefSources } from './task-brief.ts';
import type { QuestionAnswerSource } from './worker-questions.ts';
import type { WorkerWorkspacePort } from './worker-workspace-port.ts';

export type { FileBlock, PastedContent, PersistedAttachment } from '../pasted-content.ts';


type ReadonlyValue<T> = T extends object ? { readonly [K in keyof T]: ReadonlyValue<T[K]> } : T;

export type DelegationExecutionSettings = ReadonlyValue<{ cwd: string; runner: string; model?: string | undefined; modelIdentity?: string | undefined; effort?: string | undefined; agentProfile: string; accountBinding?: WorkerAccountBinding | undefined; systemPrompt?: string | undefined; allowedTools?: string[] | undefined; bashAllowlist?: string[] | undefined }>;

export interface StartRunInput {
  skillPaths?: Record<string, string> | undefined;
  task: string;
  model?: string | undefined;
  /** Reasoning-effort pin (#45). Canonical `low`/`medium`/`high`/`xhigh`/`max`.
   *  Unset = harness default. Same class of override as `model`. */
  effort?: string | undefined;
  /** Agent backend chosen for this task (GUI). Unset = the config default. */
  runner?: string | undefined;
  /** Agent account for this task (spec 2026-07-29-agent-profiles), applying to steps that run
   *  on `runner`. Unset = the project's own selection. Persisted on the record so the choice
   *  survives into resume and Continue, and so the thread can say which account did the work. */
  agentProfile?: string | undefined;
  /** Attachments pasted into the new-task form — persisted when the run is created and
   *  delivered once, with the first agent step's opening message. Images ride along as blocks the
   *  model can view; a file (#950) only ever reaches the agent as the path it was written to. */
  images?: PastedContent[] | undefined;
  /** Per-run system-prompt override (`POST /api/runs`, programmatic callers).
   *  Replaces the `config.json` default for this run — see
   *  `resolveExtraSystemPrompt` for the precedence contract. */
  systemPrompt?: string | undefined;
  /** Composer opt-out (#worktree-toggle): `false` runs the task in the repo
   *  working tree instead of an isolated worktree. Undefined/`true` keeps the
   *  default per-task worktree. */
  worktree?: boolean | undefined;
  /** Autonomous mode (#autonomous): eligible turn ends auto-continue until done
   *  or the safety cap. Native asks, input delivery and lifecycle waits still apply. */
  autonomous?: boolean | undefined;
  archiveWhenDone?: boolean | undefined;
  autoMergePr?: boolean | undefined;
  /** Task access (hearsay-tools/cezarion#2784). Omitted = on; the record stores the explicit value. */
  allowWorkers?: boolean | undefined;
  allowMessaging?: boolean | undefined;
  /** Timer wake-up limit. Omitted = the workflow's, the project's, or the shared budget. */
  wakeLimit?: WakeLimit | undefined;
  /** Validated manual choices, applied once when the store builds a fresh row. */
  pluginOptions?: Record<string, boolean> | undefined;
  /** The execution policy of the new task (ADR 0090), written once into its row. */
  executionPolicy?: RunRecord['executionPolicy'];
  /** Attachments from the queued prompt stack (#472), re-encoded from disk by
   *  `hydrateQueuedInput` at dequeue. Kept separate from `images` because those
   *  are persisted into `taskImages` by `startRun()` — folding
   *  the stack's (already-persisted) files in there would write duplicate files
   *  and make the task bubble render the stack's images as its own. In-memory
   *  only: rebuilt from the record on every hydration, never persisted. */
  stackedImages?: ContentBlock[] | undefined;
  /** Automation provenance (hearsay-tools/cezarion#1465). Written by `createRun` in the row that
   *  creates the run, so a receipt never points at nothing after a crash. */
  automation?: RunRecord['automation'];
  automationTrigger?: RunRecord['automationTrigger'];
  /** Optional explicit task title (e.g. operator-edited `start_task` supervisor card). */
  title?: string | undefined;
  /** Provenance when launched by an operator-approved `start_task` supervisor card. */
  proposedByRunId?: string | undefined;
}

export interface PendingContinuation {
  stepId: string;
  sessionId: string | undefined;
  backend: string;
  prompt: string;
  /** Attachments the user pasted into the follow-up composer — images to view, files (#950) to
   *  be given the path of. Persisted when the continuation actually opens, not here. */
  images: PastedContent[];
  /** When this continuation joined the line (epoch ms). A queued continuation is a wake of a run
   *  already in progress, so it goes ahead of unstarted runs, oldest first (`nextLineEntry`). */
  lineJoinedAt: number;
}

/** What `execute` writes to its run's event stream. */
export type ExecutionEmit = (event: { type: string; stepId?: string; [k: string]: unknown }) => void;

/** One `execute` call: what its phases share. */
export type Execution = { runId: string; workflow: WorkflowDef; input: LaunchSource; startAt: number; state: ActiveRun; emit: ExecutionEmit };

/** What `startExecution` resolved before the first step. */
export type ExecutionLaunch = {
  config: LaunchConfig;
  taskBackend: string;
  extraSystemPrompt: string | undefined;
  /** The run record as it was before `startExecution` recorded the start. */
  ownedRun: RunRecord | undefined;
  /** An owned worker's workspace. */
  owned: Extract<NonNullable<RunRecord['delegation']>, { role: 'worker' }>['workspace'] | undefined;
};

/** The state of `execute`'s step loop, which `settleExecution` reads once the loop ended. */
export type StepLoop = {
  /** A failed check's output, handed to the agent step its retry loops back to. */
  checkFailure: string | null;
  runError: string | null;
  deliveryCapped: boolean;
  /** An earlier step whose session closed without a done (hearsay-tools/cezarion#1620). */
  incompleteStepId?: string;
};

/** What a launched session's callbacks share (hearsay-tools/cezarion#1632): the turn in progress
 *  and the session's first fault. */
export type SessionTurn = {
  /** The turn's v1 assistant text, read for its task-reference markers at the turn end. */
  text: string;
  /** The delay a Claude ScheduleWakeup call asked for in this turn. */
  scheduleWakeup: number | null | undefined;
  /** The fault that ended the session; an agent input error recorded before it wins. */
  sessionError: string | undefined;
  /** Faults held until the session result and input receipts settle. */
  runnerErrors?: string[];
  mapperErrors?: UiSessionErrorEvent[];
  callbackFailure?: { error: unknown };
  closed?: boolean;
  /** Opening acknowledgment clears the receipt, not this automatic session's ownership. */
  carriedDone?: RunSlot['liveDone'];
  acknowledgeClose?: () => boolean;
};

/** The CI tools one launch provisioned. */
export type LaunchCiTools = CiToolSession | undefined;

/** A launch's opening message and any
 *  deferred session-start context prefix held for a missing-session fallback on native resume. */
export type LaunchOpening = {
  userPrompt: string;
  resumeFallbackContextPrefix?: string;
  /** The brief of a fresh session, or of the one that replaces a session the runner cannot resume. */
  brief?: BriefDelivery | undefined;
};

/** How a fresh session gets the task's brief: a block in its opening message, or one line in its
 *  system prompt when the message starts with a slash command. */
export type BriefDelivery = { form: 'block'; bytes: number } | { form: 'pointer' };

/** The account a step's session runs under: its profile, environment and account binding. */
export type StepProfile = { env: Record<string, string>; profileId: string; accountHome?: string | undefined; accountBinding?: WorkerAccountBinding | undefined };

/** The model and effort a fresh step's session runs with. */
export type StepModel = { backendModel: string | undefined; effectiveEffort: string | undefined };

/** What `runAgentStep` resolved before it starts the step's session. */
export type StepSessionLaunch = {
  step: WorkflowStepDef;
  sessionId: string;
  images: ContentBlock[] | undefined;
  opening: LaunchOpening;
  skill: import('../../core/agent-runner.ts').SkillTrigger | undefined;
  extraSystemPrompt: string | undefined;
  toolGrant: ToolGrant;
  profile: StepProfile;
  model: StepModel;
  launchParts: ResolvedLaunchParts;
  ciTools: LaunchCiTools;
  scope: AgentRunSpec['scope'];
};

/** An owned worker's delegation record. */
export type WorkerDelegationRecord = Extract<NonNullable<RunRecord['delegation']>, { role: 'worker' }>;

/** A Continue's opening message and what it carries: the checkpoint it replays, who sent it when it
 *  answers a worker's pending question (hearsay-tools/cezarion#505, hearsay-tools/cezarion#2410), and the images and
 *  attachments it hands over. */
export type ContinuationOpening = {
  prompt: string;
  /** The event that shows the message, when an operator wrote it. */
  shown?: RunEvent;
  checkpoint: RunRecord['continuationMessage'];
  answerSource?: QuestionAnswerSource;
  openingImages: ContentBlock[];
  attachments: PersistedAttachment[];
};

/** The human ask a Continue's opening message answers, and the human waits that answer settles
 *  when the opening turn ends. The turn end clears `askSeq`. */
export type OpeningAnswer = { askSeq: number | undefined; waits: string[]; answerSource?: QuestionAnswerSource; inputId?: string };

/** What a Continue resolved before its pre-spawn checks: the step that owns its session, the
 *  workflow step it extends, and its tool grant, model, effort and account. */
export type ContinuationSettings = {
  owningStep: RunRecord['steps'][number] | undefined;
  toolsStep: WorkflowStepDef | undefined;
  toolGrant: ToolGrant;
  backendModel: string | undefined;
  effort: string | undefined;
  profile: StepProfile;
  /** The run's extra system prompt, which workers inherit. */
  extraSystemPrompt: string | undefined;
};

/** The continued step's skill playbook, for the system prompt or for the fallback system prompt of
 *  an in-thread resume, and the skill files the opening message names. */
export type ContinuationSkills = { fallback: import('../../core/agent-runner.ts').SkillTrigger | undefined; trigger?: import('../../core/agent-runner.ts').SkillTrigger };

/** What `runContinuation` resolved before it starts the Continue's session. */
export type ContinuationSessionLaunch = {
  stepId: string;
  sessionId: string | undefined;
  prompt: string;
  setupNote: string | undefined;
  opening: ContinuationOpening;
  skills: ContinuationSkills;
  settings: ContinuationSettings;
  launchParts: ResolvedLaunchParts;
  ciTools: LaunchCiTools;
  scope: AgentRunSpec['scope'];
  brief: string | undefined;
};

/** The workflow remainder a successful Continue queues once its session is released. */
export type ContinuationClose = { resumeWorkflow?: { workflow: WorkflowDef; input: StartRunInput; startAt: number } | undefined };

/** #469: why destroy could not prove a crashed generation's termination. */
export type WorkerTerminationBlocker = { kind: 'unreadable' } | { kind: 'controller'; pid: number } | { kind: 'processes'; pids: number[] };

/** Shared dependencies for state-owning run modules. */
export interface RunModuleContext {
  skillCatalog?: import('../../core/runner-skill-catalog.ts').RunnerSkillCatalog | undefined;
  home: Home;
  readonly work: TrackedWork;
  store: import('../../runs/store.ts').RunStore;
  repoRoot: string;
  dataDir: string;
  semaphore: import('../../workspace/semaphore.ts').WorkspaceSemaphore;
  /** Builds every runner this manager starts: the entry point's choice (hearsay-tools/cezarion#2939). */
  createRunner: import('../../core/agent-runner.ts').RunnerFactory;
  timings?: Partial<import('../../core/runner-runtime.ts').RunnerTimings> | undefined;
  disposed(): boolean;
  /** Sweeps the project's merged branches after a retention pass (hearsay-tools/cezarion#2268).
   *  `serve` supplies it; `cez run` and tests leave it out. */
  sweepBranches?: ((keep: number) => void) | undefined;
}

/** What a turn end said, as the entry that settles it reads it (hearsay-tools/cezarion#1525). The
 *  turn end reads it from the turn; a later entry from what `parkAfterAck` kept (`boundaryTurn`). */
export type SettledTurn = {
  stepId: string | undefined;
  monitoring: boolean;
  humanGate: boolean;
  /** This turn's ask, which the turn end surfaces as a card; a later entry has none. */
  ask: AskRequest | null;
  humanWait?: HumanWaitEntry | undefined;
  sink?: UiEventSink;
  done: boolean;
  /** The done the turn end takes to the gate, with the summary it closes with. */
  doneRequest?: DoneRequest | undefined;
  /** The turn answered the no-wait nudge. The completion cause's flag is `completionNudgeAnswered`. */
  nudgedLastTurn: boolean;
  scheduleWakeup?: number | null | undefined;
};

/** What re-reading a message's persisted attachments yields: viewable blocks for the images, and
 *  a path for every attachment including the files that have no block. */
export interface PersistedAttachments {
  blocks: ContentBlock[];
  attachments: PersistedAttachment[];
}

/** Only the synchronous delivery of a human answer uses the budget its reset replaced. */
export type HumanAnswerBudget = { spent: number };

/** RunManager's facade surface for composed run modules. Each module narrows it with `Pick<FacadeHost, ...>`. */
export interface FacadeHost {
  cardForge?: CardForgeServices | undefined;
  /** Absent on a host without a forge cache. */
  heldPullRequests?: HeldPullRequestReader | undefined;
  /** The project's forge behind its cache, for a session's brief. Absent on a host without one. */
  briefForge?: TaskBriefSources['resolveForge'] | undefined;
  unreadInputGraceMs(): number;
  noWaitNudgeReplyMs(): number | undefined;
  /** Test seams for the subagent wait's grace and deadline (hearsay-tools/cezarion#2431). */
  subagentWaitMs(): { graceMs?: number | undefined; deadlineMs?: number | undefined };
  ciResources: CiResources;
  workerWorkspaces(): WorkerWorkspacePort | undefined;
  active: Map<string, ActiveRun>;
  dropActive(runId: string): void;
  finishNonWorkerExecution(runId: string): void;
  runContinuation(runId: string, stepId: string, sessionId: string | undefined, backend: string, prompt: string, images?: PastedContent[], persistedImages?: ContentBlock[], persistedAttachments?: PersistedAttachment[]): Promise<void>;
  execute(runId: string, workflow: WorkflowDef, input: StartRunInput, startAt?: number): Promise<void>;
  // Public RunManager methods spied on by tests (kept on FacadeHost so vi.spyOn observes every call).
  acceptDone(runId: string, generation: string, request: SquawkDoneRequest, signal?: AbortSignal): SquawkDoneAnswer;
  cancel(runId: string): boolean;
  claimWorktreeReclaim(runId: string): ReturnType<MaintenanceClaims['claimWorktreeReclaim']>;
  continueRun(runId: string, opts?: ContinueRunOptions, deferForCapacity?: boolean, conversation?: Parameters<RunWrites['commitWorkerContinuation']>[4]): { ok: boolean; error?: string };
  deliverConversationInput(runId: string): void;
  isActive(runId: string): boolean;
  reconcileWorkerWaits(familyRootId?: string): void;
  recover(familyRootId?: string): Promise<void>;
  registerWait(runId: string, request: SquawkWaitRequestInput, via: WaitVia, generation: string, capabilitySignal?: AbortSignal): Promise<PrWaitEntry | TimerWaitEntry | TaskWaitEntry | RequestWaitEntry | ProcessWaitEntry | PluginWaitEntry>;
  sendMessage(runId: string, content: PastedContent[], messageId?: string): boolean;
  settleOrphanedWorkerExecution(runId: string, opts?: { admitting?: boolean; fresh?: boolean }): boolean;
  squawkToolHandlers(runId: string, generation: string): SquawkToolHandlers;
  startRun(workflow: WorkflowDef, input: StartRunInput, clientRequest?: { id: string; hash: string }): RunRecord;
}
