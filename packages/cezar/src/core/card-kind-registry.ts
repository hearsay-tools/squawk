import type { z } from 'zod';
import {
  CARD_KIND_MAX,
  cardAuthoritySchema,
  cardNotifySchema,
  validateCardPolicy,
  type CardAuthority,
  type CardNotify,
  type CardPullRequestIdentity,
  type CardUiDescriptor,
  type SquawkActionErrorCode,
  type SupervisorCard,
} from '@open-mercato/cezar-contract/cards';
import type { ArchivePullRequestIdentity, MergedPullRequest, RunRecord } from '@open-mercato/cezar-contract';
import type { ForgeDefinition, ForgeProjectClient, ForgeProjectLogin, ForgeRemote } from './forge-registry.ts';
import { createKeyedRegistry } from './registry.ts';
import type { TaskActor } from './task-actor-policy.ts';

export interface CardStartTaskInput {
  readonly task: string;
  readonly title?: string | undefined;
  readonly workflow?: string | undefined;
  readonly skill?: string | undefined;
  readonly runner?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly worktree?: boolean | undefined;
  readonly autonomous?: boolean | undefined;
  readonly clientRequestId: string;
  readonly proposedByRunId: string;
}

export interface CardStartTaskResult {
  readonly taskId: string;
  readonly title: string;
  readonly workflow: string;
  readonly created: boolean;
}

export interface CardProjectForge {
  readonly forge: ForgeDefinition;
  readonly remote: ForgeRemote;
  readonly client: ForgeProjectClient;
  /** The project's Cockpit login on this forge; undefined for the host login. */
  readonly login: ForgeProjectLogin | undefined;
}

export interface CardForgeServices {
  resolveProjectForge(): Promise<CardProjectForge | null>;
  getBranchHead(branch: string): Promise<string | undefined>;
  lookupMergedPullRequests(
    identities: readonly ArchivePullRequestIdentity[],
    signal: AbortSignal,
  ): Promise<MergedPullRequest[]>;
}

export interface CardSubmitOptions {
  readonly checkProviders?: ((required: readonly string[]) => Promise<string | null>) | undefined;
  readonly forge?: CardForgeServices | undefined;
}

export type NativeQuestionAnswerResult =
  | { readonly status: 'delivered' }
  | { readonly status: 'no_live_session' }
  | { readonly status: 'stale' }
  | { readonly status: 'refused'; readonly error: string };

export interface CardTaskServices {
  createTask(input: CardStartTaskInput): Promise<CardStartTaskResult>;
  findRunByClientRequestId(clientRequestId: string): Pick<RunRecord, 'id' | 'title' | 'workflow'> | undefined;
  readonly forge?: CardForgeServices | undefined;
  /** Deliver a native question card's answer directly to its live runner tool call (spec R5). */
  answerNativeQuestion?(runId: string, requestId: string, answer: string): NativeQuestionAnswerResult;
}

export type CardRunContext = Pick<RunRecord, 'id' | 'branch' | 'pullRequestUrl' | 'pullRequests' | 'worktreePath'>;

export interface CardCreateContext {
  readonly run: CardRunContext;
  /** Submitted and open cards on this key, newest last. */
  readonly previous?: readonly SupervisorCard[] | undefined;
  readonly services?: CardTaskServices | undefined;
}

export type CardCreateCheck =
  | { readonly ok: true; readonly attentionAfter?: string | undefined }
  | { readonly ok: false; readonly code: SquawkActionErrorCode; readonly message: string };

/** Result of a kind's re-check on an open card (`.ai/specs/2026-12-12-merge-card-checks-itself.md` §4).
 *  `unknown` (a failed or unconfirmed read) never counts toward a clear and resets the card's count. */
export type CardOpenCheck =
  | { readonly state: 'ok'; readonly alert?: boolean; readonly refreshHeadSha?: string }
  | { readonly state: 'blocked'; readonly reason: string }
  | { readonly state: 'unknown' };

export interface CardOpenCheckContext {
  readonly forge: CardForgeServices;
}

/** Typed refusal thrown by a card kind handler; `mutated: false` skips crash reconciliation and reverts cleanly to `open`. */
export class CardSubmitRefusalError extends Error {
  readonly code: string;
  readonly mutated: boolean;
  readonly status: 400 | 409;
  constructor(
    code: string,
    message: string,
    options?: { readonly mutated?: boolean | undefined; readonly status?: 400 | 409 | undefined },
  ) {
    super(message);
    this.name = 'CardSubmitRefusalError';
    this.code = code;
    this.mutated = options?.mutated ?? false;
    this.status = options?.status ?? 409;
  }
}

