import { z } from 'zod';
import { ASK_LIMITS } from './ask-schema.ts';
import { cardAttachmentsInputSchema, cardAttachmentsSchema } from './card-attachments.ts';
import { DEFAULT_PULL_REQUEST_HOST, pullRequestUrlParts } from './pull-request-urls.ts';

/**
 * Supervisor Cards contract (`.ai/specs/2026-12-06-supervisor-cards.md` §1, §3, §5, §7).
 * Node-free leaf module shared by contract schemas, the server, the api-client, and the cockpit.
 */

export const CARD_OPEN_LIMIT = 5;
export const CARD_CLOSED_RETENTION_LIMIT = 16;
export const CARD_TITLE_MAX = 160;
export const CARD_PREVIEW_MAX = 200;
export const CARD_CONTEXT_MAX = ASK_LIMITS.context;
export const CARD_OUTCOME_SUMMARY_MAX = 1_000;
export const CARD_KEY_MAX = 128;
export const CARD_KIND_MAX = 64;
export const CARD_VIEW_ID_MAX = 64;
export const CARD_TAB_LABEL_MAX = 24;

export const cardPhaseSchema = z.enum(['open', 'submitting', 'submitted', 'dismissed', 'cleared']);
export type CardPhase = z.infer<typeof cardPhaseSchema>;

export const cardOpenPhaseSchema = z.enum(['open', 'submitting']);
export type CardOpenPhase = z.infer<typeof cardOpenPhaseSchema>;

export const cardAuthoritySchema = z.enum(['supervisor', 'operator']);
export type CardAuthority = z.infer<typeof cardAuthoritySchema>;

export const cardNotifySchema = z.enum(['never', 'while-open', 'always']);
export type CardNotify = z.infer<typeof cardNotifySchema>;

export const cardResolvedBySchema = z.enum(['operator', 'parent', 'agent', 'auto-clear', 'archive', 'stop']);
export type CardResolvedBy = z.infer<typeof cardResolvedBySchema>;

export const cardDeliveryPendingSchema = z.enum(['notify', 'continue']);
export type CardDeliveryPending = z.infer<typeof cardDeliveryPendingSchema>;

/** Matches `ArchivePullRequestIdentity` in `runs.ts` without introducing a module cycle. */
export const cardPullRequestIdentitySchema = z.object({
  host: z.string().min(1).optional(),
  owner: z.string().min(1),
  repo: z.string().min(1),
  number: z.number().int().positive(),
});
export type CardPullRequestIdentity = z.infer<typeof cardPullRequestIdentitySchema>;

export const cardSelectOptionSchema = z.object({
  value: z.string().min(1).max(120),
  label: z.string().min(1).max(120),
  description: z.string().max(ASK_LIMITS.description).optional(),
}).strict();
export type CardSelectOption = z.infer<typeof cardSelectOptionSchema>;

const cardFieldBase = {
  id: z.string().min(1).max(64),
  advanced: z.boolean().optional(),
} as const;

const cardSelectFieldBase = {
  ...cardFieldBase,
  label: z.string().min(1).max(ASK_LIMITS.question),
  header: z.string().min(1).max(ASK_LIMITS.header).optional(),
  options: z.array(cardSelectOptionSchema).min(1),
  allowFreeText: z.boolean().optional(),
  required: z.boolean().optional(),
} as const;

/**
 * Card fields, drawn by the `fields` view in descriptor order. `advanced: true` marks a field an
 * operator seldom edits: the view folds every advanced field behind one disclosure after the other
 * fields, labelled by the descriptor's `advancedLabel`. A required advanced field that is empty opens it.
 */