export interface CardReconcileContext {
  readonly runId: string;
  readonly services?: CardTaskServices | undefined;
}

export interface CardUiContext {
  readonly run: Pick<RunRecord, 'id' | 'status' | 'archived' | 'branch'>;
  readonly card: Pick<SupervisorCard, 'id' | 'kind' | 'authority' | 'blocking' | 'notify' | 'phase' | 'title' | 'context' | 'pr'>;
}

export interface CardExecuteContext<
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TSubmit extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly runId: string;
  readonly run?: CardRunContext | undefined;
  readonly card: SupervisorCard;
  readonly input: TInput;
  readonly submit: TSubmit;
  readonly actor: TaskActor;
  readonly submitToken: string;
  readonly effectiveTarget?: Record<string, unknown> | undefined;
  readonly services?: CardTaskServices | undefined;
  /** True while this submission still holds its persisted `submitting` claim and `submitToken`. */
  readonly canProceed?: (() => boolean) | undefined;
}

export interface CardExecutionResult {
  /** A non-blocking choice completed entirely in the cockpit, without agent work. */
  readonly skipDelivery?: boolean | undefined;
  readonly outcomeSummary: string;
  readonly outcomeData?: Record<string, unknown> | undefined;
  /** Handler delivered the answer directly to a live runner tool call (spec R5): detach from barrier instead of bundling. */
  readonly immediateDelivery?: true | undefined;
  /** A second card of the same kind, for what this submit could not decide. It opens in the write that
   *  closes this card, and takes its key, context, attachments and pull request. */
  readonly followUp?: { readonly id: string; readonly title: string; readonly payload: Record<string, unknown> } | undefined;
}

export type CardReconcileOutcome =
  | { readonly state: 'submitted'; readonly result: CardExecutionResult }
  | { readonly state: 'open'; readonly note?: string | undefined };

/** One bounded page of related cards. The owner can also match linked manual cards. */
export interface CardSweepBatch {
  add(cards: readonly SupervisorCard[], reservedKey?: string): 'skip' | 'added' | 'full' | 'defer';
  lookup(signal: AbortSignal, read: CardForgeServices['lookupMergedPullRequests']): Promise<ReadonlySet<string>>;
}

export interface CardSweep {
  key(card: SupervisorCard): string | undefined;
  batch(): CardSweepBatch;
}

export interface CardKindDefinition<
  TInput extends Record<string, unknown> = Record<string, unknown>,
  TSubmit extends Record<string, unknown> = Record<string, unknown>,
> {
  readonly kind: string;
  readonly authority: CardAuthority;
  readonly allowBlocking?: boolean | undefined;
  readonly allowNonBlocking?: boolean | undefined;
  readonly allowedNotify?: readonly CardNotify[] | undefined;
  readonly defaultBlocking: boolean;
  readonly defaultNotify: CardNotify;
  /** Operator Finish closes this kind's open cards unanswered (`cleared`, `resolvedBy: 'operator'`)
   *  instead of refusing while one is blocking (`question`, hearsay-tools/squawk#5226). */
  readonly closeOnFinish?: boolean | undefined;
  readonly inputSchema: z.ZodType<TInput>;
  readonly submitSchema: z.ZodType<TSubmit>;
  /** The only key a card with this input can have; without it the agent chooses the key. */
  cardKey?(input: TInput): string;
  describeUi(input: TInput, ctx: CardUiContext): CardUiDescriptor;
  execute(ctx: CardExecuteContext<TInput, TSubmit>): Promise<CardExecutionResult>;
  checkCreate?(input: TInput, ctx: CardCreateContext): Promise<CardCreateCheck> | CardCreateCheck;
  /** Project a persisted outcome for agent delivery, including on recovery. Null suppresses it. */
  agentOutcome?(card: Pick<SupervisorCard, 'pr' | 'outcomeData'>): Pick<SupervisorCard, 'outcomeSummary' | 'outcomeData'> | null;
  readonly sweep?: CardSweep;
  /** Re-run by the card sweep on each open card; two `blocked` reads in a row clear the card. */
  checkOpen?(card: SupervisorCard, ctx: CardOpenCheckContext): Promise<CardOpenCheck>;
  extractPr?(input: TInput, ctx: CardCreateContext): Promise<CardPullRequestIdentity | undefined> | CardPullRequestIdentity | undefined;
  resolveEffectiveTarget?(
    input: TInput,
    submit: TSubmit,
    ctx?: CardCreateContext,
  ): Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  reconcileSubmitting?(card: SupervisorCard, ctx?: CardReconcileContext): Promise<CardReconcileOutcome>;
}