export const cardFieldSchema = z.discriminatedUnion('type', [
  z.object({
    ...cardFieldBase,
    type: z.literal('text'),
    label: z.string().min(1).max(ASK_LIMITS.question),
    header: z.string().min(1).max(ASK_LIMITS.header).optional(),
    defaultValue: z.string().optional(),
    placeholder: z.string().max(160).optional(),
    multiline: z.boolean().optional(),
    required: z.boolean().optional(),
  }).strict(),
  z.object({
    ...cardSelectFieldBase,
    type: z.literal('single_select'),
    defaultValue: z.string().optional(),
  }).strict(),
  z.object({
    ...cardSelectFieldBase,
    type: z.literal('multi_select'),
    defaultValues: z.array(z.string()).optional(),
  }).strict(),
  z.object({
    ...cardFieldBase,
    type: z.literal('toggle'),
    label: z.string().min(1).max(160),
    description: z.string().max(ASK_LIMITS.description).optional(),
    defaultValue: z.boolean().optional(),
  }).strict(),
  /**
   * Runner, model and effort pickers. The three strings are the proposed defaults; the submitted
   * value is `{ runner?, model?, effort? }` and a missing key means "use the default".
   */
  z.object({
    ...cardFieldBase,
    type: z.literal('engine'),
    label: z.string().min(1).max(160),
    runner: z.string().min(1).max(64).optional(),
    model: z.string().min(1).max(120).optional(),
    effort: z.string().min(1).max(32).optional(),
  }).strict(),
  z.object({
    ...cardFieldBase,
    type: z.literal('display'),
    label: z.string().min(1).max(160),
    value: z.string().max(2_048),
    href: z.string().max(2_048).optional(),
  }).strict(),
]);
export type CardField = z.infer<typeof cardFieldSchema>;

export const cardViewSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(CARD_VIEW_ID_MAX),
  props: z.record(z.string(), z.unknown()).optional(),
}).strict();
export type CardView = z.infer<typeof cardViewSchema>;

/** Strict empty props schema for views that take no descriptor `view.props`. */
export const emptyCardViewPropsSchema = z.object({}).strict();
export type EmptyCardViewProps = z.infer<typeof emptyCardViewPropsSchema>;

export const PULL_REQUEST_BRIEF_LIMITS = {
  summary: 280, line: 200, how: 160, href: 2_048, decide: 3, verified: 5, findings: 5, followUps: 3,
} as const;

/** One drawn line of agent text: any run of whitespace, a line break included, is one space. */
const briefLine = (max: number) =>
  z.string().transform((value) => value.replace(/\s+/g, ' ').trim()).pipe(z.string().min(1).max(max));
const briefHref = z.url({ protocol: /^https?$/ }).max(PULL_REQUEST_BRIEF_LIMITS.href);

/**
 * What the agent writes for the person who decides on a pull request
 * (`.ai/specs/2026-12-22-decision-cards.md` §1). It is written for one head: the card's
 * `expectedHeadSha`. An absent or empty `decide` means that nothing needs a judgement.
 */
export const pullRequestBriefSchema = z.object({
  summary: briefLine(PULL_REQUEST_BRIEF_LIMITS.summary),
  decide: z.array(briefLine(PULL_REQUEST_BRIEF_LIMITS.line)).max(PULL_REQUEST_BRIEF_LIMITS.decide).optional(),
  verified: z.array(z.object({ how: briefLine(PULL_REQUEST_BRIEF_LIMITS.how), href: briefHref.optional() }).strict())
    .min(1).max(PULL_REQUEST_BRIEF_LIMITS.verified),
  risk: z.object({ level: z.enum(['low', 'medium', 'high']), why: briefLine(PULL_REQUEST_BRIEF_LIMITS.line) }).strict().optional(),
  breaking: briefLine(PULL_REQUEST_BRIEF_LIMITS.line).optional(),
  findings: z.array(briefLine(PULL_REQUEST_BRIEF_LIMITS.line)).max(PULL_REQUEST_BRIEF_LIMITS.findings).optional(),
  followUps: z.array(briefLine(PULL_REQUEST_BRIEF_LIMITS.line)).max(PULL_REQUEST_BRIEF_LIMITS.followUps).optional(),
}).strict();
export type PullRequestBrief = z.infer<typeof pullRequestBriefSchema>;

/** Props of the cockpit's `pull-request` view. `expectedHeadSha` is the head the brief was written for. */
export const pullRequestCardViewPropsSchema = z.object({
  pr: cardPullRequestIdentitySchema,
  expectedHeadSha: z.string().regex(/^[0-9a-f]{40}$/i).optional(),
  brief: pullRequestBriefSchema.optional(),
}).strict();
export type PullRequestCardViewProps = z.infer<typeof pullRequestCardViewPropsSchema>;

/** How many decisions a card's brief asks for; undefined when the card holds no readable brief. */
export function cardBriefDecisionCount(card: Pick<SupervisorCard, 'payload'>): number | undefined {
  const brief = pullRequestBriefSchema.safeParse(card.payload.brief);
  return brief.success ? brief.data.decide?.length ?? 0 : undefined;
}

/**
 * What a kind returns from `describeUi`. `advancedLabel` names the disclosure that holds the fields
 * marked `advanced`; without it the cockpit says "More options".
 */
export const cardUiDescriptorSchema = z.object({
  fields: z.array(cardFieldSchema),
  view: cardViewSchema.optional(),
  tabLabel: z.string().min(1).max(CARD_TAB_LABEL_MAX).optional(),
  advancedLabel: z.string().min(1).max(60).optional(),
  submitLabel: z.string().min(1).max(60).optional(),
  dismissLabel: z.string().min(1).max(60).optional(),
}).strict();
export type CardUiDescriptor = z.infer<typeof cardUiDescriptorSchema>;

export const supervisorCardSchema = z.object({
  id: z.uuid(),
  key: z.string().min(1).max(CARD_KEY_MAX).optional(),
  kind: z.string().min(1).max(CARD_KIND_MAX),
  authority: cardAuthoritySchema,
  blocking: z.boolean(),
  notify: cardNotifySchema,
  phase: cardPhaseSchema,
  title: z.string().min(1).max(CARD_TITLE_MAX),
  context: z.string().max(CARD_CONTEXT_MAX).optional(),
  attachments: cardAttachmentsSchema.optional(),
  payload: z.record(z.string(), z.unknown()),
  createdAt: z.string(),
  /**
   * The version of an open card's content: only a `set` with other content moves it, and always
   * forward. A submit names the value the person read, so a write that changes only the card's
   * state keeps it (`.ai/specs/2026-12-22-decision-cards.md` §3 "Stale display").
   */
  updatedAt: z.string(),
  /** When Squawk last wrote this open card without new content: a submit that ended open, or an
   *  identical `set`. The card sweep drops a pull request read that began before it. */
  touchedAt: z.string().optional(),
  /** Delay attention, not submission, sweeps, deduplication or archive guards. */
  attentionAfter: z.iso.datetime().optional(),
  createdByRunId: z.string().min(1),
  resolvedAt: z.string().optional(),
  resolvedBy: cardResolvedBySchema.optional(),
  outcomeSummary: z.string().max(CARD_OUTCOME_SUMMARY_MAX).optional(),
  outcomeData: z.record(z.string(), z.unknown()).optional(),
  waitId: z.string().min(1).optional(),
  submitToken: z.uuid().optional(),
  submitStartedAt: z.string().optional(),
  submittedValues: z.record(z.string(), z.unknown()).optional(),
  effectiveTarget: z.record(z.string(), z.unknown()).optional(),
  pr: cardPullRequestIdentitySchema.optional(),
  deliveryPending: cardDeliveryPendingSchema.optional(),
});
export type SupervisorCard = z.infer<typeof supervisorCardSchema>;

export const supervisorCardSummarySchema = z.object({
  id: z.uuid(),
  kind: z.string().min(1).max(CARD_KIND_MAX),
  authority: cardAuthoritySchema,
  blocking: z.boolean(),
  notify: cardNotifySchema,
  phase: cardOpenPhaseSchema,
  // Older saved index entries omit the card creation time.
  createdAt: z.string().optional(),
  // The card's content version (`supervisorCardSchema.updatedAt`); older saved index entries omit it.
  updatedAt: z.string().optional(),
  attentionAfter: z.iso.datetime().optional(),
  title: z.string().min(1).max(CARD_TITLE_MAX),
  preview: z.string().min(1).max(CARD_PREVIEW_MAX).optional(),
  pr: cardPullRequestIdentitySchema.optional(),
}).strict();
export type SupervisorCardSummary = z.infer<typeof supervisorCardSummarySchema>;