/** Type-erased registration accepted by the registry and `SquawkPluginApi`. */
// oxlint-disable-next-line typescript/no-explicit-any -- Registry stores heterogeneous typed card kinds.
export type AnyCardKindDefinition = CardKindDefinition<any, any>;

const CARD_KIND_NAME = /^[a-z0-9][a-z0-9_-]*$/;

const registry = createKeyedRegistry<string, AnyCardKindDefinition>({
  name: 'Card kind registry',
  bootHint: 'Call bootRuntime() before reading card kinds.',
});

function checkShape(definition: AnyCardKindDefinition): void {
  if (!definition || typeof definition !== 'object') {
    throw new Error('Card kind registry: definition must be an object.');
  }
  if (typeof definition.kind !== 'string' || definition.kind.length === 0 || definition.kind.length > CARD_KIND_MAX || !CARD_KIND_NAME.test(definition.kind)) {
    throw new Error(`Card kind registry: invalid kind ${JSON.stringify(definition.kind)}.`);
  }
  if (!cardAuthoritySchema.safeParse(definition.authority).success) {
    throw new Error(`Card kind registry: '${definition.kind}' has invalid authority.`);
  }
  if (typeof definition.defaultBlocking !== 'boolean') {
    throw new Error(`Card kind registry: '${definition.kind}' needs a boolean defaultBlocking.`);
  }
  if (!cardNotifySchema.safeParse(definition.defaultNotify).success) {
    throw new Error(`Card kind registry: '${definition.kind}' has invalid defaultNotify.`);
  }
  const policyCheck = validateCardPolicy(
    { blocking: definition.defaultBlocking, notify: definition.defaultNotify },
    {
      allowBlocking: definition.allowBlocking,
      allowNonBlocking: definition.allowNonBlocking,
      allowedNotify: definition.allowedNotify,
    },
  );
  if (!policyCheck.ok) {
    throw new Error(`Card kind registry: '${definition.kind}' has invalid default policy: ${policyCheck.message}`);
  }
  if (definition.closeOnFinish !== undefined && typeof definition.closeOnFinish !== 'boolean') {
    throw new Error(`Card kind registry: '${definition.kind}' closeOnFinish must be a boolean.`);
  }
  if (!definition.inputSchema || typeof definition.inputSchema.safeParse !== 'function') {
    throw new Error(`Card kind registry: '${definition.kind}' needs an inputSchema.`);
  }
  if (!definition.submitSchema || typeof definition.submitSchema.safeParse !== 'function') {
    throw new Error(`Card kind registry: '${definition.kind}' needs a submitSchema.`);
  }
  if (typeof definition.describeUi !== 'function' || typeof definition.execute !== 'function') {
    throw new Error(`Card kind registry: '${definition.kind}' needs describeUi and execute functions.`);
  }
}

export function checkCardKindRegistration(definition: AnyCardKindDefinition): void {
  checkShape(definition);
  registry.check(definition.kind, definition);
}

export function registerCardKind<
  TInput extends Record<string, unknown>,
  TSubmit extends Record<string, unknown>,
>(definition: CardKindDefinition<TInput, TSubmit>): void {
  checkShape(definition);
  registry.register(definition.kind, definition);
}

export function sealCardKinds(): void {
  registry.seal();
}

export function cardKindsSealed(): boolean {
  return registry.isSealed();
}

export function cardKind(kind: string): AnyCardKindDefinition | undefined {
  return registry.get(kind);
}

export function hasCardKind(kind: string): boolean {
  return registry.has(kind);
}

export function registeredCardKinds(): AnyCardKindDefinition[] {
  return registry.values();
}

export function peekCardKinds(): string[] {
  return registry.peekKeys();
}

/** A card can participate in another kind's sweep (for example a linked manual card). */
export function cardSweeps(): CardSweep[] {
  return registry.isSealed() ? registry.values().flatMap(kind => kind.sweep ?? []) : [];
}