export const cardParamsSchema = z.object({
  id: z.string().min(1),
  cardId: z.string().min(1),
});
export type CardParams = z.infer<typeof cardParamsSchema>;

/** The refusal of a submit that names another `updatedAt` than the open card has: its content changed since it was read. */
export const CARD_CHANGED_CODE = 'card_changed';

const SUBMIT_NEEDS_UPDATED_AT = 'a submit names the updatedAt of the card that was read. In the cockpit, reload the page. From a task, read the card with GET /runs/<task-id> first.';

export const submitCardRequestSchema = z.object({
  /** `updatedAt` of the card as the person or the parent task read it. */
  updatedAt: z.string({ error: SUBMIT_NEEDS_UPDATED_AT }).min(1, SUBMIT_NEEDS_UPDATED_AT),
  values: z.record(z.string(), z.unknown()).optional(),
}).strict();
export type SubmitCardRequest = z.infer<typeof submitCardRequestSchema>;

export const dismissCardRequestSchema = z.object({}).strict();
export type DismissCardRequest = z.infer<typeof dismissCardRequestSchema>;

export const cardResumeRefusalSchema = z.enum(['no_session', 'cancelled', 'unavailable']);
export type CardResumeRefusal = z.infer<typeof cardResumeRefusalSchema>;

export const submitCardResponseSchema = z.object({
  submitted: z.literal(true),
  card: supervisorCardSchema,
  resumed: z.boolean(),
  resumeRefusal: cardResumeRefusalSchema.optional(),
});
export type SubmitCardResponse = z.infer<typeof submitCardResponseSchema>;

export const dismissCardResponseSchema = z.object({
  dismissed: z.literal(true),
  card: supervisorCardSchema,
});
export type DismissCardResponse = z.infer<typeof dismissCardResponseSchema>;

export const squawkActionSetSchema = z.object({
  action: z.literal('set'),
  kind: z.string().trim().min(1).max(CARD_KIND_MAX),
  title: z.string().trim().min(1).max(CARD_TITLE_MAX),
  key: z.string().trim().min(1).max(CARD_KEY_MAX).optional(),
  context: z.string().max(CARD_CONTEXT_MAX).optional(),
  attachments: cardAttachmentsInputSchema.optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
  blocking: z.boolean().optional(),
  notify: cardNotifySchema.optional(),
}).strict();
export type SquawkActionSetRequest = z.infer<typeof squawkActionSetSchema>;

export const squawkActionClearSchema = z.object({
  action: z.literal('clear'),
  cardId: z.string().trim().min(1).optional(),
  key: z.string().trim().min(1).max(CARD_KEY_MAX).optional(),
}).strict().refine(
  (input) => input.cardId !== undefined || input.key !== undefined,
  { message: 'clear requires cardId or key' },
);
export type SquawkActionClearRequest = z.infer<typeof squawkActionClearSchema>;

export const squawkActionRequestSchema = z.discriminatedUnion('action', [
  squawkActionSetSchema,
  squawkActionClearSchema,
]);
export type SquawkActionRequest = z.infer<typeof squawkActionRequestSchema>;

export const squawkActionErrorCodeSchema = z.enum([
  'invalid_request',
  'invalid_card_policy',
  'unknown_card_kind',
  'cards_full',
  'card_not_found',
  'card_submitting',
  'blocking_unsupported',
  'unsupported_forge',
  'pr_not_mergeable',
  'brief_required',
  'attachment_not_found',
  'unavailable',
]);
export type SquawkActionErrorCode = z.infer<typeof squawkActionErrorCodeSchema>;

export const squawkActionAnswerSchema = z.union([
  z.object({
    ok: z.literal(true),
    action: z.enum(['set', 'clear']),
    card: supervisorCardSchema,
    updated: z.boolean().optional(),
    /** What Squawk set differently from the request. */
    notice: z.string().optional(),
    open_cards: z.array(supervisorCardSummarySchema),
  }),
  z.object({
    ok: z.literal(false),
    code: squawkActionErrorCodeSchema,
    message: z.string().min(1),
    open_cards: z.array(supervisorCardSummarySchema).optional(),
  }),
]);
export type SquawkActionAnswer = z.infer<typeof squawkActionAnswerSchema>;

export interface CardPolicyBounds {
  readonly allowBlocking?: boolean | undefined;
  readonly allowNonBlocking?: boolean | undefined;
  readonly allowedNotify?: readonly CardNotify[] | undefined;
}

export type CardPolicyCheck =
  | { ok: true }
  | { ok: false; code: 'invalid_card_policy'; message: string };

/** Validate `(blocking, notify)` against the core matrix and optional per-kind bounds (§1). */
export function validateCardPolicy(
  policy: { blocking: boolean; notify: CardNotify },
  bounds?: CardPolicyBounds,
): CardPolicyCheck {
  if (policy.blocking && policy.notify === 'never') {
    return { ok: false, code: 'invalid_card_policy', message: 'A blocking card cannot use notify: "never" (it would deadlock the task).' };
  }
  if (policy.blocking && policy.notify === 'always') {
    return { ok: false, code: 'invalid_card_policy', message: 'A blocking card cannot use notify: "always"; use notify: "while-open".' };
  }
  if (bounds?.allowBlocking === false && policy.blocking) {
    return { ok: false, code: 'invalid_card_policy', message: 'This card kind does not allow blocking: true.' };
  }
  if (bounds?.allowNonBlocking === false && !policy.blocking) {
    return { ok: false, code: 'invalid_card_policy', message: 'This card kind requires blocking: true.' };
  }
  if (bounds?.allowedNotify && !bounds.allowedNotify.includes(policy.notify)) {
    return { ok: false, code: 'invalid_card_policy', message: `This card kind does not allow notify: "${policy.notify}".` };
  }
  return { ok: true };
}

export function isOpenCardPhase(phase: CardPhase): phase is CardOpenPhase {
  return phase === 'open' || phase === 'submitting';
}

function normalizeCardPr(pr: CardPullRequestIdentity): CardPullRequestIdentity {
  const host = pr.host?.toLowerCase();
  const owner = pr.owner.toLowerCase();
  const repo = pr.repo.toLowerCase();
  return !host || host === DEFAULT_PULL_REQUEST_HOST
    ? { owner, repo, number: pr.number }
    : { host, owner, repo, number: pr.number };
}

export function cardPullRequestFromRecord(source: Record<string, unknown> | undefined): CardPullRequestIdentity | undefined {
  if (!source) return undefined;
  const direct = cardPullRequestIdentitySchema.safeParse(source.pr);
  if (direct.success) return normalizeCardPr(direct.data);
  for (const candidate of [source.prUrl, source.url]) {
    if (typeof candidate !== 'string' || !candidate) continue;
    const parts = pullRequestUrlParts(candidate);
    if (parts) {
      return normalizeCardPr({
        host: parts.host,
        owner: parts.owner,
        repo: parts.repo,
        number: parts.number,
      });
    }
  }
  return undefined;
}

function collapseWhitespace(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function stripHighSurrogateTail(value: string): string {
  if (value.length === 0) return value;
  const code = value.charCodeAt(value.length - 1);
  return code >= 0xd800 && code <= 0xdbff ? value.slice(0, -1) : value;
}

function truncatePreview(text: string, max: number, suffix = ''): string {
  if (text.length + suffix.length <= max) return `${text}${suffix}`;
  const budget = max - suffix.length - 1;
  if (budget <= 0) return stripHighSurrogateTail(`${text}${suffix}`.slice(0, max)).trimEnd();
  let cut = stripHighSurrogateTail(text.slice(0, budget)).trimEnd();
  if (text[budget] !== undefined && !/\s/.test(text[budget]!)) {
    const lastSpace = cut.lastIndexOf(' ');
    if (lastSpace >= Math.floor(budget * 0.6)) {
      cut = cut.slice(0, lastSpace).trimEnd();
    }
  }
  return `${cut}…${suffix}`;
}

function plainTextSnippet(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const cleaned: string[] = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^(?:```|~~~)/.test(trimmed)) continue;
    if (/^(?:[-*_]\s*){3,}$/.test(trimmed)) continue;
    const withoutPrefix = trimmed
      .replace(/^(?:>\s*)+/, '')
      .replace(/^#{1,6}\s+/, '')
      .replace(/^(?:[-*+]|\d+[.)])\s+/, '')
      .trim();
    if (withoutPrefix) cleaned.push(withoutPrefix);
  }
  const inline = cleaned
    .join(' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`+([^`]+)`+/g, '$1')
    .replace(/`+/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/(?<![A-Za-z0-9])__([^_]+)__(?![A-Za-z0-9])/g, '$1')
    .replace(/(?<![A-Za-z0-9])\*([^*]+)\*(?![A-Za-z0-9])/g, '$1')
    .replace(/(?<![A-Za-z0-9])_([^_]+)_(?![A-Za-z0-9])/g, '$1');
  return collapseWhitespace(inline);
}

function questionPreview(payload: Record<string, unknown>): string | undefined {
  const { questions } = payload;
  if (!Array.isArray(questions) || questions.length === 0) return undefined;
  const first = questions[0];
  if (!first || typeof first !== 'object' || typeof (first as { question?: unknown }).question !== 'string') {
    return undefined;
  }
  const text = collapseWhitespace((first as { question: string }).question);
  if (!text) return undefined;
  const suffix = questions.length > 1 ? ` (+${questions.length - 1} more)` : '';
  return truncatePreview(text, CARD_PREVIEW_MAX, suffix);
}

function cardPreview(card: SupervisorCard): string | undefined {
  let preview: string | undefined;
  if (card.kind === 'question') {
    preview = questionPreview(card.payload);
  }
  if (card.kind === 'merge_pr') {
    const decisions = cardBriefDecisionCount(card);
    if (decisions !== undefined) preview = decisions === 0 ? 'Nothing to decide' : `${decisions} ${decisions === 1 ? 'decision' : 'decisions'} for you`;
  }
  if (card.kind === 'review_threads' && Array.isArray(card.payload.threads)) {
    const { length } = card.payload.threads;
    preview = `${length} ${length === 1 ? 'thread' : 'threads'} to decide`;
  }
  if (!preview && typeof card.context === 'string') {
    const snippet = plainTextSnippet(card.context);
    if (snippet) preview = truncatePreview(snippet, CARD_PREVIEW_MAX);
  }
  if (!preview && card.kind === 'start_task' && typeof card.payload.task === 'string') {
    const snippet = plainTextSnippet(card.payload.task);
    if (snippet) preview = truncatePreview(snippet, CARD_PREVIEW_MAX);
  }
  if (!preview) return undefined;
  if (preview.trim().toLowerCase() === card.title.trim().toLowerCase()) return undefined;
  return preview;
}

/** Slim projection carried on `RunSummary.openCards`, `RunIndexEntry`, and `ActivityRun`. */
export function toSupervisorCardSummary(card: SupervisorCard): SupervisorCardSummary {
  if (!isOpenCardPhase(card.phase)) {
    throw new Error(`Cannot project closed card ${card.id} (phase: ${card.phase}) as open summary`);
  }
  const pr = cardPullRequestFromRecord(card.effectiveTarget)
    ?? (card.pr ? normalizeCardPr(card.pr) : undefined)
    ?? cardPullRequestFromRecord(card.payload);
  const preview = cardPreview(card);
  return {
    id: card.id,
    kind: card.kind,
    authority: card.authority,
    blocking: card.blocking,
    notify: card.notify,
    phase: card.phase,
    createdAt: card.createdAt,
    updatedAt: card.updatedAt,
    ...(card.attentionAfter ? { attentionAfter: card.attentionAfter } : {}),
    title: card.title,
    ...(preview ? { preview } : {}),
    ...(pr ? { pr } : {}),
  };
}

export interface CardPresenceInput {
  openCards?: readonly SupervisorCardSummary[] | undefined;
  hasPendingCardDelivery?: true | undefined;
  cards?: readonly SupervisorCard[] | undefined;
}

/** Open/submitting card summaries of a run record or summary. */
export function openCardsOf(run: Pick<CardPresenceInput, 'openCards' | 'cards'>): SupervisorCardSummary[] {
  if (run.cards !== undefined) {
    return run.cards.filter((card) => isOpenCardPhase(card.phase)).map(toSupervisorCardSummary);
  }
  return run.openCards ? [...run.openCards] : [];
}

/** The deadline itself releases attention even after a restart or during a forge outage. */
export function cardNeedsAttention(card: Pick<SupervisorCard, 'phase' | 'blocking' | 'attentionAfter'>): boolean {
  return isOpenCardPhase(card.phase) && (card.blocking || card.phase === 'submitting'
    || !card.attentionAfter || !(Date.parse(card.attentionAfter) > Date.now()));
}

export function attentionCardsOf(run: CardPresenceInput): SupervisorCardSummary[] {
  return openCardsOf(run).filter(cardNeedsAttention);
}

export function hasAttentionCard(run: CardPresenceInput): boolean {
  return (run.cards ?? run.openCards)?.some(cardNeedsAttention) ?? false;
}

/** Count of open/submitting cards on a run record or summary. */
export function openCardCountOf(run: Pick<CardPresenceInput, 'openCards' | 'cards'>): number {
  if (run.cards !== undefined) {
    return run.cards.reduce((count, card) => count + (isOpenCardPhase(card.phase) ? 1 : 0), 0);
  }
  return run.openCards?.length ?? 0;
}

/** True when a run record or summary holds at least one open or submitting card. */
export function hasOpenCard(run: Pick<CardPresenceInput, 'openCards' | 'cards'>): boolean {
  return (run.openCards !== undefined && run.openCards.length > 0)
    || (run.cards !== undefined && run.cards.some((card) => isOpenCardPhase(card.phase)));
}

/** True when a run record or summary holds at least one open or submitting blocking card. */
export function hasBlockingOpenCard(run: Pick<CardPresenceInput, 'openCards' | 'cards'>): boolean {
  return (run.openCards !== undefined && run.openCards.some((card) => card.blocking))
    || (run.cards !== undefined && run.cards.some((card) => isOpenCardPhase(card.phase) && card.blocking));
}

/** True when a run record or summary holds a submitted or auto-cleared card with undelivered wake intent. */
export function hasPendingCardDelivery(run: Pick<CardPresenceInput, 'hasPendingCardDelivery' | 'cards'>): boolean {
  return run.hasPendingCardDelivery === true
    || (run.cards !== undefined && run.cards.some((card) => (card.phase === 'submitted' || card.phase === 'cleared') && card.deliveryPending !== undefined));
}

/** True when a run blocks automatic archive/retention sweeps (§6). */
export function hasCardArchiveBlocker(run: CardPresenceInput): boolean {
  return hasOpenCard(run) || hasPendingCardDelivery(run);
}

/**
 * Bound closed-card retention to `CARD_CLOSED_RETENTION_LIMIT` (16), always retaining open/submitting
 * cards, closed cards still carrying `deliveryPending`, and any closed card referenced by a wait.
 */
export function pruneClosedCards(
  cards: readonly SupervisorCard[],
  referencedIds?: ReadonlySet<string>,
): SupervisorCard[] {
  const ordinaryClosed: Array<{ id: string; key: string; index: number }> = [];
  cards.forEach((card, index) => {
    if (isOpenCardPhase(card.phase)) return;
    if (card.deliveryPending !== undefined || referencedIds?.has(card.id)) return;
    ordinaryClosed.push({ id: card.id, key: card.resolvedAt ?? card.updatedAt ?? card.createdAt, index });
  });
  if (ordinaryClosed.length <= CARD_CLOSED_RETENTION_LIMIT) return [...cards];
  ordinaryClosed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.index - b.index));
  const drop = new Set(ordinaryClosed.slice(0, ordinaryClosed.length - CARD_CLOSED_RETENTION_LIMIT).map((entry) => entry.id));
  return cards.filter((card) => !drop.has(card.id));
}
